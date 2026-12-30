import fs from "node:fs";
import { describe, expect, it } from "vitest";

const REQUIRED_APP_ENV = [
  "BACKUP_DIR",
  "BACKUP_TARGET_DIR",
  "BACKUP_TARGET_HOST",
  "COMPACTION_SWEEP_ENABLED",
  "COMPACTION_SWEEP_INTERVAL_MS",
  "DATABASE_URL",
  "EMBEDDING_DIMENSIONS",
  "EMBEDDING_MODEL",
  "EMBEDDING_PROVIDER",
  "HOST",
  "INGEST_SWEEP_ENABLED",
  "INGEST_SWEEP_INTERVAL_MS",
  "LEGACY_ANONYMOUS_SEARCH",
  "LOG_LEVEL",
  "MEMORY_API_TOKENS",
  "NODE_ENV",
  "OPENAI_API_KEY",
  "OPENAI_EMBEDDING_MODEL",
  "PG_IDLE_IN_TRANSACTION_TIMEOUT_MS",
  "PG_KEEPALIVE_DELAY_MS",
  "PG_LOCK_TIMEOUT_MS",
  "PG_QUERY_TIMEOUT_MS",
  "PG_STATEMENT_TIMEOUT_MS",
  "PORT",
  "REMOTE_CALL_TIMEOUT_MS",
  "POSTGRES_DB",
  "POSTGRES_PASSWORD",
  "POSTGRES_USER",
  "QDRANT_API_KEY",
  "QDRANT_COLLECTION_NAME",
  "QDRANT_URL",
  "RATE_LIMIT_PER_MINUTE",
  "TRANSFORMERS_EMBEDDING_MODEL",
  "VECTOR_BACKEND",
] as const;

function read(path: string): string {
  return fs.readFileSync(path, "utf8");
}

function services(): Record<string, string> {
  const parts = read("compose.yaml").split(/^services:$/m)[1]?.split(/^volumes:$/m)[0]?.split(/^ {2}(\w+):$/m).slice(1) ?? [];
  const found: Record<string, string> = {};
  for (let index = 0; index < parts.length; index += 2) found[parts[index] ?? ""] = parts[index + 1] ?? "";
  expect(Object.keys(found)).toEqual(["postgres", "qdrant", "app"]);
  return found;
}

describe("compose app service contract", () => {
  it("takes the database images from .env, so that the restore drill uses the version of the server", () => {
    expect(services().postgres).toContain("image: ${POSTGRES_IMAGE:-postgres:16-alpine}\n");
    expect(services().qdrant).toContain("image: ${QDRANT_IMAGE:-qdrant/qdrant:v1.13.2}\n");
    expect(read("compose.pgvector.yaml")).toContain("image: ${POSTGRES_IMAGE:-pgvector/pgvector:pg16}\n");
  });

  it("passes all public runtime env knobs through to the app container", () => {
    const compose = read("compose.yaml");

    for (const name of REQUIRED_APP_ENV) {
      expect(compose).toMatch(new RegExp(`^\\s+${name}:\\s+`, "m"));
    }
  });

  it("gives the app container a Qdrant address of its own and keeps an external QDRANT_URL", () => {
    expect(read("compose.yaml")).toContain("QDRANT_URL: ${COMPOSE_QDRANT_URL:-${QDRANT_URL:-http://qdrant:6333}}");
    expect(read(".env.example")).toMatch(/^COMPOSE_QDRANT_URL=http:\/\/qdrant:6333$/m);
  });

  it("lets the app container use another database user or server", () => {
    expect(read("compose.yaml")).toContain(
      "DATABASE_URL: ${COMPOSE_DATABASE_URL:-postgres://${POSTGRES_USER:-memory}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-memory_os}}",
    );
  });

  it("replaces every address of the operator's own servers in the restore drill", () => {
    const names = new Set(read("compose.yaml").match(/COMPOSE_\w+_URL/g));
    expect([...names].sort()).toEqual(["COMPOSE_DATABASE_URL", "COMPOSE_QDRANT_URL"]);
    for (const name of names) {
      expect(read("src/interfaces/operators/restore-smoke.ts")).toMatch(new RegExp(`^ {4}${name}: "`, "m"));
    }
  });

  it("replaces the production ports in the restore drill", () => {
    const ports = read("compose.restore-smoke.yaml").match(/ports:.*/g);
    expect(ports).toEqual(Array(3).fill("ports: !override"));
  });

  it("has no default credentials", () => {
    const compose = read("compose.yaml");
    expect(compose).not.toMatch(/\$\{(POSTGRES_PASSWORD|QDRANT_API_KEY):-/);
    for (const name of ["POSTGRES_PASSWORD", "QDRANT_API_KEY"]) {
      expect(compose).toContain(`${name}:?`);
      expect(read(".env.example")).toMatch(new RegExp(`^${name}=$`, "m"));
    }
    expect(read(".env.example")).toMatch(/^MEMORY_API_TOKENS=$/m);
  });

  it("limits memory, CPU and processes of every service, and the operator can change the first two", () => {
    for (const [service, block] of Object.entries(services())) {
      const name = service.toUpperCase();
      expect(block).toContain(`mem_limit: \${${name}_MEMORY_LIMIT:-`);
      expect(block).toContain(`cpus: \${${name}_CPU_LIMIT:-`);
      expect(block).toMatch(/^ {4}pids_limit: \d+$/m);
      expect(read(".env.example")).toContain(`# ${name}_MEMORY_LIMIT=`);
      expect(read(".env.example")).toContain(`# ${name}_CPU_LIMIT=`);
    }
  });

  it("gives the app a read-only file system except for its volumes and /tmp", () => {
    expect(services().app).toMatch(/^ {4}read_only: true\n {4}tmpfs:\n {6}- \/tmp$/m);
  });

  it("retries memories whose indexing failed without a setting", () => {
    expect(services().app).toContain("INGEST_SWEEP_ENABLED: ${INGEST_SWEEP_ENABLED:-true}");
  });

  it("defines an unauthenticated readiness healthcheck for the app container", () => {
    const compose = read("compose.yaml");

    expect(compose).toContain("healthcheck:");
    expect(compose).toContain("/readyz");
    expect(compose).toContain("127.0.0.1");
    expect(compose).toContain("CMD-SHELL");
  });

  it("installs curl in the runtime image for the Compose readiness probe", () => {
    const dockerfile = read("docker/app.Dockerfile");

    expect(dockerfile).toContain("apt-get install -y --no-install-recommends curl ca-certificates libgomp1");
  });

  it("keeps the default retrieval runner independent from local compose credentials", () => {
    const runner = read("tests/eval/run-default-stack.sh");
    const composeUp = runner.indexOf("compose up -d postgres qdrant");

    expect(composeUp).toBeGreaterThan(0);
    for (const assignment of [
      "export POSTGRES_USER=memory",
      "export POSTGRES_PASSWORD=memory",
      "export POSTGRES_DB=memory_os",
      'export POSTGRES_PORT="$postgres_port"',
      "export QDRANT_API_KEY=local-qdrant-key",
    ]) {
      const exportIndex = runner.indexOf(assignment);
      expect(exportIndex).toBeGreaterThan(0);
      expect(exportIndex).toBeLessThan(composeUp);
    }
  });
});
