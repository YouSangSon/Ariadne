import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../files/entry-point.js";
import { plainTextConnections, resolvePostgresPoolConfig, resolveVectorSettings } from "../configuration/config.js";
import { rootLogger } from "../observability/logger.js";
import { createPgVectorIndex } from "../vector/pgvector-index.js";
import { createPgPool, explainMissingSchemaRights, type PgPool } from "./connection.js";

const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db");

// Migrations apply in this order. New migrations append to the array. The
// runner concatenates the SQL and submits it as one query — Postgres
// supports multi-statement bodies. Each migration is idempotent (CREATE
// TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS) so re-running on an
// already-migrated database is a no-op.
const MIGRATION_FILES = [
  "001_initial.sql",
  "002_add_organization.sql",
  "003_add_audit_log.sql",
  "004_add_cascade_indexes.sql",
  "005_add_compaction_archive.sql",
  "006_add_archive_unarchive.sql",
  "007_ingest_jobs_qdrant_outbox.sql",
  "008_chunks_fk_index.sql",
  "009_memory_archive_qdrant_retry.sql",
  "010_postgres_full_text_search.sql",
  "011_entity_temporal_graph.sql",
  "012_memory_governance_tags.sql",
  "013_add_goal_runs.sql",
  "014_add_goal_run_close_note.sql",
  "015_background_queue_metrics_indexes.sql",
  "016_memory_revalidation.sql",
  "017_identical_memory_index.sql",
  "018_edited_memory_copies.sql",
] as const;

const embeddedPostgresMigrationSql = `CREATE TABLE IF NOT EXISTS sources (
  id BIGSERIAL PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  title TEXT,
  content_hash TEXT NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS memory_records (
  id BIGSERIAL PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  project_key TEXT,
  kind TEXT NOT NULL,
  title TEXT,
  content TEXT NOT NULL,
  summary TEXT,
  durability TEXT NOT NULL DEFAULT 'ephemeral',
  importance INTEGER NOT NULL DEFAULT 0,
  source_id BIGINT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS memory_chunks (
  id BIGSERIAL PRIMARY KEY,
  memory_record_id BIGINT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  embedding_provider TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding_dimensions INTEGER NOT NULL,
  embedding_version TEXT NOT NULL,
  qdrant_point_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (memory_record_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS relationships (
  id BIGSERIAL PRIMARY KEY,
  from_memory_record_id BIGINT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  to_memory_record_id BIGINT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS context_pack_runs (
  id BIGSERIAL PRIMARY KEY,
  project_key TEXT NOT NULL,
  task TEXT NOT NULL,
  selected_memory_ids JSONB NOT NULL,
  pack_markdown TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ingest_jobs (
  id BIGSERIAL PRIMARY KEY,
  memory_record_id BIGINT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE sources
  ADD COLUMN IF NOT EXISTS organization_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE memory_records
  ADD COLUMN IF NOT EXISTS organization_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE memory_chunks
  ADD COLUMN IF NOT EXISTS organization_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE ingest_jobs
  ADD COLUMN IF NOT EXISTS organization_id TEXT NOT NULL DEFAULT 'default';

ALTER TABLE context_pack_runs
  ADD COLUMN IF NOT EXISTS organization_id TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS idx_memory_records_org_scope
  ON memory_records (organization_id, scope_type, scope_id);

CREATE INDEX IF NOT EXISTS idx_memory_records_org_project
  ON memory_records (organization_id, project_key)
  WHERE project_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sources_org_scope
  ON sources (organization_id, scope_type, scope_id);

CREATE INDEX IF NOT EXISTS idx_memory_chunks_org_record
  ON memory_chunks (organization_id, memory_record_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  organization_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  tool TEXT NOT NULL,
  project_key TEXT,
  outcome TEXT NOT NULL,
  error_message TEXT,
  duration_ms INTEGER NOT NULL,
  request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_org_recent
  ON audit_log (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_tool_recent
  ON audit_log (tool, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_actor_recent
  ON audit_log (actor, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_relationships_from_memory_record
  ON relationships (from_memory_record_id);

CREATE INDEX IF NOT EXISTS idx_relationships_to_memory_record
  ON relationships (to_memory_record_id);

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_memory_record
  ON ingest_jobs (memory_record_id);

CREATE TABLE IF NOT EXISTS compaction_runs (
  id                 BIGSERIAL    PRIMARY KEY,
  organization_id    TEXT         NOT NULL,
  actor              TEXT         NOT NULL,
  scope_type         TEXT         NOT NULL,
  scope_id           TEXT         NOT NULL,
  dry_run            BOOLEAN      NOT NULL,
  status             TEXT         NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','completed','failed')),
  archived_count     INTEGER      NOT NULL DEFAULT 0,
  duplicate_count    INTEGER      NOT NULL DEFAULT 0,
  decay_count        INTEGER      NOT NULL DEFAULT 0,
  qdrant_failed      INTEGER      NOT NULL DEFAULT 0,
  error_message      TEXT,
  plan_generated_at  TIMESTAMPTZ  NOT NULL,
  started_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  completed_at       TIMESTAMPTZ,
  idempotency_key    UUID         NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_compaction_runs_org_recent
  ON compaction_runs (organization_id, started_at DESC);

CREATE TABLE IF NOT EXISTS memory_archive (
  id                    BIGSERIAL    PRIMARY KEY,
  compaction_run_id     BIGINT       NOT NULL REFERENCES compaction_runs(id),
  organization_id       TEXT         NOT NULL,
  source_record_id      BIGINT       NOT NULL,
  archive_reason        TEXT         NOT NULL
                        CHECK (archive_reason IN ('duplicate','decay')),
  scope_type            TEXT         NOT NULL,
  scope_id              TEXT         NOT NULL,
  project_key           TEXT,
  kind                  TEXT         NOT NULL,
  title                 TEXT,
  content               TEXT         NOT NULL,
  summary               TEXT,
  durability            TEXT         NOT NULL,
  importance            INTEGER      NOT NULL,
  decay_score           NUMERIC(8,6),
  kept_record_id        BIGINT,
  qdrant_point_ids      TEXT[]       NOT NULL DEFAULT '{}',
  qdrant_status         TEXT         NOT NULL DEFAULT 'pending'
                        CHECK (qdrant_status IN ('pending','deleted','failed')),
  qdrant_attempt_count  INTEGER      NOT NULL DEFAULT 0,
  qdrant_last_error     TEXT,
  qdrant_cleaned_at     TIMESTAMPTZ,
  original_created_at   TIMESTAMPTZ  NOT NULL,
  original_updated_at   TIMESTAMPTZ  NOT NULL,
  archived_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (compaction_run_id, source_record_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_archive_org_recent
  ON memory_archive (organization_id, archived_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_archive_run
  ON memory_archive (compaction_run_id);

CREATE INDEX IF NOT EXISTS idx_memory_archive_qdrant_pending
  ON memory_archive (archived_at)
  WHERE qdrant_status = 'pending' AND array_length(qdrant_point_ids, 1) > 0;

ALTER TABLE audit_log
  ADD COLUMN IF NOT EXISTS metadata JSONB;

ALTER TABLE memory_archive
  ADD COLUMN IF NOT EXISTS source_id BIGINT;

ALTER TABLE memory_archive
  ADD COLUMN IF NOT EXISTS unarchived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_memory_archive_unarchived_pending
  ON memory_archive (organization_id, archived_at DESC)
  WHERE unarchived_at IS NULL;

-- 007_ingest_jobs_qdrant_outbox: outbox columns for the qdrant retry sweeper.
-- Mirrors src/db/migrations/007_ingest_jobs_qdrant_outbox.sql so the embedded
-- snapshot stays in sync for bundled-dist deployments.
ALTER TABLE ingest_jobs
  ADD COLUMN IF NOT EXISTS qdrant_status TEXT NOT NULL DEFAULT 'pending'
                           CHECK (qdrant_status IN ('pending','completed','failed'));

ALTER TABLE ingest_jobs
  ADD COLUMN IF NOT EXISTS qdrant_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE ingest_jobs
  ADD COLUMN IF NOT EXISTS qdrant_next_retry_at TIMESTAMPTZ;

ALTER TABLE ingest_jobs
  ADD COLUMN IF NOT EXISTS qdrant_last_error TEXT;

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_qdrant_pending_retry
  ON ingest_jobs (qdrant_next_retry_at)
  WHERE qdrant_status = 'pending'
    AND qdrant_next_retry_at IS NOT NULL;

-- PERF-6: single-column index so bare memory_record_id predicates
-- (e.g. cascade delete) don't fall back to a seq-scan.
CREATE INDEX IF NOT EXISTS idx_memory_chunks_record ON memory_chunks(memory_record_id);

-- Archive cleanup retry visibility for compaction Qdrant/vector cleanup.
--
-- qdrant_next_retry_at doubles as the due timestamp and claim visibility
-- timeout. A sweeper claim pushes the timestamp into the near future; success
-- clears it via qdrant_status='deleted', failure reschedules or marks failed.

ALTER TABLE memory_archive
  ADD COLUMN IF NOT EXISTS qdrant_next_retry_at TIMESTAMPTZ;

UPDATE memory_archive
SET qdrant_next_retry_at = archived_at
WHERE qdrant_status = 'pending'
  AND qdrant_next_retry_at IS NULL
  AND array_length(qdrant_point_ids, 1) > 0;

DROP INDEX IF EXISTS idx_memory_archive_qdrant_pending;

CREATE INDEX IF NOT EXISTS idx_memory_archive_qdrant_pending_retry
  ON memory_archive (qdrant_next_retry_at, archived_at)
  WHERE qdrant_status = 'pending'
    AND qdrant_next_retry_at IS NOT NULL
    AND array_length(qdrant_point_ids, 1) > 0;

-- Full-text lexical search support for Postgres-backed memory retrieval.
-- Mirrors src/db/migrations/010_postgres_full_text_search.sql.
ALTER TABLE memory_records
  ADD COLUMN IF NOT EXISTS search_vector tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(content, '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(summary, '')), 'C') ||
    setweight(to_tsvector('simple', coalesce(project_key, '')), 'D') ||
    setweight(to_tsvector('simple', coalesce(kind, '')), 'D')
  ) STORED;

CREATE INDEX IF NOT EXISTS idx_memory_records_search_vector
  ON memory_records USING GIN (search_vector);

CREATE INDEX IF NOT EXISTS idx_memory_records_org_scope_recent
  ON memory_records (organization_id, scope_type, scope_id, id DESC);

-- Persistent entity and temporal graph foundation.
-- Mirrors src/db/migrations/011_entity_temporal_graph.sql.
CREATE TABLE IF NOT EXISTS entities (
  id              BIGSERIAL    PRIMARY KEY,
  organization_id TEXT         NOT NULL,
  kind            TEXT         NOT NULL,
  normalized      TEXT         NOT NULL,
  display_text    TEXT         NOT NULL,
  first_seen_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, kind, normalized)
);

CREATE INDEX IF NOT EXISTS idx_entities_org_kind_normalized
  ON entities (organization_id, kind, normalized);

CREATE TABLE IF NOT EXISTS memory_entity_mentions (
  memory_record_id BIGINT       NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  entity_id        BIGINT       NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  organization_id  TEXT         NOT NULL,
  mention_text     TEXT         NOT NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (memory_record_id, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_memory_entity_mentions_entity
  ON memory_entity_mentions (organization_id, entity_id, memory_record_id);

CREATE INDEX IF NOT EXISTS idx_memory_entity_mentions_memory
  ON memory_entity_mentions (organization_id, memory_record_id);

CREATE TABLE IF NOT EXISTS entity_relationships (
  id                         BIGSERIAL    PRIMARY KEY,
  organization_id            TEXT         NOT NULL,
  from_entity_id             BIGINT       NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  to_entity_id               BIGINT       NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  relation_type              TEXT         NOT NULL,
  evidence_memory_record_id  BIGINT       NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  valid_from                 DATE,
  valid_to                   DATE,
  confidence                 NUMERIC(4,3) NOT NULL DEFAULT 1.0,
  created_at                 TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (
    organization_id,
    from_entity_id,
    to_entity_id,
    relation_type,
    evidence_memory_record_id
  )
);

CREATE INDEX IF NOT EXISTS idx_entity_relationships_from
  ON entity_relationships (organization_id, from_entity_id, relation_type);

CREATE INDEX IF NOT EXISTS idx_entity_relationships_to
  ON entity_relationships (organization_id, to_entity_id, relation_type);

CREATE INDEX IF NOT EXISTS idx_entity_relationships_temporal
  ON entity_relationships (organization_id, valid_from)
  WHERE valid_from IS NOT NULL;

-- Governance tags for canonical memory records.
-- Mirrors src/db/migrations/012_memory_governance_tags.sql.
CREATE TABLE IF NOT EXISTS memory_tags (
  memory_record_id BIGINT       NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  organization_id  TEXT         NOT NULL,
  tag              TEXT         NOT NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (memory_record_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_memory_tags_org_tag_record
  ON memory_tags (organization_id, tag, memory_record_id);

CREATE INDEX IF NOT EXISTS idx_memory_tags_org_record
  ON memory_tags (organization_id, memory_record_id);

-- First-class goal runs (loop-engineering memory).
-- Mirrors src/db/migrations/013_add_goal_runs.sql.
CREATE TABLE IF NOT EXISTS goal_runs (
  id                   BIGSERIAL    PRIMARY KEY,
  organization_id      TEXT         NOT NULL DEFAULT 'default',
  scope_type           TEXT         NOT NULL,
  scope_id             TEXT         NOT NULL,
  project_key          TEXT,
  goal                 TEXT         NOT NULL,
  termination_criteria TEXT,
  status               TEXT         NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','completed','abandoned')),
  iteration_count      INTEGER      NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  closed_at            TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS goal_run_iterations (
  id               BIGSERIAL    PRIMARY KEY,
  goal_run_id      BIGINT       NOT NULL REFERENCES goal_runs(id) ON DELETE CASCADE,
  organization_id  TEXT         NOT NULL DEFAULT 'default',
  iteration_index  INTEGER      NOT NULL,
  attempt          TEXT         NOT NULL,
  outcome          TEXT         NOT NULL
                   CHECK (outcome IN ('success','failure','partial')),
  summary          TEXT,
  error            TEXT,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (goal_run_id, iteration_index)
);

ALTER TABLE memory_records
  ADD COLUMN IF NOT EXISTS goal_run_id BIGINT REFERENCES goal_runs(id);

CREATE INDEX IF NOT EXISTS idx_goal_runs_org_scope_status
  ON goal_runs (organization_id, scope_type, scope_id, status);

CREATE INDEX IF NOT EXISTS idx_goal_run_iterations_run
  ON goal_run_iterations (goal_run_id, iteration_index);

CREATE INDEX IF NOT EXISTS idx_memory_records_goal_run
  ON memory_records (goal_run_id)
  WHERE goal_run_id IS NOT NULL;

ALTER TABLE goal_runs
  ADD COLUMN IF NOT EXISTS close_note TEXT;

-- Partial indexes for scrape-time background queue backlog gauges.
-- Mirrors src/db/migrations/015_background_queue_metrics_indexes.sql.
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_qdrant_pending_status
  ON ingest_jobs (id)
  WHERE qdrant_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_qdrant_failed_status
  ON ingest_jobs (id)
  WHERE qdrant_status = 'failed';

CREATE INDEX IF NOT EXISTS idx_memory_archive_qdrant_pending_status
  ON memory_archive (id)
  WHERE qdrant_status = 'pending'
    AND array_length(qdrant_point_ids, 1) > 0;

CREATE INDEX IF NOT EXISTS idx_memory_archive_qdrant_failed_status
  ON memory_archive (id)
  WHERE qdrant_status = 'failed'
    AND array_length(qdrant_point_ids, 1) > 0;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS revalidation JSONB;
ALTER TABLE memory_archive ADD COLUMN IF NOT EXISTS revalidation JSONB;

-- Mirrors src/db/migrations/017_identical_memory_index.sql.
CREATE INDEX IF NOT EXISTS idx_memory_records_scope_content
  ON memory_records (organization_id, scope_type, scope_id, hashtextextended(content, 0));

-- Mirrors src/db/migrations/018_edited_memory_copies.sql.
DO $edited$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'memory_archive'::regclass
      AND conname = 'memory_archive_archive_reason_check'
      AND pg_get_constraintdef(oid) LIKE '%edited%'
  ) THEN
    ALTER TABLE memory_archive ALTER COLUMN compaction_run_id DROP NOT NULL;
    ALTER TABLE memory_archive DROP CONSTRAINT IF EXISTS memory_archive_archive_reason_check;
    ALTER TABLE memory_archive ADD CONSTRAINT memory_archive_archive_reason_check
      CHECK (archive_reason IN ('duplicate', 'decay', 'edited'));
  END IF;
END $edited$;
CREATE INDEX IF NOT EXISTS idx_memory_archive_source_record
  ON memory_archive (organization_id, source_record_id);
`;

export type ReadPostgresMigrationSqlOptions = {
  readFile?: typeof fs.readFileSync;
  migrationFilePath?: string;
};

export function readPostgresMigrationSql(
  options: ReadPostgresMigrationSqlOptions = {},
): string {
  assertReadPostgresMigrationSqlOptions(options);
  const readFile = options.readFile ?? fs.readFileSync;

  // If the caller pinned a single file path (legacy/test override), honor
  // it. Otherwise read every migration in order.
  if (options.migrationFilePath) {
    try {
      return readFile(options.migrationFilePath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return embeddedPostgresMigrationSql;
      }
      throw error;
    }
  }

  const parts: string[] = [];
  for (const filename of MIGRATION_FILES) {
    const filePath = path.join(dbDir, "migrations", filename);
    try {
      parts.push(readFile(filePath, "utf8"));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // If any migration file is missing (e.g., bundled dist without sql
        // assets), fall back to the embedded snapshot which contains all
        // migrations concatenated.
        return embeddedPostgresMigrationSql;
      }
      throw error;
    }
  }

  return parts.join("\n\n");
}

// Stable across releases; two-int keys are separate from record/scope bigint locks.
const MIGRATION_LOCK_NAMESPACE = 0x41524941;
const MIGRATION_LOCK_ID = 0x4d494752;
// Every other query on a table waits behind a schema change that waits for its lock, so each try is short.
const TABLE_LOCK_TIMEOUT_MS = 5_000;
const TABLE_LOCK_TRIES = 5;
const LOCK_NOT_AVAILABLE = "55P03";

type RunMigrationsOptions = { always?: boolean; tableLockTimeoutMs?: number };

export async function runMigrations(pool: PgPool, options: RunMigrationsOptions = {}): Promise<void> {
  assertMigrationPool(pool);
  try {
    await applyMigrations(pool, options);
  } catch (error: unknown) {
    throw explainMissingSchemaRights(error);
  }
}

async function applyMigrations(pool: PgPool, options: RunMigrationsOptions): Promise<void> {
  const tableLockTimeoutMs = options.tableLockTimeoutMs ?? TABLE_LOCK_TIMEOUT_MS;

  const sql = readPostgresMigrationSql();
  // Comments and spacing differ between the SQL files and the embedded copy, so they must not count as a change.
  const sha256 = createHash("sha256")
    .update(sql.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim())
    .digest("hex");
  await assertSameTextOrder(pool);
  if (!options.always && (await isApplied(pool, sha256))) return;

  const version = Number.parseInt(MIGRATION_FILES.at(-1)!, 10);
  // One simple-query message keeps lock + DDL atomic; migrations must not control transactions.
  // An older build that stays in use next to a newer one must not mark the database as old again.
  // The limit starts behind the advisory lock: waiting for another migration blocks nobody.
  const batch = `SELECT pg_catalog.pg_advisory_xact_lock(${MIGRATION_LOCK_NAMESPACE}, ${MIGRATION_LOCK_ID});
SET LOCAL lock_timeout = ${tableLockTimeoutMs};
CREATE TABLE IF NOT EXISTS applied_schema (only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row), sha256 TEXT NOT NULL);
ALTER TABLE applied_schema ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0;
DO $newer$ BEGIN
  IF EXISTS (SELECT 1 FROM applied_schema WHERE version > ${version}) THEN
    RAISE EXCEPTION 'The database has schema version %, but this build supports up to ${version}. Nothing was changed. Use the newer build that migrated it.', (SELECT version FROM applied_schema);
  END IF;
END $newer$;
${sql}
INSERT INTO applied_schema (sha256, version) VALUES ('${sha256}', ${version})
  ON CONFLICT (only_row) DO UPDATE SET sha256 = EXCLUDED.sha256, version = EXCLUDED.version;`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query(batch);
      return;
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code !== LOCK_NOT_AVAILABLE) throw error;
      if (attempt === TABLE_LOCK_TRIES) {
        throw new Error(
          `The schema was not upgraded: another session kept a table in use during ${TABLE_LOCK_TRIES} tries. ` +
            "Nothing was changed. Wait until a backup or another long transaction has ended, and start again.",
          { cause: error },
        );
      }
      rootLogger.warn(
        { event: "postgres.migration_waits", attempt },
        "a table is in use, so the schema upgrade lets other queries pass and tries again",
      );
      await delay(tableLockTimeoutMs / 5);
    }
  }
}

// Text indexes keep the order of the C library that built them. Under another one, lookups miss rows and unique
// indexes accept duplicates. Alpine (musl) records no version, so PostgreSQL itself does not warn about this change.
async function assertSameTextOrder(pool: PgPool): Promise<void> {
  const server = await pool.query<{ version: number }>("SELECT current_setting('server_version_num')::int AS version");
  if (Number(server.rows[0]?.version) < 150000) return; // recorded since PostgreSQL 15
  const { rows } = await pool.query<{ recorded: string | null; actual: string | null }>(
    `SELECT datcollversion AS recorded, pg_database_collation_actual_version(oid) AS actual
     FROM pg_database WHERE datname = current_database()`,
  );
  const { recorded = null, actual = null } = rows[0] ?? {};
  if ((recorded === null) !== (actual === null)) {
    throw new Error(
      "This database was created by a PostgreSQL image with another C library (for example Alpine and then Debian), " +
        "which sorts text differently, so its indexes would miss rows and accept duplicates. Nothing was changed. " +
        "Start the previous image again and move the data with a backup, see docs/troubleshooting.md#another-c-library.",
    );
  }
  if (recorded !== actual) {
    rootLogger.warn(
      { event: "postgres.collation_version_changed", recorded, actual },
      "The text order of PostgreSQL may have changed with its image. Run REINDEX DATABASE and then ALTER DATABASE ... REFRESH COLLATION VERSION.",
    );
  }
}

// ALTER TABLE takes an exclusive lock even when it changes nothing, so a start during pg_dump would block every query.
async function isApplied(pool: PgPool, sha256: string): Promise<boolean> {
  const table = await pool.query<{ present: boolean }>("SELECT to_regclass('applied_schema') IS NOT NULL AS present");
  if (!table.rows[0]?.present) return false;
  const { rows } = await pool.query("SELECT 1 FROM applied_schema WHERE sha256 = $1", [sha256]);
  return rows.length > 0;
}

export function resolveMigrationDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const candidate = assertObject(env, "migration env");

  // The owner of the tables, when the service itself runs as a user with fewer rights.
  if (candidate.MIGRATION_DATABASE_URL !== undefined) {
    return requireMigrationEnv(candidate.MIGRATION_DATABASE_URL, "MIGRATION_DATABASE_URL");
  }

  if (candidate.DATABASE_URL !== undefined) {
    return requireMigrationEnv(candidate.DATABASE_URL, "DATABASE_URL");
  }

  const user = migrationEnvOrDefault(
    candidate.POSTGRES_USER,
    "memory",
    "POSTGRES_USER",
  );
  const password = migrationEnvOrDefault(
    candidate.POSTGRES_PASSWORD,
    "memory",
    "POSTGRES_PASSWORD",
  );
  const host = migrationEnvOrDefault(
    candidate.POSTGRES_HOST,
    "127.0.0.1",
    "POSTGRES_HOST",
  );
  const port = migrationEnvOrDefault(
    candidate.POSTGRES_PORT,
    "5432",
    "POSTGRES_PORT",
  );
  const database = migrationEnvOrDefault(
    candidate.POSTGRES_DB,
    "memory_os",
    "POSTGRES_DB",
  );

  return `postgres://${user}:${password}@${host}:${port}/${database}`;
}

function migrationEnvOrDefault(
  value: unknown,
  fallback: string,
  name: string,
): string {
  if (value === undefined) {
    return fallback;
  }

  return requireMigrationEnv(value, name);
}

function requireMigrationEnv(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${name}: must be a string`);
  }
  if (value.trim().length === 0) {
    throw new Error(`Invalid ${name}: must contain non-whitespace text`);
  }

  return value;
}

export async function migrateFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const databaseUrl = resolveMigrationDatabaseUrl(env);
  for (const warning of plainTextConnections({ databaseUrl })) {
    rootLogger.warn({ event: "connection.plain_text" }, warning);
  }
  const pool = createPgPool({
    connectionString: databaseUrl,
    ...resolvePostgresPoolConfig(env),
  });

  try {
    // An operator runs this to repair the schema too, so the marker does not count.
    await runMigrations(pool, { always: true });
    const { vectorBackend, dimensions } = resolveVectorSettings(env);
    if (vectorBackend === "pgvector") await createPgVectorIndex(pool).ensureCollection(dimensions);
  } finally {
    await pool.end();
  }
}

if (isEntryPoint(import.meta.url, "../../db/migrate")) {
  if (process.argv.length > 2) {
    // Ignoring --dry-run would change the schema of someone who only wanted to look.
    console.error("migrate takes no arguments; it reads its settings from environment variables");
    process.exit(2);
  }
  migrateFromEnv().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}

function assertReadPostgresMigrationSqlOptions(
  value: unknown,
): asserts value is ReadPostgresMigrationSqlOptions {
  const candidate = assertObject(value, "migration sql options");
  if (candidate.readFile !== undefined) {
    assertFunction(candidate.readFile, "readFile");
  }
  if (candidate.migrationFilePath !== undefined) {
    assertNonBlankText(candidate.migrationFilePath, "migrationFilePath");
  }
}

function assertMigrationPool(value: unknown): asserts value is PgPool {
  const candidate = assertObject(value, "migration pool");
  assertFunction(candidate.query, "migration pool.query");
}

function assertObject(
  value: unknown,
  fieldName: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertFunction(value: unknown, fieldName: string): void {
  if (typeof value !== "function") {
    throw new Error(`${fieldName} must be a function`);
  }
}

function assertNonBlankText(
  value: unknown,
  fieldName: string,
): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
}
