import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

// Port 9 has no listener, so a command that ignores its arguments fails with a connection error instead.
function run(command: string, args: string[]) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: "postgres://user:pass@127.0.0.1:9/none",
      BACKUP_DIR: "/nonexistent",
    },
  });
}
const tsx = (...args: string[]) => run(process.execPath, ["--import", "tsx", ...args]);

describe("commands started without the product CLI", () => {
  it.each(["--help", "--dry-run"])("migrate refuses %s before it reaches the database", (flag) => {
    const result = tsx("src/db/migrate.ts", flag);
    expect(result.stderr).toBe("migrate takes no arguments; it reads its settings from environment variables\n");
    expect(result.status).toBe(2);
  });

  it("create-backup.sh refuses arguments before it writes anything", () => {
    const result = run("sh", ["scripts/create-backup.sh", "--help"]);
    expect(result.stderr).toBe("create-backup.sh takes no arguments; it reads its settings from environment variables\n");
    expect(result.status).toBe(2);
  });

  it.each([
    [["nope"], "Unsupported command: nope"],
    [["reindex", "--project"], "Missing value for --project"],
  ])("the memory CLI answers a usage error in one line: %j", (args, message) => {
    const result = tsx("src/cli.ts", ...args);
    expect(result.stderr).toBe(`${message}\n`);
    expect(result.status).toBe(2);
  });
});

// A deployment often starts a release through a link such as `current`. Doing nothing there looks like success.
describe("commands started through a symbolic link", () => {
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "akasha-link-"));
    symlinkSync(root, join(folder, "current"));
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it.each([
    ["src/db/migrate.ts", ["--dry-run"], "migrate takes no arguments"],
    ["src/cli.ts", ["nope"], "Unsupported command: nope"],
    ["src/app/server.ts", [], "Unsupported EMBEDDING_PROVIDER"],
    ["src/app/worker.ts", [], "Unsupported EMBEDDING_PROVIDER"],
    ["src/mcp/server.ts", [], '"serverInfo"'],
    ["scripts/backup-verify.ts", [], "BACKUP_DIR"],
    ["scripts/backup-encryption.ts", [], "BACKUP_ENCRYPTION_KEY_FILE is required"],
    ["scripts/restore-smoke.ts", [], "BACKUP_DIR is required"],
    // Node adds the extension itself.
    ["scripts/backup-verify", [], "BACKUP_DIR"],
  ])("%s starts", (file, args, message) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", join(folder, "current", file), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 90_000,
      input: JSON.stringify({ // only the MCP server reads it
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }) + "\n",
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: "postgres://user:pass@127.0.0.1:9/none",
        EMBEDDING_PROVIDER: "nope",
        INGEST_SWEEP_ENABLED: "true",
      },
    });
    expect(result.stdout + result.stderr).toContain(message);
  }, 120_000);
});
