import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

// Port 9 has no listener, so a command that ignores its arguments fails with a connection error instead.
function run(command: string, args: string[]) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: "postgres://nobody:nobody@127.0.0.1:9/none",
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
