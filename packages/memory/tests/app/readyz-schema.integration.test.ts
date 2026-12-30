import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgPool, type PgPool } from "../../src/infrastructure/postgres/connection.js";
import { closeOperatorServer, startOperatorServer } from "../../src/interfaces/http/server.js";

const adminUrl = process.env.DATABASE_URL;
const enabled = process.env.AKASHA_WRITE_CONCURRENCY_TEST === "1" && adminUrl !== undefined;

describe.runIf(enabled)("/readyz and the stored schema", () => {
  const name = `readyz_schema_${process.pid}`;
  const url = adminUrl?.replace(/\/[^/]*$/, `/${name}`) ?? "";
  let admin: PgPool;
  let database: PgPool;
  let server: ReturnType<typeof startOperatorServer> | undefined;

  beforeAll(async () => {
    admin = createPgPool({ connectionString: adminUrl! });
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
    database = createPgPool({ connectionString: url });
  });

  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("PORT", "8787");
    // The CI job has no Qdrant. The schema must open without it.
    vi.stubEnv("VECTOR_BACKEND", "qdrant");
    vi.stubEnv("QDRANT_URL", "http://127.0.0.1:1");
    vi.stubEnv("QDRANT_API_KEY", "unused");
    vi.stubEnv("EMBEDDING_PROVIDER", "local");
    // With both workers off, only /readyz opens the database.
    vi.stubEnv("COMPACTION_SWEEP_ENABLED", "false");
    vi.stubEnv("INGEST_SWEEP_ENABLED", "false");
  });

  afterEach(async () => {
    if (server) await closeOperatorServer(server);
    server = undefined;
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await database.end();
    // The server keeps its tool-call pool until the process ends.
    await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => admin.query(`DROP DATABASE ${name} WITH (FORCE)`));
    await admin.end();
  });

  async function start(): Promise<() => Promise<{ status: number; checks: Record<string, string> }>> {
    const { resolveServiceConfig } = await import("../../src/infrastructure/configuration/config.js");
    server = startOperatorServer({
      config: { ...resolveServiceConfig(), port: 0 },
      bearerTokens: [],
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
    });
    if (!server.address()) await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    return async () => {
      const res = await fetch(`http://127.0.0.1:${port}/readyz`);
      const { data } = (await res.json()) as { data: { checks: { name: string; status: string }[] } };
      return { status: res.status, checks: Object.fromEntries(data.checks.map((check) => [check.name, check.status])) };
    };
  }

  const ready = { status: 200, checks: { postgres: "ok", qdrant: "fail", schema: "ok" } };
  const refused = { status: 503, checks: { postgres: "ok", qdrant: "fail", schema: "fail" } };

  it("migrates an empty or older database and keeps serving after a newer build migrates it", async () => {
    const readyz = await start();
    await vi.waitFor(async () => expect(await readyz()).toEqual(ready), { timeout: 20_000, interval: 200 });
    expect((await database.query("SELECT count(*)::int AS rows FROM applied_schema")).rows).toEqual([{ rows: 1 }]);

    await database.query("UPDATE applied_schema SET sha256 = 'newer', version = 999");
    expect(await readyz()).toEqual(ready);
  }, 60_000);

  it("is not ready on a database that a newer build migrated", async () => {
    await database.query("UPDATE applied_schema SET sha256 = 'newer', version = 999");
    const readyz = await start();
    expect(await readyz()).toEqual(refused);
    expect(await readyz()).toEqual(refused);
  }, 60_000);

  it("becomes ready once an older schema can be migrated", async () => {
    await database.query("UPDATE applied_schema SET sha256 = 'older', version = 1");
    const blocker = await database.connect();
    try {
      await blocker.query("BEGIN; LOCK TABLE memory_records IN ACCESS SHARE MODE");
      const readyz = await start();
      expect(await readyz()).toEqual(refused);
      await blocker.query("ROLLBACK");
      await vi.waitFor(async () => expect(await readyz()).toEqual(ready), { timeout: 20_000, interval: 200 });
    } finally {
      blocker.release();
    }
  }, 60_000);
});
