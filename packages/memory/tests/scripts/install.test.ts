import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const folders: string[] = [];

// Runs install.sh in a scratch folder up to the first `docker compose up`, which the fake docker refuses.
function install(volumes = "", env?: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-install-"));
  folders.push(folder);
  fs.copyFileSync("install.sh", path.join(folder, "install.sh"));
  fs.copyFileSync(".env.example", path.join(folder, ".env.example"));
  if (env !== undefined) fs.writeFileSync(path.join(folder, ".env"), env);
  fs.mkdirSync(path.join(folder, "bin"));
  fs.writeFileSync(
    path.join(folder, "bin/docker"),
    `#!/bin/sh\ncase "$1 $2" in "volume ls") printf '%s' "${volumes}";; "compose up") exit 9;; esac\n`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["install.sh"], {
    cwd: folder,
    encoding: "utf8",
    env: { ...process.env, PATH: `${folder}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin` },
  });
  return { ...result, envFile: path.join(folder, ".env") };
}

afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe("install.sh", () => {
  it("creates .env with different random credentials that only the owner can read", () => {
    const run = install();
    expect(run.status, run.stderr).toBe(9);
    const text = fs.readFileSync(run.envFile, "utf8");
    const values = ["MEMORY_API_TOKENS", "POSTGRES_PASSWORD", "QDRANT_API_KEY"].map(
      (name) => new RegExp(`^${name}=([0-9a-f]{64})$`, "m").exec(text)?.[1],
    );
    expect(values).not.toContain(undefined);
    expect(new Set(values).size).toBe(3);
    expect(fs.statSync(run.envFile).mode & 0o777).toBe(0o600);
    for (const value of values) expect(run.stdout + run.stderr).not.toContain(value);
  });

  it("does not invent a password for a database that already exists", () => {
    const run = install("memory_postgres_data");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("POSTGRES_PASSWORD");
    expect(fs.existsSync(run.envFile)).toBe(false);
  });

  it("leaves an existing .env alone", () => {
    const run = install("", "MEMORY_API_TOKENS=mine\n");
    expect(run.status, run.stderr).toBe(9);
    expect(fs.readFileSync(run.envFile, "utf8")).toBe("MEMORY_API_TOKENS=mine\n");
  });
});
