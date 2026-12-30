import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseRestoreBackupManifest, resolveQdrantCollectionName, type BackupManifest, type RestoredContents } from "../../application/operations/restore-smoke-policy.js";
import { createPgPool } from "../postgres/connection.js";
import { decryptFile } from "./backup-encryption.js";

const execFileAsync = promisify(execFile);

export type BuildRestoreSmokeCommandEnvInput = {
  env?: NodeJS.ProcessEnv;
  databaseUrl: string;
  vectorBackend: "qdrant" | "pgvector";
  qdrantUrl?: string;
  manifest: BackupManifest;
  manifestPath: string;
  postgresArtifactPath: string;
  qdrantArtifactPath: string;
  qdrantMetadataPath: string;
};

export function buildRestoreSmokeCommandEnv(
  input: BuildRestoreSmokeCommandEnvInput,
): NodeJS.ProcessEnv {
  const env = input.env ?? process.env;
  const qdrantCollectionName =
    input.vectorBackend === "qdrant"
      ? resolveQdrantCollectionName(input.manifest, env)
      : undefined;

  return {
    ...env,
    DATABASE_URL: input.databaseUrl,
    VECTOR_BACKEND: input.vectorBackend,
    ...(input.qdrantUrl ? { QDRANT_URL: input.qdrantUrl } : {}),
    ...(qdrantCollectionName
      ? {
          QDRANT_COLLECTION_NAME: qdrantCollectionName,
          RESTORE_SMOKE_QDRANT_COLLECTION_NAME: qdrantCollectionName,
        }
      : {}),
    RESTORE_SMOKE_MANIFEST_PATH: input.manifestPath,
    RESTORE_SMOKE_POSTGRES_ARTIFACT_PATH: input.postgresArtifactPath,
    RESTORE_SMOKE_QDRANT_ARTIFACT_PATH: input.qdrantArtifactPath,
    RESTORE_SMOKE_QDRANT_METADATA_PATH: input.qdrantMetadataPath,
  };
}

export async function execShell(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const result = await execFileAsync("sh", ["-lc", command], {
    encoding: "utf8",
    env,
  });

  return result.stdout.trim();
}

export async function findLatestManifest(backupDir: string): Promise<{
  fileName: string;
  manifest: BackupManifest;
}> {
  const files = await fsp.readdir(backupDir);
  const fileName = files
    .filter((candidate) => /^manifest-\d{8}-\d{4}\.json$/.test(candidate))
    .sort()
    .at(-1);

  if (!fileName) {
    throw new Error("no backup manifest found in BACKUP_DIR");
  }

  const manifest = parseRestoreBackupManifest(
    await fsp.readFile(path.join(backupDir, fileName), "utf8"),
  );

  return {
    fileName,
    manifest,
  };
}

export async function waitForHealth(url: string, headers?: HeadersInit): Promise<void> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });

      if (response.ok) {
        return;
      }

      lastError = new Error(`health check returned ${response.status}`);
    } catch (error: unknown) {
      lastError = error;
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  throw lastError ?? new Error("health check did not succeed");
}

// Decrypts the artifacts of an encrypted backup into outputDir and returns their new paths.
export async function decryptArtifacts(input: {
  paths: string[];
  outputDir: string;
  key: Buffer | null;
}): Promise<string[]> {
  const { key } = input;
  if (!key) {
    throw new Error("the newest backup is encrypted; set BACKUP_ENCRYPTION_KEY_FILE to its key");
  }
  const decrypted: string[] = [];
  for (const inputPath of input.paths) {
    const outputPath = path.join(input.outputDir, path.basename(inputPath, ".enc"));
    await decryptFile({ inputPath, outputPath, key });
    decrypted.push(outputPath);
  }
  return decrypted;
}

export async function readRestoredContents(input: {
  databaseUrl: string;
  tables: string[];
  qdrant?: { url: string; apiKey?: string; collectionName: string };
}): Promise<RestoredContents> {
  const pool = createPgPool({ connectionString: input.databaseUrl });
  const rowCounts: Record<string, number> = {};
  let schemaVersion: number | undefined;
  try {
    for (const table of input.tables) {
      const present = await pool.query<{ present: boolean }>("SELECT to_regclass($1) IS NOT NULL AS present", [table]);
      if (!present.rows[0]?.present) continue;
      const { rows } = await pool.query<{ count: string }>(`SELECT count(*) AS count FROM ${table}`);
      rowCounts[table] = Number(rows[0]?.count);
    }
    if (rowCounts["public.applied_schema"]) {
      const { rows } = await pool.query<{ version: number | null }>("SELECT to_jsonb(s)->'version' AS version FROM public.applied_schema s");
      schemaVersion = rows[0]?.version ?? undefined;
    }
  } finally {
    await pool.end();
  }

  if (!input.qdrant) return { rowCounts, schemaVersion };
  const response = await fetch(
    `${input.qdrant.url}/collections/${input.qdrant.collectionName}/points/count`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "api-key": input.qdrant.apiKey ?? "" },
      body: JSON.stringify({ exact: true }),
      signal: AbortSignal.timeout(300_000),
    },
  );
  if (!response.ok) throw new Error(`counting the restored vectors failed with ${response.status}`);
  const answer = (await response.json()) as { result?: { count?: number } };
  return { rowCounts, schemaVersion, points: answer.result?.count };
}
