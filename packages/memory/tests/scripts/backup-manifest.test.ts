import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareRestoredContents } from "../../src/application/operations/restore-smoke-policy.js";
import { encryptFile } from "../../src/infrastructure/operations/backup-encryption.js";
import { decryptArtifacts, readRestoredContents } from "../../src/infrastructure/operations/restore-smoke.js";
import { runOperator as verifyBackup } from "../../src/interfaces/operators/backup-verify.js";
import { parseRestoreBackupManifest } from "../../scripts/restore-smoke.js";

const run = promisify(execFile);
const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function folder(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "akasha-backup-manifest-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

const SNAPSHOT = "snapshot bytes";
const SNAPSHOT_SHA = createHash("sha256").update(SNAPSHOT).digest("hex");

// Answers like Qdrant 1.13: snapshots stay on the server until someone deletes them.
async function fakeQdrant(options: { checksum?: string | null; downloadStatus?: number; deleteStatus?: number } = {}) {
  const snapshots = new Set<string>();
  const server = http.createServer((request, response) => {
    const url = request.url ?? "";
    const json = (status: number, result: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(url === "/" ? result : { result, status: "ok" }));
    };
    request.resume();
    if (request.headers["api-key"] !== "test-key") return json(401, null);
    if (url === "/") return json(200, { title: "qdrant", version: "1.13.2" });
    if (url.endsWith("/points/count")) return json(200, { count: 7 });
    if (request.method === "POST") {
      snapshots.add("one.snapshot");
      return json(200, { name: "one.snapshot", checksum: options.checksum === undefined ? SNAPSHOT_SHA : options.checksum });
    }
    if (request.method === "DELETE") {
      if (options.deleteStatus) return json(options.deleteStatus, null);
      snapshots.delete(url.split("/").at(-1) ?? "");
      return json(200, true);
    }
    if (options.downloadStatus) return json(options.downloadStatus, null);
    response.end(SNAPSHOT);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, snapshots };
}

async function snapshot(url: string) {
  const backupDir = await folder();
  const result = await run("sh", ["scripts/snapshot-qdrant.sh"], {
    env: { PATH: process.env.PATH, BACKUP_DIR: backupDir, BACKUP_TIMESTAMP: "20260329-1200", QDRANT_URL: url, QDRANT_API_KEY: "test-key" },
  }).then(
    ({ stderr }) => ({ ok: true, stderr }),
    (error: { stderr: string }) => ({ ok: false, stderr: error.stderr }),
  );
  return { ...result, backupDir, files: await fs.readdir(backupDir) };
}

describe("snapshot-qdrant.sh", () => {
  it("records the points and the server version, and leaves no snapshot on the server", async () => {
    const qdrant = await fakeQdrant();
    const result = await snapshot(qdrant.url);
    expect(result.ok, result.stderr).toBe(true);
    const manifest = JSON.parse(await fs.readFile(path.join(result.backupDir, "manifest-20260329-1200.json"), "utf8"));
    expect(manifest.qdrant).toMatchObject({
      sha256: SNAPSHOT_SHA,
      serverVersion: "1.13.2",
      points: { before: 7, after: 7 },
    });
    expect([...qdrant.snapshots]).toEqual([]);
  });

  it("refuses a download that differs from the checksum of Qdrant and still cleans up", async () => {
    const qdrant = await fakeQdrant({ checksum: "0".repeat(64) });
    const result = await snapshot(qdrant.url);
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("checksum");
    expect(result.files.filter((name) => /^(qdrant-\d|manifest)/.test(name))).toEqual([]);
    expect([...qdrant.snapshots]).toEqual([]);
  });

  it("deletes the server snapshot when the download fails", async () => {
    const qdrant = await fakeQdrant({ downloadStatus: 500 });
    const result = await snapshot(qdrant.url);
    expect(result.ok).toBe(false);
    expect([...qdrant.snapshots]).toEqual([]);
  });

  it("keeps a good backup and names the leftover when the server snapshot cannot be deleted", async () => {
    const qdrant = await fakeQdrant({ deleteStatus: 500 });
    const result = await snapshot(qdrant.url);
    expect(result.ok, result.stderr).toBe(true);
    expect(result.stderr).toContain("one.snapshot");
  });

  it("limits the time of every request", async () => {
    const script = await fs.readFile("scripts/snapshot-qdrant.sh", "utf8");
    const calls = script.split("\n").filter((line) => /^\s*curl /.test(line));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toContain("--max-time");
  });
});

// pg_dump escapes line breaks in COPY data, but not U+2028, which some line readers split on.
const DUMP = `--
CREATE TABLE public.applied_schema (only_row boolean, sha256 text, version integer);
COPY public.applied_schema (only_row, sha256, version) FROM stdin;
t\tabc\t16
\\.

COPY public.audit_log (id, tool) FROM stdin;
\\.

COPY public.memory_records (id, content) FROM stdin;
\\.

COPY public."odd ""name" (id, content) FROM stdin;
1\tone\\ntwo\u2028still one \uD55C\uAE00
2\tCOPY public.fake (id) FROM stdin;
3\tthree
\\.

-- PostgreSQL database dump complete
`;

async function dump(sql: string) {
  const backupDir = await folder();
  const bin = await folder();
  await fs.writeFile(path.join(bin, "dump.sql"), sql);
  await fs.writeFile(path.join(bin, "pg_dump"), `#!/bin/sh\ncat "${bin}/dump.sql"\n`, { mode: 0o755 });
  await run("sh", ["scripts/backup-postgres.sh"], {
    env: { PATH: `${bin}:${process.env.PATH}`, BACKUP_DIR: backupDir, BACKUP_TIMESTAMP: "20260329-1200", DATABASE_URL: "postgres://unused" },
  });
  return JSON.parse(await fs.readFile(path.join(backupDir, "manifest-20260329-1200.json"), "utf8"));
}

describe("backup-postgres.sh", () => {
  it("records the rows per table, the schema number and the version that made the dump", async () => {
    const manifest = await dump(DUMP);
    expect(manifest.postgres.rowCounts).toEqual({
      "public.applied_schema": 1,
      "public.audit_log": 0,
      "public.memory_records": 0,
      'public."odd ""name"': 3,
    });
    expect(manifest.schemaVersion).toBe(16);
    expect(manifest.productVersion).toBe(JSON.parse(await fs.readFile("package.json", "utf8")).version);
  });

  it("omits the schema number for a database that has none", async () => {
    expect(await dump("COPY public.memory_records (id) FROM stdin;\n1\n\\.\n")).not.toHaveProperty("schemaVersion");
  });
});

describe("restored contents", () => {
  const manifest = {
    createdAt: "2026-03-29T12:00:00.000Z",
    schemaVersion: 16,
    postgres: { fileName: "dump", sha256: "sha", rowCounts: { "public.memory_records": 3, "public.audit_log": 0 } },
    qdrant: { fileName: "snapshot", sha256: "sha", points: { before: 5, after: 7 } },
  };
  const restored = { schemaVersion: 16, rowCounts: { "public.memory_records": 3, "public.audit_log": 0 }, points: 6 };

  it("accepts the same rows and a number of vectors that existed during the snapshot", () => {
    expect(compareRestoredContents(parseRestoreBackupManifest(JSON.stringify(manifest)), restored).join("\n")).toContain("rows: 3 in 2 tables");
  });

  it.each([
    ["public.memory_records has 2 rows, not 3", { rowCounts: { ...restored.rowCounts, "public.memory_records": 2 } }],
    ["public.audit_log has no rows, not 0", { rowCounts: { "public.memory_records": 3 } }],
    ["the schema number is 15, not 16", { schemaVersion: 15 }],
    ["Qdrant has 4 vectors, not 5 to 7", { points: 4 }],
    ["Qdrant has no vectors", { points: undefined }],
  ])("fails when %s", (message, change) => {
    expect(() => compareRestoredContents(manifest, { ...restored, ...change })).toThrow(message);
  });

  it("says that a manifest from before has nothing to compare", () => {
    const old = { createdAt: manifest.createdAt, postgres: { fileName: "dump", sha256: "sha" } };
    expect(compareRestoredContents(old, restored)[0]).toContain("not compared");
  });

  it.each(["public.a; DROP TABLE x", "audit_log", 'public."a"b"'])("rejects the table name %s in a manifest", (table) => {
    const raw = JSON.stringify({ ...manifest, postgres: { ...manifest.postgres, rowCounts: { [table]: 1 } } });
    expect(() => parseRestoreBackupManifest(raw)).toThrow("invalid table name");
  });

  it("decrypts the artifacts of an encrypted backup and names the missing key", async () => {
    const directory = await folder();
    const outputDir = await folder();
    const key = Buffer.alloc(32, 7);
    await fs.writeFile(path.join(directory, "dump.sql.gz"), "dump");
    const encrypted = path.join(directory, "dump.sql.gz.enc");
    await encryptFile({ inputPath: path.join(directory, "dump.sql.gz"), outputPath: encrypted, key });
    const [output = ""] = await decryptArtifacts({ paths: [encrypted], outputDir, key });
    expect(path.basename(output)).toBe("dump.sql.gz");
    expect(await fs.readFile(output, "utf8")).toBe("dump");
    await expect(decryptArtifacts({ paths: [encrypted], outputDir, key: null })).rejects.toThrow("BACKUP_ENCRYPTION_KEY_FILE");
  });

  it.runIf(process.env.DATABASE_URL)("counts the rows of a real database", async () => {
    const contents = await readRestoredContents({
      databaseUrl: process.env.DATABASE_URL ?? "",
      tables: ["pg_catalog.pg_am", "public.missing_table"],
    });
    expect(contents.rowCounts["pg_catalog.pg_am"]).toBeGreaterThan(0);
    expect(contents.rowCounts).not.toHaveProperty("public.missing_table");
  });
});

describe("backup:verify", () => {
  async function verify(content: string, remoteContent?: string) {
    const backupDir = await folder();
    const remoteDir = path.join(await folder(), "it's remote");
    const manifest = JSON.stringify({
      createdAt: new Date().toISOString(),
      vectorBackend: "pgvector",
      postgres: { fileName: "dump", sha256: createHash("sha256").update("dump").digest("hex") },
    });
    await fs.mkdir(remoteDir);
    for (const [directory, text] of [[backupDir, content], [remoteDir, remoteContent ?? ""]] as const) {
      await fs.writeFile(path.join(directory, "dump"), text);
      await fs.writeFile(path.join(directory, "manifest-20260329-1200.json"), manifest);
    }
    // Like ssh, it joins the arguments with spaces and gives the text to the shell of the other host.
    const bin = await folder();
    await fs.writeFile(path.join(bin, "ssh"), '#!/bin/sh\nshift\nexec /bin/sh -c "$*"\n', { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("BACKUP_DIR", backupDir);
    vi.stubEnv("BACKUP_TARGET_DIR", remoteDir);
    vi.stubEnv("BACKUP_TARGET_HOST", remoteContent === undefined ? "" : "backup@other");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => vi.unstubAllEnvs(), () => log.mockRestore());
    await verifyBackup();
    return log.mock.calls.join("\n");
  }

  it("checks the local files and says that there is no other copy", async () => {
    expect(await verify("dump")).toContain("BACKUP_TARGET_HOST is not set");
  });

  it("fails when a local file changed", async () => {
    await expect(verify("damaged")).rejects.toThrow("checksum");
  });

  it("compares the copy on the other host", async () => {
    expect(await verify("dump", "dump")).toBe("backup verification passed");
    await expect(verify("dump", "damaged")).rejects.toThrow("checksum");
  });
});
