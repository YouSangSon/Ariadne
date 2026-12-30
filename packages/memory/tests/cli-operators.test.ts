import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCliArgs, runCli } from "../src/interfaces/cli/cli.js";

const root = fileURLToPath(new URL("../", import.meta.url));

// Port 9 has no listener.
function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, DATABASE_URL: "postgres://user@127.0.0.1:9/none", QDRANT_URL: "http://127.0.0.1:9", QDRANT_API_KEY: "unused", EMBEDDING_PROVIDER: "local" },
  });
}

describe("operator commands", () => {
  it.each([["--help"], ["-h"], ["erase", "--organization-id", "acme", "--all", "--apply", "--help"]])("prints every command for %j and does nothing else", (...args) => {
    const result = cli(...args);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    for (const command of ["init", "pack", "remember", "reindex", "index-check", "queue", "retention", "export", "erase", "backup-verify", "restore-smoke"]) {
      expect(result.stdout).toMatch(new RegExp(`^  ([a-z-]+, )?${command}\\b`, "m"));
    }
  });

  it("saves a memory whose text is a help flag", () => {
    expect(parseCliArgs(["remember", "--project", "p", "--kind", "fact", "--content", "--help"])).toMatchObject({ command: "remember", content: "--help" });
  });

  it.each([
    [["erase", "--organization-id", "acme", "--all"]],
    [["queue", "--all"]],
  ])("reports a failure in one line without a stack: %j", (args) => {
    const result = cli(...args);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^[^\n]*ECONNREFUSED[^\n]*\n$/);
    expect(result.status).toBe(1);
  });

  it.each([
    [["index-check"], "Name exactly one of --organization-id or --all"],
    [["index-check", "--all", "--organization-id", "acme"], "Name exactly one of --organization-id or --all"],
    [["queue", "--all", "--apply"], "Unsupported argument: --apply"],
    [["retention", "--all"], "Missing required --older-than argument"],
    [["retention", "--all", "--older-than", "30"], "--older-than must be a number of days, such as 180d"],
    [["retention", "--all", "--older-than", "0d"], "--older-than must be a number of days, such as 180d"],
    [["retention", "--all", "--older-than", "30d", "--only", "copies"], "--only must be audit-rows, context-packs, archived-copies or goal-runs"],
    [["export", "--all"], "export needs --organization-id; it has no --all"],
    [["export", "--organization-id", "a", "--organization-id", "b"], "--organization-id is given twice"],
    [["reindex", "--all", "--project", "p"], "reindex --all takes no other arguments"],
  ])("refuses %j before it opens the database", async (args, message) => {
    await expect(runCli(args)).rejects.toThrow(message);
  });

  it("parses the commands", () => {
    expect(parseCliArgs(["reindex", "--all"])).toEqual({ command: "reindex-all" });
    expect(parseCliArgs(["index-check", "--all", "--repair"])).toEqual({ command: "index-check", organizationId: undefined, repair: true });
    expect(parseCliArgs(["queue", "--organization-id", " acme "])).toEqual({ command: "queue", organizationId: "acme", requeue: false });
    expect(parseCliArgs(["retention", "--older-than", "180d", "--organization-id", "acme", "--apply"]))
      .toEqual({ command: "retention", organizationId: "acme", olderThanDays: 180, apply: true });
    expect(parseCliArgs(["retention", "--older-than", "30d", "--all", "--only", "archived-copies"]))
      .toEqual({ command: "retention", organizationId: undefined, olderThanDays: 30, apply: false, only: "archivedCopies" });
    expect(parseCliArgs(["export", "--organization-id", "acme", "--user", "ann"])).toEqual({ command: "export", organizationId: "acme", userScopeId: "ann" });
  });
});
