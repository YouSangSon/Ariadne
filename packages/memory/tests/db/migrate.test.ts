import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { createPgPool, type PgPool } from "../../src/infrastructure/postgres/connection.js";
import {
  migrateFromEnv,
  readPostgresMigrationSql,
  resolveMigrationDatabaseUrl,
  runMigrations,
} from "../../src/infrastructure/postgres/migrate.js";

type InformationSchemaTableRow = {
  table_name: string;
};

type InformationSchemaColumnRow = {
  column_name: string;
};

const postgresPort = process.env.POSTGRES_PORT ?? "5432";
const adminConnectionString =
  `postgres://memory:memory@127.0.0.1:${postgresPort}/postgres`;
const testConnectionString =
  `postgres://memory:memory@127.0.0.1:${postgresPort}/memory_os_test`;

describe("resolveMigrationDatabaseUrl", () => {
  it("uses DATABASE_URL when provided", () => {
    const databaseUrl = "postgres://memory:memory@127.0.0.1:5432/memory_os";

    expect(
      resolveMigrationDatabaseUrl({
        DATABASE_URL: databaseUrl,
      }),
    ).toBe(databaseUrl);
  });

  it("prefers MIGRATION_DATABASE_URL, which names the owner of the tables", () => {
    expect(resolveMigrationDatabaseUrl({
      DATABASE_URL: "postgres://service@127.0.0.1/memory_os",
      MIGRATION_DATABASE_URL: "postgres://owner@127.0.0.1/memory_os",
    })).toBe("postgres://owner@127.0.0.1/memory_os");
  });

  it("falls back to local migration defaults when env values are absent", () => {
    expect(resolveMigrationDatabaseUrl({})).toBe(
      "postgres://memory:memory@127.0.0.1:5432/memory_os",
    );
  });

  it.each([
    ["DATABASE_URL", { DATABASE_URL: " \n\t " }],
    ["MIGRATION_DATABASE_URL", { MIGRATION_DATABASE_URL: " \n\t " }],
    ["POSTGRES_USER", { POSTGRES_USER: " \n\t " }],
    ["POSTGRES_PASSWORD", { POSTGRES_PASSWORD: " \n\t " }],
    ["POSTGRES_HOST", { POSTGRES_HOST: " \n\t " }],
    ["POSTGRES_PORT", { POSTGRES_PORT: " \n\t " }],
    ["POSTGRES_DB", { POSTGRES_DB: " \n\t " }],
  ])("rejects whitespace-only %s", (name, overrides) => {
    expect(() => resolveMigrationDatabaseUrl(overrides)).toThrow(
      `Invalid ${name}: must contain non-whitespace text`,
    );
  });

  it("rejects a malformed env object", () => {
    expect(() => resolveMigrationDatabaseUrl(null as never)).toThrow(
      "migration env must be an object",
    );
  });

  it("rejects non-string env values", () => {
    expect(() =>
      resolveMigrationDatabaseUrl({ DATABASE_URL: 123 } as never),
    ).toThrow("Invalid DATABASE_URL: must be a string");
  });
});

async function waitForPostgres() {
  let lastError: unknown;

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const adminPool = createPgPool({
      connectionString: adminConnectionString,
    });

    try {
      await adminPool.query("SELECT 1");
      return;
    } catch (error: unknown) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } finally {
      await adminPool.end().catch(() => undefined);
    }
  }

  throw lastError;
}

async function recreateTestDatabase() {
  const adminPool = createPgPool({
    connectionString: adminConnectionString,
  });

  try {
    await adminPool.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      ["memory_os_test"],
    );
    await adminPool.query('DROP DATABASE IF EXISTS "memory_os_test"');
    await adminPool.query('CREATE DATABASE "memory_os_test"');
  } finally {
    await adminPool.end();
  }
}

// Observe server state instead of assuming that a query has reached its lock.
async function waitForBlocker(observer: PgPool, waitingPid: number, blockerPid: number) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const result = await observer.query<{ blocked: boolean }>(
      "SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked",
      [waitingPid, blockerPid],
    );
    if (result.rows[0]?.blocked) return;
    await delay(10);
  }
  throw new Error(`backend ${waitingPid} did not wait for backend ${blockerPid}`);
}

async function overlapMigrations(failAfterDdl: boolean) {
  await recreateTestDatabase();
  const pools = Array.from({ length: 3 }, () => createPgPool({
    connectionString: testConnectionString,
    max: 1,
  }));
  const [observer, first, second] = pools;
  // Test barriers use the bigint keyspace, separate from migration two-int locks.
  const barrier = "731492864019";
  const pending: Promise<unknown>[] = [];
  try {
    const pids = await Promise.all(pools.map(async (pool) => {
      const result = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      return result.rows[0].pid;
    }));
    expect(new Set(pids).size).toBe(3);
    await observer.query(`SELECT pg_advisory_lock(${barrier}::bigint)`);
    // Only injection is synthetic: real PostgreSQL executes the whole batch.
    const pausedPool = {
      query: (sql: string, values?: unknown[]) => !sql.includes("pg_advisory_xact_lock") ? first.query(sql, values) : first.query(`${sql}
        CREATE TABLE migration_rollback_probe (id integer);
        SELECT pg_advisory_xact_lock(${barrier}::bigint);
        ${failAfterDdl ? "SELECT 1 / 0;" : ""}`),
    } as PgPool;
    const firstResult = runMigrations(pausedPool).then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );
    pending.push(firstResult);
    await waitForBlocker(observer, pids[1], pids[0]);
    const secondResult = runMigrations(second).then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );
    pending.push(secondResult);
    await waitForBlocker(observer, pids[2], pids[1]);
    const waitingLocks = await observer.query<{ locktype: string }>(
      "SELECT locktype FROM pg_locks WHERE pid = $1 AND NOT granted",
      [pids[2]],
    );
    await observer.query(`SELECT pg_advisory_unlock(${barrier}::bigint)`);
    const results = await Promise.all([firstResult, secondResult]);
    if (failAfterDdl) {
      expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "22012" } });
      const probe = await observer.query<{ name: string | null }>(
        "SELECT to_regclass('public.migration_rollback_probe')::text AS name",
      );
      expect(probe.rows[0].name).toBeNull();
    } else {
      expect(results[0]).toEqual({ status: "fulfilled" });
    }
    expect(results[1]).toEqual({ status: "fulfilled" });
    expect(waitingLocks.rows).toEqual([{ locktype: "advisory" }]);
    await runMigrations(second);
    const schema = await observer.query<{ name: string | null }>(
      "SELECT to_regclass('public.memory_records')::text AS name",
    );
    expect(schema.rows[0].name).toBe("memory_records");
    const locks = await observer.query(
      "SELECT 1 FROM pg_locks WHERE pid = ANY($1::int[]) AND locktype = 'advisory'",
      [pids.slice(1)],
    );
    expect(locks.rows).toEqual([]);
  } finally {
    await observer.end();
    await Promise.allSettled(pending);
    await Promise.all([first.end(), second.end()]);
  }
}

// Postgres-backed suite: skip when POSTGRES_HOST is unset (e.g. the non-PG CI
// job, or local dev without docker compose). The pg-integration CI job sets
// it explicitly. Local opt-in: `POSTGRES_HOST=127.0.0.1 npm test`.
describe.skipIf(!process.env.POSTGRES_HOST)("runMigrations", () => {
  beforeAll(async () => {
    await waitForPostgres();
    await recreateTestDatabase();
  });

  afterAll(async () => {
    await recreateTestDatabase();
  });

  it("creates canonical Postgres tables for memory state", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const result = await pool.query<InformationSchemaTableRow>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (
            'sources',
            'memory_records',
            'memory_chunks',
            'relationships',
            'context_pack_runs',
            'ingest_jobs',
            'entities',
            'memory_entity_mentions',
            'entity_relationships'
          )
        ORDER BY table_name
      `);

      expect(result.rows.map((row) => row.table_name)).toEqual([
        "context_pack_runs",
        "entities",
        "entity_relationships",
        "ingest_jobs",
        "memory_chunks",
        "memory_entity_mentions",
        "memory_records",
        "relationships",
        "sources",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("applies migration 007 outbox columns to ingest_jobs", async () => {
    // Regression guard: a migration file on disk that is missing from
    // MIGRATION_FILES is silently skipped by runMigrations. This test asserts
    // the 007 columns are present after a fresh migration.
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const result = await pool.query<InformationSchemaColumnRow>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'ingest_jobs'
          AND column_name IN (
            'qdrant_status',
            'qdrant_attempts',
            'qdrant_next_retry_at',
            'qdrant_last_error'
          )
        ORDER BY column_name
      `);

      expect(result.rows.map((row) => row.column_name)).toEqual([
        "qdrant_attempts",
        "qdrant_last_error",
        "qdrant_next_retry_at",
        "qdrant_status",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("applies migration 009 retry visibility column to memory_archive", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const result = await pool.query<InformationSchemaColumnRow>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'memory_archive'
          AND column_name = 'qdrant_next_retry_at'
      `);

      expect(result.rows.map((row) => row.column_name)).toEqual([
        "qdrant_next_retry_at",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("applies migration 010 full-text search column and index", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const columns = await pool.query<InformationSchemaColumnRow>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'memory_records'
          AND column_name = 'search_vector'
      `);
      const indexes = await pool.query<{ indexname: string }>(`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'memory_records'
          AND indexname IN (
            'idx_memory_records_search_vector',
            'idx_memory_records_org_scope_recent'
          )
        ORDER BY indexname
      `);

      expect(columns.rows.map((row) => row.column_name)).toEqual([
        "search_vector",
      ]);
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        "idx_memory_records_org_scope_recent",
        "idx_memory_records_search_vector",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("applies migration 011 entity and temporal graph tables", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const tables = await pool.query<InformationSchemaTableRow>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (
            'entities',
            'memory_entity_mentions',
            'entity_relationships'
          )
        ORDER BY table_name
      `);
      const indexes = await pool.query<{ indexname: string }>(`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_entities_org_kind_normalized',
            'idx_memory_entity_mentions_entity',
            'idx_memory_entity_mentions_memory',
            'idx_entity_relationships_from',
            'idx_entity_relationships_to',
            'idx_entity_relationships_temporal'
          )
        ORDER BY indexname
      `);

      expect(tables.rows.map((row) => row.table_name)).toEqual([
        "entities",
        "entity_relationships",
        "memory_entity_mentions",
      ]);
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        "idx_entities_org_kind_normalized",
        "idx_entity_relationships_from",
        "idx_entity_relationships_temporal",
        "idx_entity_relationships_to",
        "idx_memory_entity_mentions_entity",
        "idx_memory_entity_mentions_memory",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("applies migration 012 memory governance tags table and indexes", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const tables = await pool.query<InformationSchemaTableRow>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'memory_tags'
      `);
      const indexes = await pool.query<{ indexname: string }>(`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'memory_tags'
          AND indexname IN (
            'idx_memory_tags_org_record',
            'idx_memory_tags_org_tag_record',
            'memory_tags_pkey'
          )
        ORDER BY indexname
      `);

      expect(tables.rows.map((row) => row.table_name)).toEqual([
        "memory_tags",
      ]);
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        "idx_memory_tags_org_record",
        "idx_memory_tags_org_tag_record",
        "memory_tags_pkey",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("applies migration 014 close_note column to goal_runs", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const result = await pool.query<InformationSchemaColumnRow>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'goal_runs'
          AND column_name = 'close_note'
      `);

      expect(result.rows.map((row) => row.column_name)).toEqual(["close_note"]);
    } finally {
      await pool.end();
    }
  });

  it("starts without waiting for a backup when the schema is already current", async () => {
    const pool = createPgPool({ connectionString: testConnectionString });
    const backup = createPgPool({ connectionString: testConnectionString });

    try {
      await runMigrations(pool);
      const reader = await backup.connect();
      await reader.query("BEGIN; LOCK TABLE memory_records IN ACCESS SHARE MODE"); // what pg_dump holds
      const start = pool.query("SET statement_timeout = 3000").then(() => runMigrations(pool));
      await expect(start).resolves.toBeUndefined();
      await reader.query("ROLLBACK");
      reader.release();

      await pool.query("UPDATE applied_schema SET sha256 = 'older'; ALTER TABLE memory_records DROP COLUMN revalidation");
      await runMigrations(pool);
      await pool.query("SELECT revalidation FROM memory_records");

      await pool.query("ALTER TABLE memory_records DROP COLUMN revalidation");
      await migrateFromEnv({ DATABASE_URL: testConnectionString });
      await pool.query("SELECT revalidation FROM memory_records");
    } finally {
      await pool.end();
      await backup.end();
    }
  });

  it("checks the archive reasons once, not in every later upgrade", async () => {
    const pool = createPgPool({ connectionString: testConnectionString });
    const constraint = async () =>
      (await pool.query("SELECT oid, pg_get_constraintdef(oid) AS text FROM pg_constraint WHERE conname = 'memory_archive_archive_reason_check'")).rows;

    try {
      await runMigrations(pool);
      const before = await constraint();
      await runMigrations(pool, { always: true });
      expect(await constraint()).toEqual(before); // a new one has a new oid

      await pool.query(`ALTER TABLE memory_archive DROP CONSTRAINT memory_archive_archive_reason_check;
        ALTER TABLE memory_archive ADD CONSTRAINT memory_archive_archive_reason_check CHECK (archive_reason IN ('duplicate', 'decay'))`);
      await runMigrations(pool, { always: true });
      expect(await constraint()).toEqual([{ oid: expect.any(Number), text: before[0]!.text }]);
    } finally {
      await pool.end();
    }
  });

  it("lets other queries pass while a table is in use, and upgrades as soon as it is free", async () => {
    const pool = createPgPool({ connectionString: testConnectionString });
    const other = createPgPool({ connectionString: testConnectionString });
    const reader = await other.connect();
    const makeOld = () => pool.query("UPDATE applied_schema SET sha256 = 'older'");
    const holdTable = () => reader.query("BEGIN; LOCK TABLE memory_records IN ACCESS SHARE MODE"); // what pg_dump holds

    try {
      await runMigrations(pool);
      await makeOld();
      await holdTable();
      const refused = runMigrations(pool, { tableLockTimeoutMs: 100 });
      await expect(refused).rejects.toThrow(/not upgraded: another session kept a table in use.*Nothing was changed/);

      const upgrade = runMigrations(pool, { tableLockTimeoutMs: 500 });
      await delay(200);
      await other.query("SELECT count(*) FROM memory_records"); // stood behind the upgrade for as long as the backup ran
      await reader.query("ROLLBACK");
      await upgrade;
    } finally {
      reader.release(true);
      await pool.end();
      await other.end();
    }
  }, 20_000);

  it("does not touch a database that a newer build migrated", async () => {
    const pool = createPgPool({ connectionString: testConnectionString });

    try {
      await runMigrations(pool);
      await pool.query("UPDATE applied_schema SET sha256 = 'newer', version = 999; ALTER TABLE memory_records DROP COLUMN revalidation");
      const refused = /schema version 999.*supports up to 18.*Nothing was changed/;
      await expect(runMigrations(pool)).rejects.toThrow(refused);
      await expect(migrateFromEnv({ DATABASE_URL: testConnectionString })).rejects.toThrow(refused);
      const { rows } = await pool.query("SELECT sha256, version FROM applied_schema");
      expect(rows).toEqual([{ sha256: "newer", version: 999 }]);
      await expect(pool.query("SELECT revalidation FROM memory_records")).rejects.toThrow("does not exist");

      // A marker from before versions were stored is older, not newer.
      await pool.query("ALTER TABLE applied_schema DROP COLUMN version");
      await runMigrations(pool);
      await pool.query("SELECT revalidation FROM memory_records");
      expect((await pool.query("SELECT version FROM applied_schema")).rows).toEqual([{ version: 18 }]);
    } finally {
      await pool.query("UPDATE applied_schema SET sha256 = 'older', version = 0");
      await pool.end();
    }
  });

  it("applies migration 015 background queue metrics indexes", async () => {
    const pool = createPgPool({
      connectionString: testConnectionString,
    });

    try {
      await runMigrations(pool);

      const result = await pool.query<{ indexname: string }>(`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_ingest_jobs_qdrant_pending_status',
            'idx_ingest_jobs_qdrant_failed_status',
            'idx_memory_archive_qdrant_pending_status',
            'idx_memory_archive_qdrant_failed_status'
          )
        ORDER BY indexname
      `);

      expect(result.rows.map((row) => row.indexname)).toEqual([
        "idx_ingest_jobs_qdrant_failed_status",
        "idx_ingest_jobs_qdrant_pending_status",
        "idx_memory_archive_qdrant_failed_status",
        "idx_memory_archive_qdrant_pending_status",
      ]);
    } finally {
      await pool.end();
    }
  });
  it("serializes overlapping independent migration calls", async () => {
    await overlapMigrations(false);
  });

  it("rolls back DDL and releases the migration guard after a runtime SQL failure", async () => {
    await overlapMigrations(true);
  });

});

describe("readPostgresMigrationSql", () => {
  it.each([
    {
      options: null,
      message: "migration sql options must be an object",
    },
    {
      options: { readFile: "not-a-function" },
      message: "readFile must be a function",
    },
    {
      options: { migrationFilePath: 123 },
      message: "migrationFilePath must be a string",
    },
    {
      options: { migrationFilePath: " \n\t " },
      message: "migrationFilePath must contain non-whitespace text",
    },
  ])("rejects malformed options %#", ({ options, message }) => {
    expect(() => readPostgresMigrationSql(options as never)).toThrow(message);
  });

  it("falls back to the embedded Postgres migration when the sql asset is unavailable", () => {
    const sql = readPostgresMigrationSql({
      readFile(filePath) {
        const error = new Error(`missing: ${filePath}`) as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      },
    });

    const statements = (text: string) => text.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim();
    expect(statements(sql)).toBe(statements(readPostgresMigrationSql()));
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS sources");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS ingest_jobs");
    // The embedded snapshot must mirror every on-disk migration so bundled-
    // dist deployments see the same schema as file-based runs.
    expect(sql).toContain("qdrant_status");
    expect(sql).toContain("idx_ingest_jobs_qdrant_pending_retry");
    expect(sql).toContain("qdrant_next_retry_at");
    expect(sql).toContain("idx_memory_archive_qdrant_pending_retry");
    expect(sql).toContain("search_vector tsvector");
    expect(sql).toContain("idx_memory_records_search_vector");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS entities");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS memory_entity_mentions");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS entity_relationships");
    expect(sql).toContain("idx_memory_entity_mentions_entity");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS memory_tags");
    expect(sql).toContain("idx_memory_tags_org_tag_record");
    expect(sql).toContain("idx_memory_tags_org_record");
    // 013_add_goal_runs: the embedded snapshot must mirror the on-disk
    // migration so bundled-dist deployments get goal-run support.
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS goal_runs");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS goal_run_iterations");
    expect(sql).toContain("idx_goal_runs_org_scope_status");
    expect(sql).toContain("idx_memory_records_goal_run");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS close_note TEXT");
    expect(sql).toContain("idx_ingest_jobs_qdrant_pending_status");
    expect(sql).toContain("idx_ingest_jobs_qdrant_failed_status");
    expect(sql).toContain("idx_memory_archive_qdrant_pending_status");
    expect(sql).toContain("idx_memory_archive_qdrant_failed_status");
  });
});

// A libc change cannot be produced in one container, so these set what PostgreSQL records in that case.
describe.skipIf(!process.env.POSTGRES_HOST)("text order of the database", () => {
  const recordVersion = (pool: PgPool, version: string | null) =>
    pool.query("UPDATE pg_database SET datcollversion = $1 WHERE datname = current_database()", [version]);

  it("refuses a database whose indexes another C library sorted, and allows a version change", async () => {
    const pool = createPgPool({ connectionString: testConnectionString });
    const { rows } = await pool.query<{ actual: string | null }>(
      "SELECT pg_database_collation_actual_version(oid) AS actual FROM pg_database WHERE datname = current_database()",
    );
    const actual = rows[0]!.actual;
    try {
      await recordVersion(pool, actual === null ? "2.36" : null);
      await expect(runMigrations(pool)).rejects.toThrow(/another C library.*troubleshooting/s);
      if (actual !== null) {
        await recordVersion(pool, "2.36");
        await runMigrations(pool);
      }
    } finally {
      await recordVersion(pool, actual);
      await pool.end();
    }
  });
});

describe("runMigrations", () => {
  it.each([
    {
      pool: null,
      message: "migration pool must be an object",
    },
    {
      pool: { query: "not-a-function" },
      message: "migration pool.query must be a function",
    },
  ])("rejects malformed pool input %#", async ({ pool, message }) => {
    await expect(runMigrations(pool as never)).rejects.toThrow(message);
  });
});

describe("migration files", () => {
  // Databases outside have run these files, so a change belongs in a new file. Add a line for each new one.
  const RELEASED = {
    "001_initial.sql": "8ae95476de645f439478667b972089479c2b1d60ee8f04303063c58b6c20cf75",
    "002_add_organization.sql": "51220ec1a52f797f36b9ad969938b14d733b9d76e96641637b2bd10c52e1fae9",
    "003_add_audit_log.sql": "63f9a2e632f9207f1324e32a88b3bc3c2189ebceaed8989648a858bf133f1c14",
    "004_add_cascade_indexes.sql": "eee5f8ccfa451e977ee23c58c4f1d3cba12505354ff43da2e57fef5295f55c87",
    "005_add_compaction_archive.sql": "e58773ff586ee16344b962caa1375f3a654fdd8b397c814b8a8cff578eb5186b",
    "006_add_archive_unarchive.sql": "1306f695de3f063c411024986bed878f3694b8a51d1702529a1a164147554069",
    "007_ingest_jobs_qdrant_outbox.sql": "17f538bf45fff8b00ef9dbd4d6d0a24b1df9faa3ea1ad21ece1ba7e9313d2762",
    "008_chunks_fk_index.sql": "b0e594edb8957335931c3a1aa6b5d33999a6b7c01b334e110af572dbd0d48d82",
    "009_memory_archive_qdrant_retry.sql": "10bbb4e18f75530cc5a2a1156f93b83242d8c5503857b7fb6e13738e526443db",
    "010_postgres_full_text_search.sql": "2c1464dee1d9ef87c6f8084375a359f48ac37422c11f8ce31f839fa93b5aa447",
    "011_entity_temporal_graph.sql": "cf0662664797a6956f0a1ce6f567a0cef687839324eb6c3cb91f2d8c59f25e4c",
    "012_memory_governance_tags.sql": "289e9e7565ffebb8275413a71d3b2f1fcefff0be13fafa846165292c96cd89a5",
    "013_add_goal_runs.sql": "72470c78b1a40a5d820ab449d6e704d9c3050d36eb8a38acb177855f63b5a44a",
    "014_add_goal_run_close_note.sql": "7d71f6b9f78ea77bba86ae6dc3b6ae64656de9ba5ca7d4071b9ee5e2405ee213",
    "015_background_queue_metrics_indexes.sql": "0551876f7ad7acc0324c4a98b8d5575dd6d116aff9c8c7c9487fc43ec57f0956",
    "016_memory_revalidation.sql": "f817eb75d3befbdc35574814b1ad087cfc6b3213016d69fbc0fdc00146b9b77f",
    "017_identical_memory_index.sql": "42693644549ef7db2b07088a785d60d4ef32cc0f3c49f447d7ed6e8e44df3cae",
    "018_edited_memory_copies.sql": "8bb19ba0171eb22c53ebb31735d8b9a33d4646b4545e8b8b115e44084e1a0bdc",
  };

  it("do not change after their release", () => {
    const directory = new URL("../../src/db/migrations/", import.meta.url);
    const actual = Object.fromEntries(readdirSync(directory).sort().map((name) =>
      [name, createHash("sha256").update(readFileSync(new URL(name, directory))).digest("hex")]));
    expect(actual).toEqual(RELEASED);
  });
});
