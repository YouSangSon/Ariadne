import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildRestoreSmokeToolInput, compareRestoredContents, readRestoreSmokeToolResult, resolveOptionalRestoreSmokeTextEnv, resolveRestoreAppPort as resolvePort, resolveQdrantCollectionName, resolveRestoreSmokeTextEnv, runRestoreSmoke } from "../../application/operations/restore-smoke-policy.js";
import { loadBackupEncryptionKeyFromEnv } from "../../infrastructure/operations/backup-encryption.js";
import { buildRestoreSmokeCommandEnv, decryptArtifacts, execShell, findLatestManifest, readRestoredContents, waitForHealth } from "../../infrastructure/operations/restore-smoke.js";


function requireEnv(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`${name} is required`);
  }

  return value;
}

export async function runOperator() {
  const backupDir = requireEnv("BACKUP_DIR");
  const restorePostgresUrl = requireEnv("RESTORE_POSTGRES_URL");
  const restorePostgresCommand = requireEnv("RESTORE_SMOKE_POSTGRES_RESTORE_CMD");
  const projectName = resolveRestoreSmokeTextEnv(
    process.env,
    "RESTORE_SMOKE_PROJECT",
    "restore-smoke",
  );
  const projectKey = resolveRestoreSmokeTextEnv(
    process.env,
    "RESTORE_SMOKE_PROJECT_KEY",
    "project-alpha",
  );
  const userScopeId = resolveOptionalRestoreSmokeTextEnv(
    process.env,
    "RESTORE_SMOKE_USER_SCOPE_ID",
  );
  const organizationId = resolveOptionalRestoreSmokeTextEnv(
    process.env,
    "RESTORE_SMOKE_ORGANIZATION_ID",
  );
  const searchQuery = resolveRestoreSmokeTextEnv(
    process.env,
    "RESTORE_SMOKE_SEARCH_QUERY",
    "continue work",
  );
  const packTask = resolveRestoreSmokeTextEnv(
    process.env,
    "RESTORE_SMOKE_PACK_TASK",
    "continue work",
  );
  const appPort = resolveRestoreAppPort(process.env);
  const { fileName: manifestFileName, manifest } = await findLatestManifest(backupDir);
  const vectorBackend = manifest.vectorBackend ?? "qdrant";
  const restoreQdrantUrl =
    vectorBackend === "qdrant" ? requireEnv("RESTORE_QDRANT_URL") : undefined;
  const restoreQdrantCommand =
    vectorBackend === "qdrant"
      ? requireEnv("RESTORE_SMOKE_QDRANT_RESTORE_CMD")
      : undefined;
  const manifestPath = path.join(backupDir, manifestFileName);
  let postgresArtifactPath = path.join(backupDir, manifest.postgres.fileName);
  let qdrantArtifactPath = manifest.qdrant?.fileName
    ? path.join(backupDir, manifest.qdrant.fileName)
    : "";
  const qdrantMetadataPath = manifest.qdrant?.metadataFileName
    ? path.join(backupDir, manifest.qdrant.metadataFileName)
    : "";
  const qdrantCollectionName =
    vectorBackend === "qdrant"
      ? resolveQdrantCollectionName(manifest, process.env)
      : undefined;
  const composeArgs = [
    "compose",
    "-f",
    "compose.yaml",
    ...(vectorBackend === "pgvector" ? ["-f", "compose.pgvector.yaml"] : []),
    "-f",
    "compose.restore-smoke.yaml",
    "-p",
    projectName,
  ];
  const composeEnv = {
    ...process.env,
    VECTOR_BACKEND: vectorBackend,
    // The names that win in compose.yaml: the drill must never reach the operator's own servers.
    COMPOSE_DATABASE_URL: "",
    COMPOSE_QDRANT_URL: "http://qdrant:6333",
    ...(qdrantCollectionName
      ? { QDRANT_COLLECTION_NAME: qdrantCollectionName }
      : {}),
  };
  const restoreCommandEnv = () => buildRestoreSmokeCommandEnv({
    databaseUrl: restorePostgresUrl,
    vectorBackend,
    qdrantUrl: restoreQdrantUrl,
    manifest,
    manifestPath,
    postgresArtifactPath,
    qdrantArtifactPath,
    qdrantMetadataPath,
  });

  const client = new Client({ name: "akasha-restore-smoke", version: "1.0.0" });
  const apiToken = process.env.RESTORE_SMOKE_API_TOKEN?.trim();
  const toolInput = buildRestoreSmokeToolInput({ projectKey, userScopeId, organizationId });

  console.log(
    `backup: ${manifestFileName}, ${formatDuration(Date.now() - new Date(manifest.createdAt).getTime())} old, made by version ${manifest.productVersion ?? "unknown"}`,
  );
  let decryptedDir: string | undefined;
  let startedAt = 0;

  await runRestoreSmoke({
    expectedContent: resolveOptionalRestoreSmokeTextEnv(process.env, "RESTORE_SMOKE_EXPECTED_CONTENT"),
    async startEnvironment() {
      if (manifest.encryption !== undefined) {
        const directory = decryptedDir = await mkdtemp(path.join(os.tmpdir(), "akasha-restore-"));
        for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
          process.once(signal, () => {
            rmSync(directory, { recursive: true, force: true });
            console.error(`stopped; the containers may still run: docker ${composeArgs.join(" ")} down -v`);
            process.exit(130);
          });
        }
        [postgresArtifactPath = "", qdrantArtifactPath = ""] = await decryptArtifacts({
          paths: [postgresArtifactPath, ...(qdrantArtifactPath ? [qdrantArtifactPath] : [])],
          outputDir: decryptedDir,
          key: await loadBackupEncryptionKeyFromEnv(),
        });
      }
      await execFileAsync("docker", [
        ...composeArgs,
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        "60",
        "postgres",
        ...(vectorBackend === "qdrant" ? ["qdrant"] : []),
      ], {
        env: composeEnv,
      });
      if (restoreQdrantUrl) {
        await waitForHealth(`${restoreQdrantUrl}/collections`, { "api-key": process.env.QDRANT_API_KEY ?? "" });
      }
      startedAt = Date.now();
    },
    restorePostgres() {
      return execShell(restorePostgresCommand, restoreCommandEnv()).then(
        () => undefined,
      );
    },
    ...(restoreQdrantCommand
      ? {
          restoreQdrant() {
            return execShell(restoreQdrantCommand, restoreCommandEnv()).then(
              () => undefined,
            );
          },
        }
      : {}),
    async checkContents() {
      const contents = await readRestoredContents({
        databaseUrl: restorePostgresUrl,
        tables: Object.keys(manifest.postgres.rowCounts ?? {}),
        qdrant: restoreQdrantUrl && qdrantCollectionName
          ? { url: restoreQdrantUrl, apiKey: process.env.QDRANT_API_KEY, collectionName: qdrantCollectionName }
          : undefined,
      });
      for (const line of compareRestoredContents(manifest, contents)) console.log(line);
    },
    async startApp() {
      // The image of the last drill can be from an older version.
      const startup = execFileAsync("docker", [...composeArgs, "up", "-d", "--build", "app"], { env: composeEnv, maxBuffer: 16 * 1024 * 1024 });
      startup.child.stdout?.pipe(process.stdout);
      startup.child.stderr?.pipe(process.stderr);
      await startup;
      await waitForHealth(`http://127.0.0.1:${appPort}/readyz`);
      console.log(`restore time: ${formatDuration(Date.now() - startedAt)} from the empty databases to a ready server`);
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${appPort}/mcp`), {
        requestInit: apiToken ? { headers: { authorization: `Bearer ${apiToken}` } } : undefined,
      }));
    },
    async callSearch() {
      const result = readRestoreSmokeToolResult(await client.callTool({
        name: "search_memory",
        arguments: { ...toolInput, query: searchQuery },
      }));
      if (!Array.isArray(result.results)) throw new Error("restore smoke search returned invalid results");
      return result.results;
    },
    async callPack() {
      const result = readRestoreSmokeToolResult(await client.callTool({
        name: "build_context_pack",
        arguments: { ...toolInput, task: packTask },
      }));
      if (typeof result.packMarkdown !== "string") throw new Error("restore smoke context pack returned invalid content");
      if (!Array.isArray(result.selectedMemoryIds) || !result.selectedMemoryIds.every((id) => typeof id === "string")) throw new Error("restore smoke context pack returned invalid memory IDs");
      return { ok: true, packMarkdown: result.packMarkdown, selectedMemoryIds: result.selectedMemoryIds };
    },
    async stopEnvironment() {
      if (decryptedDir) await rm(decryptedDir, { recursive: true, force: true });
      try {
        await client.close();
      } finally {
        await execFileAsync("docker", [...composeArgs, "down", "-v"], { env: composeEnv });
      }
    },
  });

  console.log("restore smoke passed");
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}
const execFileAsync = promisify(execFile);

export function resolveRestoreAppPort(env: NodeJS.ProcessEnv = process.env): string { return resolvePort(env); }
