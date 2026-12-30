import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { DATA_DIR, PACKAGE_NAME, PRODUCT_NAME } from "../../domain/branding.js";

export type Db = DatabaseSync;
export const CURRENT_SCHEMA_VERSION = 19;
// Publishing the index of a large repository holds the write lock for seconds.
const WRITE_WAIT_MS = 10_000;
const SQLITE_BUSY = 5;
// Read APIs do not consume the private v17 index-input receipt, and v18 re-assertions
// have a read-only fallback view.
const READ_API_SCHEMA_VERSION = 16;

type OpenDatabaseOptions = {
  readOnly?: boolean;
  // Telemetry writes can skip current-schema projection scans; upgrade and
  // missing-table backfills still run because they do not rely on this flag.
  skipProjectionRepair?: boolean;
};

export function impactDir(repoRoot: string): string {
  return path.join(repoRoot, DATA_DIR);
}

export function databasePath(repoRoot: string): string {
  return path.join(impactDir(repoRoot), 'impact.db');
}

export function ensureImpactDir(repoRoot: string): string {
  const rootReal = realpathSync(path.resolve(repoRoot));
  const dir = impactDir(rootReal);
  mkdirSync(dir, { recursive: true });
  assertPathInside(rootReal, realpathSync(dir), `${PRODUCT_NAME} data directory`);
  return dir;
}

export function openDatabase(repoRoot: string, options: OpenDatabaseOptions = {}): Db {
  const rootReal = realpathSync(path.resolve(repoRoot));
  const dbPath = databasePath(rootReal);
  if (options.readOnly) {
    if (!existsSync(dbPath)) {
      throw new Error(`${PACKAGE_NAME} database not found; run ${PACKAGE_NAME} init and ${PACKAGE_NAME} index first`);
    }
    assertExistingPathInside(rootReal, dbPath, `${PRODUCT_NAME} database`);
  } else {
    ensureImpactDir(rootReal);
    if (pathExists(dbPath)) {
      assertExistingPathInside(rootReal, dbPath, `${PRODUCT_NAME} database`);
    }
  }

  const db = new DatabaseSync(dbPath, { readOnly: options.readOnly ?? false, timeout: WRITE_WAIT_MS, allowExtension: true });
  db.exec('PRAGMA foreign_keys = ON;');
  if (!options.readOnly) {
    // An older build must not migrate or write a database a newer build created; .parallax holds user facts.
    const applied = tableExists(db, 'schema_versions') ? maxAppliedSchemaVersion(db) : 0;
    if (applied > CURRENT_SCHEMA_VERSION) {
      db.close();
      throw new Error(`${PRODUCT_NAME} database schema v${applied} is newer than this build supports (v${CURRENT_SCHEMA_VERSION}); refusing to write. Use the newer ${PACKAGE_NAME} build that created it.`);
    }
    // This file holds user memory, so commits are fsynced by default; the
    // indexer lowers synchronous for its rebuildable rows. cache_size (negative
    // = KiB) and mmap_size cut page I/O on large indexes. recursive_triggers
    // makes INSERT OR REPLACE fire the delete triggers that keep FTS rows in step.
    db.exec(
      `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = ${WRITE_WAIT_MS}; PRAGMA synchronous = ${options.skipProjectionRepair ? 'NORMAL' : 'FULL'}; PRAGMA fullfsync = ON; PRAGMA cache_size = -16000; PRAGMA mmap_size = 268435456; PRAGMA recursive_triggers = ON;`
    );
    // One transaction, so a crash mid-upgrade leaves the previous schema intact.
    let copy: string | undefined;
    let previous = 0;
    try {
      db.exec('BEGIN IMMEDIATE');
      // Read again under the write lock: another process may have upgraded the database meanwhile.
      previous = tableExists(db, 'schema_versions') ? maxAppliedSchemaVersion(db) : 0;
      if (previous > 0 && previous < CURRENT_SCHEMA_VERSION) copy = copyBeforeUpgrade(dbPath, previous);
      migrate(db, { skipProjectionRepair: options.skipProjectionRepair === true });
      db.exec('COMMIT');
    } catch (error: unknown) {
      db.close(); // rolls back
      if (copy) rmSync(copy, { force: true });
      if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) {
        throw new Error(`Another ${PRODUCT_NAME} process is writing to ${DATA_DIR}/impact.db and did not finish within ${WRITE_WAIT_MS / 1000} seconds. Nothing was changed. Run this again.`, { cause: error });
      }
      throw error;
    }
    if (copy) {
      console.error(`${PRODUCT_NAME} upgraded ${DATA_DIR}/impact.db from schema v${previous} to v${CURRENT_SCHEMA_VERSION}. The database as it was before is in ${DATA_DIR}/${path.basename(copy)}. Delete that file when you no longer need it.`);
    }
  } else {
    warnAboutNewerSchema(db);
    if (!tableExists(db, 'fact_reassertions')) {
      db.exec(`CREATE TEMP VIEW fact_reassertions AS ${LEGACY_REASSERTIONS_SQL}`);
      if (tableExists(db, 'transaction_parents')) linkStrandedTransactionsForReading(db);
    }
  }
  // Phase 4 P5 / ADR D-018: try to load sqlite-vec for ANN-accelerated
  // semantic recall. On failure (extension missing / arch mismatch),
  // recallSemantic silently falls back to the brute-force int8 path so
  // existing callers are unaffected.
  vectorExtensionState.set(db, loadVectorExtension(db));
  return db;
}

let warnedAboutNewerSchema = false;

// One command opens the database several times, and a server does so for every call.
function warnAboutNewerSchema(db: Db): void {
  if (warnedAboutNewerSchema || !tableExists(db, 'schema_versions')) return;
  const version = maxAppliedSchemaVersion(db);
  if (version <= CURRENT_SCHEMA_VERSION) return;
  warnedAboutNewerSchema = true;
  console.error(`warning: ${DATA_DIR}/impact.db has schema v${version} from a newer ${PACKAGE_NAME} build, and this build knows v${CURRENT_SCHEMA_VERSION}. Results can be incomplete. Use the newer build.`);
}

// The database holds remembered facts that exist nowhere else. The caller has the write lock,
// so the source cannot change here. VACUUM needs a connection without an open transaction.
function copyBeforeUpgrade(dbPath: string, version: number): string {
  const dir = path.dirname(dbPath);
  let copy = path.join(dir, `impact.v${version}.db`);
  for (let n = 2; pathExists(copy); n += 1) copy = path.join(dir, `impact.v${version}.${n}.db`);
  const partial = `${copy}.partial`;
  const removePartial = () => { for (const file of [partial, `${partial}-journal`]) rmSync(file, { force: true }); };
  let bytes = 0;
  try {
    const source = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try {
      bytes = Number(source.prepare('SELECT page_count * page_size AS n FROM pragma_page_count, pragma_page_size').get()?.n);
      const disk = statfsSync(dir);
      if (disk.bavail * disk.bsize < bytes) throw new Error('not enough free disk space');
      removePartial();
      writeFileSync(partial, '', { flag: 'wx', mode: statSync(dbPath).mode });
      source.prepare('VACUUM INTO ?').run(partial);
    } finally { source.close(); }
    renameSync(partial, copy);
    return copy;
  } catch (error: unknown) {
    try { removePartial(); } catch { /* the first error says what is wrong */ }
    throw new Error(
      `${PRODUCT_NAME} did not upgrade ${DATA_DIR}/impact.db from schema v${version} to v${CURRENT_SCHEMA_VERSION}, because it could not first keep a copy in ${DATA_DIR}/${path.basename(copy)}: ${error instanceof Error ? error.message : String(error)}. Nothing was changed. The copy needs up to ${Math.ceil(bytes / 1_000_000)} MB of free disk space.`,
      { cause: error }
    );
  }
}

/** File names of the copies that copyBeforeUpgrade leaves. */
export const databaseCopyPattern = /^impact\.v\d+(?:\.\d+)?\.db$/;

// Track per-handle whether sqlite-vec successfully loaded. WeakMap so
// the entry is GCed alongside the db handle.
const vectorExtensionState = new WeakMap<Db, boolean>();

export function isVectorExtensionLoaded(db: Db): boolean {
  return vectorExtensionState.get(db) === true;
}

const VEC_TABLE_PREFIX = 'vec_facts_';

/**
 * Map a model identifier (e.g. 'Xenova/multilingual-e5-base') to a
 * SQL-safe per-model vec0 table name. Lower-cased and non-alphanumeric
 * characters become underscores so the result is a valid identifier.
 */
export function vecTableName(model: string): string {
  return VEC_TABLE_PREFIX + model.toLowerCase().replace(/[^a-z0-9]/g, '_');
}

export function listVecTables(db: Db): string[] {
  return db
    .prepare(
      `SELECT name
         FROM sqlite_master
        WHERE name GLOB ? AND sql LIKE '%USING vec0%'
        ORDER BY name`
    )
    .all(`${VEC_TABLE_PREFIX}*`)
    .map((row) => (row as { name: string }).name);
}

/**
 * Lazily create a per-model vec0 virtual table. Called the first time
 * we write an embedding for a given model on a given db handle. Returns
 * false when the sqlite-vec extension is not available, when the model
 * name fails the safe-identifier guard, or when CREATE itself errors —
 * dual-write skips the vec INSERT and recallSemantic stays in
 * brute-force mode for that model. ADR D-018 (D2 lazy creation).
 */
export function ensureVecTable(db: Db, model: string, dim: number): boolean {
  if (!isVectorExtensionLoaded(db)) return false;
  if (!Number.isInteger(dim) || dim <= 0 || dim > 4096) return false;
  const tableName = vecTableName(model);
  if (tableName === VEC_TABLE_PREFIX) return false;
  try {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${tableName} USING vec0(
         fact_id TEXT PRIMARY KEY,
         embedding int8[${dim}]
       )`
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe whether a vec0 table exists for the given model on this db.
 * Used by recallSemantic to choose the ANN path vs the brute-force
 * fallback for a given query. Cheap (single sqlite_master lookup).
 */
export function hasVecTable(db: Db, model: string): boolean {
  if (!isVectorExtensionLoaded(db)) return false;
  const row = db
    .prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(vecTableName(model)) as { one: number } | undefined;
  return row !== undefined;
}

function pathExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function assertExistingPathInside(rootReal: string, targetPath: string, label: string): void {
  let resolved: string;
  try {
    resolved = realpathSync(targetPath);
  } catch {
    throw new Error(`${label} is not accessible inside repo root`);
  }
  assertPathInside(rootReal, resolved, label);
}

function assertPathInside(rootReal: string, resolvedPath: string, label: string): void {
  const relative = path.relative(rootReal, resolvedPath);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    return;
  }
  throw new Error(`${label} resolves outside repo root`);
}

// Before v18 a repeated assertion left a trace only when it superseded something.
const LEGACY_REASSERTIONS_SQL = `
  SELECT fp.fact_id, fp.tx_id
  FROM fact_provenance fp
  INNER JOIN facts f ON f.id = fp.fact_id
  WHERE fp.kind = 'supersedes' AND fp.tx_id IS NOT NULL AND fp.tx_id <> f.tx_id`;

// The v17 session import read the branch head before its transaction, so a write that
// committed in between ended up outside the head's history. Every write chains to its
// branch, so a stranded chain ends in a non-head transaction without a child on its own
// branch. The next transaction there is the import; making the stranded one its parent
// restores the chain for the branch and for every fork made since.
const STRANDED_PARENTS_SQL = `
  SELECT COALESCE((
    SELECT n.id FROM transactions n WHERE n.branch_id = t.branch_id AND n.rowid > t.rowid ORDER BY n.rowid LIMIT 1
  ), b.head_tx_id) AS tx_id, t.id AS parent_tx_id
  FROM transactions t INNER JOIN branches b ON b.id = t.branch_id
  WHERE t.id <> b.head_tx_id AND (t.id, t.branch_id) NOT IN (
    SELECT tp.parent_tx_id, child.branch_id
    FROM main.transaction_parents tp INNER JOIN transactions child ON child.id = tp.tx_id
  )`;

// A temp table shadows the real one on this connection only, so the file is not written.
function linkStrandedTransactionsForReading(db: Db): void {
  if (!db.prepare(`SELECT 1 FROM (${STRANDED_PARENTS_SQL}) LIMIT 1`).get()) return;
  db.exec(`
    CREATE TEMP TABLE transaction_parents (tx_id TEXT, parent_tx_id TEXT, PRIMARY KEY (tx_id, parent_tx_id));
    INSERT INTO temp.transaction_parents SELECT tx_id, parent_tx_id FROM main.transaction_parents;
    INSERT OR IGNORE INTO temp.transaction_parents ${STRANDED_PARENTS_SQL};
  `);
}

type MigrateOptions = {
  skipProjectionRepair: boolean;
};

function migrate(db: Db, options: MigrateOptions): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_versions (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (1, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (2, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (3, datetime('now'));

    CREATE TABLE IF NOT EXISTS repos (
      id INTEGER PRIMARY KEY,
      root TEXT NOT NULL UNIQUE,
      config_hash TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS index_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      extractor_version TEXT NOT NULL,
      git_commit_sha TEXT,
      git_branch_name TEXT,
      git_is_dirty INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(repo_id) REFERENCES repos(id)
    );

    CREATE TABLE IF NOT EXISTS adapter_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      index_run_id INTEGER NOT NULL,
      adapter_id TEXT NOT NULL,
      adapter_version TEXT NOT NULL,
      language_ids TEXT NOT NULL DEFAULT '[]',
      confidence TEXT NOT NULL DEFAULT 'unknown',
      known_gaps_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      error_summary TEXT,
      UNIQUE(index_run_id, adapter_id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      path TEXT,
      symbol TEXT,
      language_id TEXT,
      display_name TEXT NOT NULL,
      created_index_run_id INTEGER NOT NULL,
      updated_index_run_id INTEGER NOT NULL,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(created_index_run_id) REFERENCES index_runs(id),
      FOREIGN KEY(updated_index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS entity_versions (
      entity_id TEXT NOT NULL,
      index_run_id INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      location_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL,
      PRIMARY KEY(entity_id, index_run_id),
      FOREIGN KEY(entity_id) REFERENCES entities(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS relations (
      id TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL,
      source_entity_id TEXT NOT NULL,
      target_entity_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      confidence TEXT NOT NULL,
      adapter_run_id INTEGER,
      index_run_id INTEGER NOT NULL,
      provenance TEXT NOT NULL,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(source_entity_id) REFERENCES entities(id),
      FOREIGN KEY(target_entity_id) REFERENCES entities(id),
      FOREIGN KEY(adapter_run_id) REFERENCES adapter_runs(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS relation_evidence (
      id TEXT PRIMARY KEY,
      relation_id TEXT NOT NULL,
      repo_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      snippet TEXT NOT NULL,
      confidence TEXT NOT NULL,
      index_run_id INTEGER NOT NULL,
      FOREIGN KEY(relation_id) REFERENCES relations(id),
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspace_repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      repo_id INTEGER,
      local_path TEXT NOT NULL,
      remote_url TEXT,
      service_name TEXT,
      trust_policy_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(workspace_id, local_path),
      FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
      FOREIGN KEY(repo_id) REFERENCES repos(id)
    );

    CREATE TABLE IF NOT EXISTS contracts (
      id TEXT PRIMARY KEY,
      workspace_id INTEGER,
      repo_id INTEGER,
      kind TEXT NOT NULL,
      service_name TEXT,
      path TEXT,
      display_name TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
      FOREIGN KEY(repo_id) REFERENCES repos(id)
    );

    CREATE TABLE IF NOT EXISTS contract_versions (
      id TEXT PRIMARY KEY,
      contract_id TEXT NOT NULL,
      index_run_id INTEGER,
      content_hash TEXT NOT NULL,
      schema_version TEXT,
      compatibility_json TEXT NOT NULL DEFAULT '{}',
      breaking_change_summary TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(contract_id) REFERENCES contracts(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS cross_repo_links (
      id TEXT PRIMARY KEY,
      workspace_id INTEGER,
      source_repo_id INTEGER,
      target_repo_id INTEGER,
      source_entity_id TEXT,
      target_entity_id TEXT,
      kind TEXT NOT NULL,
      confidence TEXT NOT NULL,
      provenance TEXT NOT NULL,
      index_run_id INTEGER,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
      FOREIGN KEY(source_repo_id) REFERENCES repos(id),
      FOREIGN KEY(target_repo_id) REFERENCES repos(id),
      FOREIGN KEY(source_entity_id) REFERENCES entities(id),
      FOREIGN KEY(target_entity_id) REFERENCES entities(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS work_artifacts (
      id TEXT PRIMARY KEY,
      workspace_id INTEGER,
      repo_id INTEGER,
      kind TEXT NOT NULL,
      path TEXT,
      external_uri TEXT,
      title TEXT NOT NULL,
      owner TEXT,
      content_hash TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      updated_index_run_id INTEGER,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(updated_index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS artifact_links (
      id TEXT PRIMARY KEY,
      workspace_id INTEGER,
      source_entity_id TEXT,
      target_entity_id TEXT,
      kind TEXT NOT NULL,
      confidence TEXT NOT NULL,
      provenance TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '{}',
      index_run_id INTEGER,
      FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
      FOREIGN KEY(source_entity_id) REFERENCES entities(id),
      FOREIGN KEY(target_entity_id) REFERENCES entities(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS index_coverage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      index_run_id INTEGER NOT NULL,
      adapter_id TEXT NOT NULL,
      path TEXT NOT NULL,
      language_id TEXT,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      UNIQUE(index_run_id, adapter_id, path),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      language TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      index_run_id INTEGER NOT NULL,
      UNIQUE(repo_id, path),
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS symbols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      exported INTEGER NOT NULL,
      semantic_id TEXT NOT NULL,
      index_run_id INTEGER NOT NULL,
      UNIQUE(file_id, semantic_id),
      FOREIGN KEY(file_id) REFERENCES files(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL,
      source_file_id INTEGER NOT NULL,
      target_file_id INTEGER,
      kind TEXT NOT NULL,
      target_path TEXT NOT NULL,
      confidence TEXT NOT NULL,
      provenance TEXT NOT NULL,
      index_run_id INTEGER NOT NULL,
      UNIQUE(repo_id, source_file_id, kind, target_path),
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(source_file_id) REFERENCES files(id),
      FOREIGN KEY(target_file_id) REFERENCES files(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      snippet TEXT NOT NULL,
      confidence TEXT NOT NULL,
      index_run_id INTEGER NOT NULL,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      repo_id INTEGER NOT NULL,
      index_run_id INTEGER NOT NULL,
      json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_entities_repo_kind ON entities(repo_id, kind);
    CREATE INDEX IF NOT EXISTS idx_entities_repo_path ON entities(repo_id, path);
    CREATE INDEX IF NOT EXISTS idx_relations_target ON relations(repo_id, target_entity_id, index_run_id);
    CREATE INDEX IF NOT EXISTS idx_relations_source ON relations(repo_id, source_entity_id, index_run_id);
    CREATE INDEX IF NOT EXISTS idx_index_coverage_run ON index_coverage(index_run_id, status);
    CREATE INDEX IF NOT EXISTS idx_workspace_repos_workspace ON workspace_repos(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_contracts_workspace ON contracts(workspace_id, kind);
    CREATE INDEX IF NOT EXISTS idx_cross_repo_links_workspace ON cross_repo_links(workspace_id, kind);
    CREATE INDEX IF NOT EXISTS idx_work_artifacts_workspace ON work_artifacts(workspace_id, kind);
  `);

  db.exec(`
    -- Agent memory layer (schema v4). See docs/agent-db-exploration.ko.md.
    CREATE TABLE IF NOT EXISTS attribute_defs (
      name TEXT PRIMARY KEY NOT NULL,
      value_type TEXT NOT NULL,
      is_code_relation INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS branches (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL UNIQUE,
      head_tx_id TEXT,
      parent_branch_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(parent_branch_id) REFERENCES branches(id)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY NOT NULL,
      parent_tx_id TEXT,
      branch_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      agent TEXT NOT NULL,
      index_run_id INTEGER,
      FOREIGN KEY(parent_tx_id) REFERENCES transactions(id),
      FOREIGN KEY(branch_id) REFERENCES branches(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY NOT NULL,
      entity_id TEXT NOT NULL,
      attribute TEXT NOT NULL,
      value_blob TEXT NOT NULL,
      op TEXT NOT NULL DEFAULT 'assert',
      tx_id TEXT NOT NULL,
      redacted INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(attribute) REFERENCES attribute_defs(name),
      FOREIGN KEY(tx_id) REFERENCES transactions(id)
    );

    CREATE TABLE IF NOT EXISTS embeddings (
      fact_id TEXT PRIMARY KEY NOT NULL,
      dim64_binary BLOB,
      dim768_int8 BLOB,
      FOREIGN KEY(fact_id) REFERENCES facts(id)
    );

    CREATE TABLE IF NOT EXISTS fact_provenance (
      id TEXT PRIMARY KEY NOT NULL,
      fact_id TEXT NOT NULL,
      source_fact_id TEXT NOT NULL,
      tx_id TEXT,
      kind TEXT NOT NULL DEFAULT 'evidence',
      UNIQUE(fact_id, source_fact_id, kind, tx_id),
      FOREIGN KEY(fact_id) REFERENCES facts(id),
      FOREIGN KEY(source_fact_id) REFERENCES facts(id),
      FOREIGN KEY(tx_id) REFERENCES transactions(id)
    );

    -- Multi-parent transaction graph (schema v5). transactions.parent_tx_id is
    -- kept as the primary parent for backward compatibility; merge transactions
    -- record additional parents here so recall walks the full DAG.
    CREATE TABLE IF NOT EXISTS transaction_parents (
      tx_id TEXT NOT NULL,
      parent_tx_id TEXT NOT NULL,
      PRIMARY KEY (tx_id, parent_tx_id),
      FOREIGN KEY(tx_id) REFERENCES transactions(id),
      FOREIGN KEY(parent_tx_id) REFERENCES transactions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_facts_entity_attr ON facts(entity_id, attribute);
    CREATE INDEX IF NOT EXISTS idx_facts_tx ON facts(tx_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_branch ON transactions(branch_id, ts);
    CREATE INDEX IF NOT EXISTS idx_fact_provenance_fact ON fact_provenance(fact_id);
    CREATE INDEX IF NOT EXISTS idx_transaction_parents_tx ON transaction_parents(tx_id);

    -- Backfill v5: every existing transactions row with non-null parent gets
    -- a transaction_parents row. Idempotent on re-run.
    INSERT OR IGNORE INTO transaction_parents (tx_id, parent_tx_id)
    SELECT id, parent_tx_id FROM transactions WHERE parent_tx_id IS NOT NULL;

    -- Schema v6: model-agnostic fact embeddings. The earlier embeddings
    -- table hardcoded dim64_binary/dim768_int8 to a single retrieval
    -- strategy and a single model. fact_embeddings stores int8 vectors
    -- of arbitrary dim and tags them with a model identifier so the
    -- same fact can carry vectors from multiple models during a swap.
    CREATE TABLE IF NOT EXISTS fact_embeddings (
      fact_id TEXT NOT NULL,
      model TEXT NOT NULL,
      vector BLOB NOT NULL,
      dim INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (fact_id, model),
      FOREIGN KEY(fact_id) REFERENCES facts(id)
    );

    CREATE INDEX IF NOT EXISTS idx_fact_embeddings_model ON fact_embeddings(model);

    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (4, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (5, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (6, datetime('now'));

    INSERT OR IGNORE INTO attribute_defs (name, value_type, is_code_relation, description) VALUES
      ('imports', 'entity_ref', 1, 'File or module import edge'),
      ('calls', 'entity_ref', 1, 'Function or method call edge'),
      ('exports', 'entity_ref', 1, 'File, module, or symbol export edge'),
      ('implements', 'entity_ref', 1, 'Type implementation edge'),
      ('extends', 'entity_ref', 1, 'Inheritance or extension edge'),
      ('reads', 'entity_ref', 1, 'Read access edge'),
      ('writes', 'entity_ref', 1, 'Write access edge'),
      ('raises', 'entity_ref', 1, 'Raised error or event edge'),
      ('handles', 'entity_ref', 1, 'Handled error or event edge'),
      ('owns', 'entity_ref', 1, 'Ownership edge'),
      ('tests', 'entity_ref', 1, 'Test or verification edge'),
      ('documents', 'entity_ref', 1, 'Documentation edge'),
      ('configures', 'entity_ref', 1, 'Configuration edge'),
      ('breaks_compat', 'entity_ref', 1, 'Breaking compatibility edge'),
      ('references', 'entity_ref', 1, 'Reference edge'),
      ('declares', 'entity_ref', 1, 'Declaration edge'),
      ('governs', 'entity_ref', 1, 'Governance edge'),
      ('affects', 'entity_ref', 1, 'Inferred side-effect dependency'),
      ('depends_on', 'entity_ref', 1, 'Declared package or module dependency');

    INSERT OR IGNORE INTO branches (id, name, head_tx_id, parent_branch_id, created_at)
    VALUES ('br_main', 'main', NULL, NULL, datetime('now'));
  `);

  // Schema v7: reflection consolidation + speculative branch GC.
  // ALTER TABLE ADD COLUMN has no native IF NOT EXISTS in SQLite, so each
  // column probe runs against pragma_table_info before issuing the ALTER.
  // CREATE TABLE / INSERT continue to use IF NOT EXISTS / OR IGNORE.
  tryAddColumn(db, 'branches', 'state', "TEXT NOT NULL DEFAULT 'active'");
  tryAddColumn(db, 'transactions', 'archived', 'INTEGER NOT NULL DEFAULT 0');
  tryAddColumn(db, 'fact_provenance', 'kind', "TEXT NOT NULL DEFAULT 'evidence'");
  tryAddColumn(db, 'fact_provenance', 'tx_id', 'TEXT');
  tryAddColumn(db, 'relation_evidence', 'start_line', 'INTEGER');
  tryAddColumn(db, 'relation_evidence', 'end_line', 'INTEGER');
  tryAddColumn(db, 'relation_evidence', 'start_col', 'INTEGER');
  tryAddColumn(db, 'relation_evidence', 'end_col', 'INTEGER');
  tryAddColumn(db, 'index_runs', 'git_commit_sha', 'TEXT');
  tryAddColumn(db, 'index_runs', 'git_branch_name', 'TEXT');
  tryAddColumn(db, 'index_runs', 'git_is_dirty', 'INTEGER NOT NULL DEFAULT 0');
  ensureFactProvenanceKindUniqueness(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS reflections (
      id TEXT PRIMARY KEY NOT NULL,
      branch_id TEXT NOT NULL,
      model TEXT NOT NULL,
      summary_fact_id TEXT NOT NULL,
      source_fact_count INTEGER NOT NULL,
      criteria_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(branch_id) REFERENCES branches(id),
      FOREIGN KEY(summary_fact_id) REFERENCES facts(id)
    );

    CREATE INDEX IF NOT EXISTS idx_reflections_branch ON reflections(branch_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_archived ON transactions(archived);
    CREATE INDEX IF NOT EXISTS idx_fact_provenance_fact ON fact_provenance(fact_id);
    CREATE INDEX IF NOT EXISTS idx_fact_provenance_source_kind ON fact_provenance(source_fact_id, kind);
    CREATE INDEX IF NOT EXISTS idx_fact_provenance_tx_kind ON fact_provenance(tx_id, kind);

    UPDATE fact_provenance
    SET tx_id = (
      SELECT facts.tx_id
      FROM facts
      WHERE facts.id = fact_provenance.fact_id
    )
    WHERE tx_id IS NULL;

    INSERT OR IGNORE INTO attribute_defs (name, value_type, is_code_relation, description)
    VALUES ('reflection', 'text', 0, 'LLM-generated semantic summary of an entity history');

    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (7, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (8, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (9, datetime('now'));
  `);

  // Schema v10: local context access telemetry. These rows are append-only
  // observability for MCP context tools/resources and do not change reports,
  // index runs, facts, or relation graph semantics.
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_tool_runs (
      id TEXT PRIMARY KEY NOT NULL,
      repo_id INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      index_run_id INTEGER,
      budget TEXT,
      query TEXT,
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      returned_bytes INTEGER NOT NULL,
      resource_count INTEGER NOT NULL,
      omitted_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE TABLE IF NOT EXISTS context_resource_accesses (
      id TEXT PRIMARY KEY NOT NULL,
      repo_id INTEGER NOT NULL,
      uri TEXT NOT NULL,
      resource_kind TEXT NOT NULL,
      resource_id TEXT,
      index_run_id INTEGER,
      returned_bytes INTEGER NOT NULL,
      accessed_at TEXT NOT NULL,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_context_tool_runs_repo_time
      ON context_tool_runs(repo_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_context_resource_accesses_repo_time
      ON context_resource_accesses(repo_id, accessed_at);
    CREATE INDEX IF NOT EXISTS idx_context_resource_accesses_uri
      ON context_resource_accesses(repo_id, uri);

    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (10, datetime('now'));
  `);

  // Schema v15: persisted MCP context packs. Context tools can return a
  // content-addressed resource reference on repeated calls instead of
  // retransmitting the same large compact context payload.
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_packs (
      id TEXT PRIMARY KEY NOT NULL,
      repo_id INTEGER NOT NULL,
      index_run_id INTEGER NOT NULL,
      budget TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      changed_files_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      pack_json TEXT NOT NULL,
      returned_bytes INTEGER NOT NULL,
      resource_count INTEGER NOT NULL,
      omitted_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      last_accessed_at TEXT NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY(repo_id) REFERENCES repos(id),
      FOREIGN KEY(index_run_id) REFERENCES index_runs(id)
    );

    CREATE INDEX IF NOT EXISTS idx_context_packs_repo_time
      ON context_packs(repo_id, last_accessed_at);
    CREATE INDEX IF NOT EXISTS idx_context_packs_repo_request
      ON context_packs(repo_id, request_hash);
    CREATE INDEX IF NOT EXISTS idx_context_packs_repo_index
      ON context_packs(repo_id, index_run_id);

    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (15, datetime('now'));
  `);

  // Schema v16: per-adapter confidence metadata. This lets reports and agent
  // context distinguish parser-backed evidence from broad heuristic coverage.
  tryAddColumn(db, 'adapter_runs', 'confidence', "TEXT NOT NULL DEFAULT 'unknown'");
  tryAddColumn(db, 'adapter_runs', 'known_gaps_json', "TEXT NOT NULL DEFAULT '[]'");
  db.exec(`
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (16, datetime('now'));
  `);

  // Legacy cohorts stay unverified until a full extraction records actual inputs.
  tryAddColumn(db, 'index_runs', 'input_snapshot_hash', 'TEXT');
  db.exec(`
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (17, datetime('now'));
  `);

  const upgradesToV18 = !db.prepare('SELECT 1 FROM schema_versions WHERE version = 18').get();
  if (upgradesToV18) {
    // facts.tx_id keeps the first assertion of a content-addressed fact; later
    // assertions of the same fact are recorded here. Earlier builds archived
    // merged transactions on branch GC, so reachable ones are restored.
    db.exec(`
      CREATE TABLE IF NOT EXISTS fact_reassertions (
        fact_id TEXT NOT NULL,
        tx_id TEXT NOT NULL,
        PRIMARY KEY (fact_id, tx_id),
        FOREIGN KEY(fact_id) REFERENCES facts(id),
        FOREIGN KEY(tx_id) REFERENCES transactions(id)
      );
      INSERT OR IGNORE INTO fact_reassertions (fact_id, tx_id) ${LEGACY_REASSERTIONS_SQL};
      INSERT OR IGNORE INTO transaction_parents (tx_id, parent_tx_id) ${STRANDED_PARENTS_SQL};

      WITH RECURSIVE reachable(id) AS (
        SELECT head_tx_id FROM branches WHERE state <> 'abandoned' AND head_tx_id IS NOT NULL
        UNION
        SELECT tp.parent_tx_id FROM transaction_parents tp, reachable r WHERE tp.tx_id = r.id
      )
      UPDATE transactions SET archived = 0
      WHERE archived = 1 AND id IN (SELECT id FROM reachable);

      DROP TRIGGER IF EXISTS trg_entities_fts_ai;
      DROP TRIGGER IF EXISTS trg_entities_fts_ad;
      DROP TRIGGER IF EXISTS trg_entities_fts_au;
      DROP TRIGGER IF EXISTS trg_relation_evidence_fts_ai;
      DROP TRIGGER IF EXISTS trg_relation_evidence_fts_ad;
      DROP TRIGGER IF EXISTS trg_relation_evidence_fts_au;
      DROP TRIGGER IF EXISTS trg_facts_fts_ai;
      DROP TRIGGER IF EXISTS trg_facts_fts_ad;
      DROP TRIGGER IF EXISTS trg_facts_fts_au;

      INSERT OR IGNORE INTO schema_versions (version, applied_at)
      VALUES (18, datetime('now'));
    `);
  }

  // Schema v19: every relation that an index run replaces checks this foreign key,
  // which scanned the whole evidence table.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_relation_evidence_relation ON relation_evidence(relation_id);

    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (19, datetime('now'));
  `);

  // Schema v11/v14: persistent FTS projections for context search. These
  // projections make entities, relation evidence, and selected memory facts
  // searchable from read-only MCP calls without rebuilding temp FTS tables per
  // query. Each projection row shares its source row's rowid (v18): FTS5 cannot
  // look up an UNINDEXED column without scanning the whole table.
  const searchFtsSchemaVersion = maxAppliedSchemaVersion(db);
  const searchFtsNeedsInitialBackfill =
    searchFtsSchemaVersion < 11
    || !tableExists(db, 'search_relation_evidence_fts')
    || !tableExists(db, 'search_facts_fts')
    || searchFtsSchemaVersion < 14
    || !tableExists(db, 'search_entities_fts');

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS search_entities_fts
    USING fts5(
      entity_id UNINDEXED,
      repo_id UNINDEXED,
      updated_index_run_id UNINDEXED,
      id_text,
      display_name,
      path,
      symbol
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS search_relation_evidence_fts
    USING fts5(
      evidence_id UNINDEXED,
      relation_id UNINDEXED,
      repo_id UNINDEXED,
      index_run_id UNINDEXED,
      file_path,
      kind,
      snippet
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS search_facts_fts
    USING fts5(
      fact_id UNINDEXED,
      entity_id UNINDEXED,
      tx_id UNINDEXED,
      attribute,
      value_blob
    );

    CREATE TRIGGER IF NOT EXISTS trg_entities_fts_ai
    AFTER INSERT ON entities
    BEGIN
      DELETE FROM search_entities_fts WHERE rowid = new.rowid;
      INSERT INTO search_entities_fts (
        rowid, entity_id, repo_id, updated_index_run_id, id_text, display_name, path, symbol
      )
      VALUES (
        new.rowid, new.id, new.repo_id, new.updated_index_run_id, new.id, new.display_name,
        COALESCE(new.path, ''), COALESCE(new.symbol, '')
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_entities_fts_ad
    AFTER DELETE ON entities
    BEGIN
      DELETE FROM search_entities_fts WHERE rowid = old.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_entities_fts_au
    AFTER UPDATE ON entities
    BEGIN
      DELETE FROM search_entities_fts WHERE rowid = old.rowid;
      INSERT INTO search_entities_fts (
        rowid, entity_id, repo_id, updated_index_run_id, id_text, display_name, path, symbol
      )
      VALUES (
        new.rowid, new.id, new.repo_id, new.updated_index_run_id, new.id, new.display_name,
        COALESCE(new.path, ''), COALESCE(new.symbol, '')
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_relation_evidence_fts_ai
    AFTER INSERT ON relation_evidence
    BEGIN
      DELETE FROM search_relation_evidence_fts WHERE rowid = new.rowid;
      INSERT INTO search_relation_evidence_fts (
        rowid, evidence_id, relation_id, repo_id, index_run_id, file_path, kind, snippet
      )
      VALUES (
        new.rowid, new.id, new.relation_id, new.repo_id, new.index_run_id, new.file_path, new.kind, new.snippet
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_relation_evidence_fts_ad
    AFTER DELETE ON relation_evidence
    BEGIN
      DELETE FROM search_relation_evidence_fts WHERE rowid = old.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_relation_evidence_fts_au
    AFTER UPDATE ON relation_evidence
    BEGIN
      DELETE FROM search_relation_evidence_fts WHERE rowid = old.rowid;
      INSERT INTO search_relation_evidence_fts (
        rowid, evidence_id, relation_id, repo_id, index_run_id, file_path, kind, snippet
      )
      VALUES (
        new.rowid, new.id, new.relation_id, new.repo_id, new.index_run_id, new.file_path, new.kind, new.snippet
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_facts_fts_ai
    AFTER INSERT ON facts
    BEGIN
      DELETE FROM search_facts_fts WHERE rowid = new.rowid;
      INSERT INTO search_facts_fts (rowid, fact_id, entity_id, tx_id, attribute, value_blob)
      SELECT new.rowid, new.id, new.entity_id, new.tx_id, new.attribute, new.value_blob
      WHERE new.op = 'assert' AND new.redacted = 0;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_facts_fts_ad
    AFTER DELETE ON facts
    BEGIN
      DELETE FROM search_facts_fts WHERE rowid = old.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_facts_fts_au
    AFTER UPDATE ON facts
    BEGIN
      DELETE FROM search_facts_fts WHERE rowid = old.rowid;
      INSERT INTO search_facts_fts (rowid, fact_id, entity_id, tx_id, attribute, value_blob)
      SELECT new.rowid, new.id, new.entity_id, new.tx_id, new.attribute, new.value_blob
      WHERE new.op = 'assert' AND new.redacted = 0;
    END;

    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (11, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (12, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (13, datetime('now'));
    INSERT OR IGNORE INTO schema_versions (version, applied_at)
    VALUES (14, datetime('now'));
  `);

  const searchFtsNeedsBackfill =
    upgradesToV18
    || searchFtsNeedsInitialBackfill
    || (!options.skipProjectionRepair && searchFtsProjectionNeedsBackfill(db));

  if (searchFtsNeedsBackfill) {
    db.exec(`
      DELETE FROM search_entities_fts;
      INSERT INTO search_entities_fts (
        rowid, entity_id, repo_id, updated_index_run_id, id_text, display_name, path, symbol
      )
      SELECT rowid, id, repo_id, updated_index_run_id, id, display_name, COALESCE(path, ''), COALESCE(symbol, '')
      FROM entities;

      DELETE FROM search_relation_evidence_fts;
      INSERT INTO search_relation_evidence_fts (
        rowid, evidence_id, relation_id, repo_id, index_run_id, file_path, kind, snippet
      )
      SELECT rowid, id, relation_id, repo_id, index_run_id, file_path, kind, snippet
      FROM relation_evidence;

      DELETE FROM search_facts_fts;
      INSERT INTO search_facts_fts (rowid, fact_id, entity_id, tx_id, attribute, value_blob)
      SELECT rowid, id, entity_id, tx_id, attribute, value_blob
      FROM facts
      WHERE op = 'assert' AND redacted = 0;
    `);
  }
}

// Identifier allowlists guard the only place in this codebase that
// interpolates user-style strings into a DDL statement. SQLite has no
// IF NOT EXISTS form for ADD COLUMN and does not bind identifiers in
// ALTER TABLE, so we accept the interpolation but constrain it. Every
// caller must pass a literal that appears in these sets.
const ALLOWED_TABLES = new Set(['branches', 'transactions', 'fact_provenance', 'relation_evidence', 'index_runs', 'adapter_runs']);
const ALLOWED_COLUMNS = new Set([
  'state',
  'archived',
  'kind',
  'tx_id',
  'start_line',
  'end_line',
  'start_col',
  'end_col',
  'git_commit_sha',
  'git_branch_name',
  'git_is_dirty',
  'input_snapshot_hash',
  'confidence',
  'known_gaps_json'
]);
const ALLOWED_DEFINITIONS = /^(?:TEXT|INTEGER|REAL|BLOB|NUMERIC)\b[\sA-Za-z0-9_'\-[\]]*$/;

function tryAddColumn(db: Db, table: string, column: string, definition: string): void {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`tryAddColumn: table not in allowlist: ${table}`);
  }
  if (!ALLOWED_COLUMNS.has(column)) {
    throw new Error(`tryAddColumn: column not in allowlist: ${column}`);
  }
  if (!ALLOWED_DEFINITIONS.test(definition)) {
    throw new Error(`tryAddColumn: definition shape rejected: ${definition}`);
  }
  const exists = db
    .prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?')
    .get(table, column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureFactProvenanceKindUniqueness(db: Db): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fact_provenance'")
    .get() as { sql: string } | undefined;
  const normalizedSql = row?.sql.toLowerCase().replace(/\s+/g, ' ') ?? '';
  if (!normalizedSql.includes('unique(fact_id, source_fact_id, kind, tx_id)')) {
    db.exec(`
    ALTER TABLE fact_provenance RENAME TO fact_provenance_before_kind_unique;

    CREATE TABLE fact_provenance (
      id TEXT PRIMARY KEY NOT NULL,
      fact_id TEXT NOT NULL,
      source_fact_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'evidence',
      tx_id TEXT,
      UNIQUE(fact_id, source_fact_id, kind, tx_id),
      FOREIGN KEY(fact_id) REFERENCES facts(id),
      FOREIGN KEY(source_fact_id) REFERENCES facts(id),
      FOREIGN KEY(tx_id) REFERENCES transactions(id)
    );
    `);
  }

  // Also picks up rows stranded here when an older build was interrupted mid-upgrade.
  if (!tableExists(db, 'fact_provenance_before_kind_unique')) return;
  db.exec(`
    INSERT OR IGNORE INTO fact_provenance (id, fact_id, source_fact_id, kind, tx_id)
    SELECT id, fact_id, source_fact_id, COALESCE(kind, 'evidence'), tx_id
    FROM fact_provenance_before_kind_unique;

    DROP TABLE fact_provenance_before_kind_unique;
  `);
}

function tableExists(db: Db, name: string): boolean {
  return db
    .prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) !== undefined;
}

function searchFtsProjectionNeedsBackfill(db: Db): boolean {
  const row = db.prepare(`
    SELECT
      (SELECT count(*) FROM entities) <> (SELECT count(*) FROM search_entities_fts)
      OR (SELECT count(*) FROM relation_evidence) <> (SELECT count(*) FROM search_relation_evidence_fts)
      OR (SELECT count(*) FROM facts WHERE op = 'assert' AND redacted = 0) <> (SELECT count(*) FROM search_facts_fts)
      OR EXISTS (
        SELECT 1
        FROM entities
        LEFT JOIN search_entities_fts fts ON fts.rowid = entities.rowid
        WHERE fts.entity_id IS NOT entities.id
           OR CAST(fts.repo_id AS INTEGER) <> entities.repo_id
           OR CAST(fts.updated_index_run_id AS INTEGER) <> entities.updated_index_run_id
           OR fts.id_text <> entities.id
           OR fts.display_name <> entities.display_name
           OR fts.path <> COALESCE(entities.path, '')
           OR fts.symbol <> COALESCE(entities.symbol, '')
      )
      OR EXISTS (
        SELECT 1
        FROM relation_evidence
        LEFT JOIN search_relation_evidence_fts fts ON fts.rowid = relation_evidence.rowid
        WHERE fts.evidence_id IS NOT relation_evidence.id
      )
      OR EXISTS (
        SELECT 1
        FROM facts
        LEFT JOIN search_facts_fts fts ON fts.rowid = facts.rowid
        WHERE facts.op = 'assert' AND facts.redacted = 0
          AND fts.fact_id IS NOT facts.id
      ) AS stale
  `).get() as { stale: number };
  return row.stale === 1;
}

function maxAppliedSchemaVersion(db: Db): number {
  const row = db.prepare('SELECT max(version) AS version FROM schema_versions').get() as { version: number | null };
  return row.version ?? 0;
}

export function assertCurrentSchema(db: Db, feature: string): void {
  const version = maxAppliedSchemaVersion(db);
  const hasProvenanceTx = columnExists(db, 'fact_provenance', 'tx_id');
  const hasCurrentSearchProjections =
    tableExists(db, 'search_entities_fts')
    && tableExists(db, 'search_relation_evidence_fts')
    && tableExists(db, 'search_facts_fts');
  const hasContextPackStore = tableExists(db, 'context_packs');
  const hasAdapterRunMetadata =
    columnExists(db, 'adapter_runs', 'confidence')
    && columnExists(db, 'adapter_runs', 'known_gaps_json');
  if (
    version < READ_API_SCHEMA_VERSION
    || !hasProvenanceTx
    || !hasCurrentSearchProjections
    || !hasContextPackStore
    || !hasAdapterRunMetadata
  ) {
    throw new Error(
      `${feature} requires ${PRODUCT_NAME} schema v${READ_API_SCHEMA_VERSION} with current search projections, context pack store, and adapter metadata; current database is v${version}. Run ${PACKAGE_NAME} init with the current build to apply additive migrations.`
    );
  }
}

function columnExists(db: Db, table: string, column: string): boolean {
  return db
    .prepare('SELECT 1 AS one FROM pragma_table_info(?) WHERE name = ?')
    .get(table, column) !== undefined;
}

export function ensureRepo(db: Db, repoRoot: string): number {
  db.prepare('INSERT OR IGNORE INTO repos (root, config_hash) VALUES (?, ?)').run(repoRoot, 'v1');
  return getRepoId(db, repoRoot);
}

export function getRepoId(db: Db, repoRoot: string): number {
  const row = db.prepare('SELECT id FROM repos WHERE root = ?').get(repoRoot) as { id: number } | undefined;
  if (!row) {
    throw new Error(`repo is not indexed; run ${PACKAGE_NAME} init and ${PACKAGE_NAME} index first`);
  }
  return row.id;
}

/**
 * The newest finished index, if this folder made it. Entity ids do not name their folder, so an index that another
 * folder made later (a moved or shared data directory) has taken the entities over.
 */
export function currentIndexRunId(db: Db, repoId: number): number | null {
  const row = db
    .prepare("SELECT id, repo_id FROM index_runs WHERE status = 'completed' ORDER BY id DESC LIMIT 1")
    .get() as { id: number; repo_id: number } | undefined;
  return row?.repo_id === repoId ? row.id : null;
}

export function latestCompletedIndexRun(db: Db, repoId: number): number {
  const id = currentIndexRunId(db, repoId);
  if (id !== null) return id;
  const usedElsewhere = db.prepare("SELECT 1 FROM index_runs WHERE repo_id = ? AND status = 'completed' LIMIT 1").get(repoId);
  throw new Error(usedElsewhere
    ? `the index was last built from another folder; run ${PACKAGE_NAME} index again`
    : `no completed index found; run ${PACKAGE_NAME} index first`);
}

export function loadVectorExtension(db: Db): boolean {
  try {
    sqliteVec.load(db as unknown as Parameters<typeof sqliteVec.load>[0]);
    return true;
  } catch {
    return false;
  }
}
export { contentHash } from "../../domain/identity.js";
