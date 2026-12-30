import { readdirSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../../domain/branding.js";
import { contentHash } from "../../domain/identity.js";
import { assertDistinctMergeBranches, assertWritableBranch } from "../../domain/local-memory/branches.js";
import type { EmbeddingResult } from "../../domain/local-memory/embedding.js";
import { ANN_OVER_FETCH_FACTOR, ANN_OVER_FETCH_MIN, MAX_RECALL_K, MAX_TRACE_DEPTH, prepareRemember, rankSemanticFacts, rowToRecalledFact, traceFactSources } from "../../domain/local-memory/facts.js";
import type { BranchInput, BranchResult, BranchRow, FactRow, FactWithEmbeddingRow, ForgetInput, ForgetResult, MergeBranchInput, MergeBranchResult, RecallInput, RecallResult, ReembedCandidate, ReindexVecOptions, ReindexVecResult, RememberInput, RememberResult, TraceInput, TraceResult, TraceSourceRow } from "../../domain/local-memory/model.js";
import type { Lifecycle } from "../../domain/model.js";
import { normalizeRepoRoot } from "../filesystem/security.js";
import { computeEmbeddingSync } from "../models/embeddings.js";
import { latestAssertionSql, notSupersededSql, scopeTxsCte, unarchiveReachable } from "./fact-visibility.js";
import { assertCurrentSchema, databaseCopyPattern, ensureVecTable, getRepoId, hasVecTable, isVectorExtensionLoaded, listVecTables, openDatabase, vecTableName } from "./store.js";
import type { Db } from "./store.js";

export function loadWritableBranch(db: Db, name: string): BranchRow {
  const branch = loadBranch(db, name);
  assertWritableBranch(name, branch.state);
  return branch;
}

function loadBranch(db: Db, name: string): BranchRow & { state: string } {
  const row = db
    .prepare('SELECT id, name, head_tx_id, state FROM branches WHERE name = ?')
    .get(name) as (BranchRow & { state: string }) | undefined;
  if (!row) {
    throw new Error(`branch not found: ${name}`);
  }
  return row;
}

function ensureAttributeDef(db: Db, attribute: string): void {
  const existing = db.prepare('SELECT name FROM attribute_defs WHERE name = ?').get(attribute);
  if (existing) {
    return;
  }
  db.prepare(
    "INSERT INTO attribute_defs (name, value_type, is_code_relation, description) VALUES (?, 'json', 0, '')"
  ).run(attribute);
}

function assertFactsExist(db: Db, ids: string[]): void {
  const exists = db.prepare('SELECT id FROM facts WHERE id = ?');
  for (const id of ids) {
    if (!exists.get(id)) {
      throw new Error(`fact not found: ${id}`);
    }
  }
}

function currentOnlyNotShadowedSql(factAlias: string, txAlias: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM facts newer_fact
    INNER JOIN transactions newer_tx ON ${latestAssertionSql('newer_fact', 'newer_tx')}
    WHERE newer_fact.entity_id = ${factAlias}.entity_id
      AND newer_fact.attribute = ${factAlias}.attribute
      AND newer_fact.value_blob = ${factAlias}.value_blob
      AND newer_tx.rowid > ${txAlias}.rowid
  )`;
}

function scopeHead(db: Db, input: RecallInput): string | null {
  return input.asOfTx ?? loadBranch(db, input.branch ?? 'main').head_tx_id;
}

export function remember(
  db: Db,
  input: RememberInput,
  providedEmbedding?: EmbeddingResult | null
): RememberResult {
  const { branchName, agent, evidenceFactIds, supersedesFactIds, op, valueStr, isRedacted, finalValue, factId } = prepareRemember(input);
  const embedding = !isRedacted && op === 'assert'
    ? providedEmbedding === undefined
      ? computeEmbeddingSync(`${input.entity}|${input.attribute}|${valueStr}`)
      : providedEmbedding
    : null;

  db.exec('BEGIN IMMEDIATE');
  try {
    const branch = loadWritableBranch(db, branchName);
    ensureAttributeDef(db, input.attribute);

    const ts = new Date().toISOString();
    const txId = contentHash(branch.head_tx_id ?? '', branch.id, ts, agent);
    db.prepare(
      'INSERT OR IGNORE INTO transactions (id, parent_tx_id, branch_id, ts, agent, index_run_id) VALUES (?, ?, ?, ?, ?, NULL)'
    ).run(txId, branch.head_tx_id, branch.id, ts, agent);
    if (branch.head_tx_id) {
      db.prepare(
        'INSERT OR IGNORE INTO transaction_parents (tx_id, parent_tx_id) VALUES (?, ?)'
      ).run(txId, branch.head_tx_id);
    }

    assertFactsExist(db, [...evidenceFactIds, ...supersedesFactIds]);

    db.prepare(
      'INSERT OR IGNORE INTO facts (id, entity_id, attribute, value_blob, op, tx_id, redacted) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(factId, input.entity, input.attribute, finalValue, op, txId, isRedacted ? 1 : 0);
    // The fact row is content-addressed and keeps its first transaction.
    db.prepare(
      'INSERT OR IGNORE INTO fact_reassertions (fact_id, tx_id) SELECT id, ? FROM facts WHERE id = ? AND tx_id <> ?'
    ).run(txId, factId, txId);

    // Redact-then-embed gate: only non-redacted asserted facts get a vector.
    // Retracts have no semantic value to retrieve; redacted values would
    // leak secrets into embedding space even with [REDACTED] in value_blob.
    // Writes go to fact_embeddings (schema v6) so the model is recorded
    // alongside the vector and a fact can carry vectors from multiple models.
    //
    // providedEmbedding === undefined → legacy sync stub (tests, indexer)
    // providedEmbedding === null      → caller explicitly skips embedding
    // providedEmbedding object        → caller pre-computed (e.g. real model)
    if (!isRedacted && op === 'assert') {
      if (embedding) {
        db.prepare(
          "INSERT OR REPLACE INTO fact_embeddings (fact_id, model, vector, dim, created_at) VALUES (?, ?, ?, ?, datetime('now'))"
        ).run(factId, embedding.model, embedding.vector, embedding.dim);
        // D-018: dual-write to per-model vec0 table when
        // the extension is loaded. Silent skip otherwise — fact_embeddings
        // remains the canonical source of truth for the brute-force path.
        // vec_int8(?) is an explicit cast: a raw 768-byte buffer would
        // otherwise be auto-detected as float32 since 768 is divisible
        // by 4. Our embeddings are always int8-quantized (per D-007).
        // vec0 does not support INSERT OR REPLACE, so DELETE first to
        // make the upsert idempotent.
        if (ensureVecTable(db, embedding.model, embedding.dim)) {
          const tableName = vecTableName(embedding.model);
          db.prepare(`DELETE FROM ${tableName} WHERE fact_id = ?`).run(factId);
          db.prepare(
            `INSERT INTO ${tableName} (fact_id, embedding) VALUES (?, vec_int8(?))`
          ).run(factId, embedding.vector);
        }
      }
    }

    for (const sourceFactId of evidenceFactIds) {
      // An edge from a collected branch is hidden, so it does not count as recorded.
      db.prepare(`
        INSERT OR IGNORE INTO fact_provenance (id, fact_id, source_fact_id, kind, tx_id)
        SELECT ?, ?, ?, 'evidence', ?
        WHERE NOT EXISTS (
          SELECT 1 FROM fact_provenance fp
          INNER JOIN transactions edge_tx ON edge_tx.id = fp.tx_id
          WHERE fp.fact_id = ? AND fp.source_fact_id = ? AND fp.kind <> 'supersedes' AND edge_tx.archived = 0
        )
      `).run(contentHash(factId, sourceFactId, 'evidence', txId), factId, sourceFactId, txId, factId, sourceFactId);
    }

    for (const sourceFactId of supersedesFactIds) {
      const provId = contentHash(factId, sourceFactId, 'supersedes', txId);
      db.prepare(
        "INSERT OR IGNORE INTO fact_provenance (id, fact_id, source_fact_id, kind, tx_id) VALUES (?, ?, ?, 'supersedes', ?)"
      ).run(provId, factId, sourceFactId, txId);
    }

    db.prepare('UPDATE branches SET head_tx_id = ? WHERE id = ?').run(txId, branch.id);

    db.exec('COMMIT');
    return { factId, txId };
  } catch (error: unknown) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Deletes a remembered fact for good. A retraction only hides a fact and repeats its text, so both rows of
 * the value go, with their search row, embeddings, provenance and reflection records. The transactions stay:
 * they hold no text, and the branch history runs through them.
 */
export function forget(db: Db, input: ForgetInput): ForgetResult {
  const dryRun = input.dryRun === true;
  // Overwrites deleted rows with zeros instead of only unlinking them.
  db.exec('PRAGMA secure_delete = ON');
  db.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const same = db.prepare(`
      SELECT same.id, COALESCE(t.index_run_id, (
        SELECT max(found.index_run_id) FROM fact_provenance fp INNER JOIN transactions found ON found.id = fp.tx_id WHERE fp.fact_id = same.id
      )) AS indexRunId
      FROM facts chosen
      INNER JOIN facts same ON same.entity_id = chosen.entity_id AND same.attribute = chosen.attribute AND same.value_blob = chosen.value_blob
      INNER JOIN transactions t ON t.id = same.tx_id
      WHERE chosen.id = ?
      ORDER BY same.id
    `).all(input.factId) as Array<{ id: string; indexRunId: number | null }>;
    if (same.length === 0) {
      throw new Error(`fact not found: ${input.factId}. If an earlier forget of it was interrupted, free space in the file can still hold its text; run VACUUM as described in "Database size" in docs/operations.md`);
    }
    if (same.some((fact) => fact.indexRunId !== null)) {
      throw new Error(`fact ${input.factId} comes from the index, and the next index run would write it again; change the source file instead`);
    }
    const factIds = same.map((fact) => fact.id);
    const ids = JSON.stringify(factIds);
    const inIds = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;
    const related = (select: string, where: string, kind: string) => (db.prepare(`
      SELECT DISTINCT ${select} AS id FROM fact_provenance
      WHERE ${inIds(where)} AND NOT ${inIds(select)} AND kind ${kind} 'supersedes' ORDER BY 1
    `).all(ids, ids) as Array<{ id: string }>).map((row) => row.id);
    const result: ForgetResult = {
      dryRun,
      factIds,
      derivedFactIds: related('fact_id', 'source_fact_id', '<>'),
      replacedFactIds: related('source_fact_id', 'fact_id', '='),
      copies: readdirSync(path.dirname(db.location()!)).filter((name) => databaseCopyPattern.test(name)).sort().map((name) => `${DATA_DIR}/${name}`),
      warnings: []
    };
    if (dryRun) {
      db.exec('ROLLBACK');
      return result;
    }

    const vecTables = listVecTables(db);
    if (vecTables.length > 0 && !isVectorExtensionLoaded(db)) {
      throw new Error('cannot delete the embedding, because the sqlite-vec extension did not load; nothing was deleted');
    }
    for (const table of vecTables) db.prepare(`DELETE FROM ${table} WHERE ${inIds('fact_id')}`).run(ids);
    // embeddings is the table from before schema v6; upgraded databases can still have rows in it.
    for (const table of ['fact_embeddings', 'embeddings']) db.prepare(`DELETE FROM ${table} WHERE ${inIds('fact_id')}`).run(ids);
    db.prepare(`DELETE FROM fact_reassertions WHERE ${inIds('fact_id')}`).run(ids);
    db.prepare(`DELETE FROM reflections WHERE ${inIds('summary_fact_id')}`).run(ids);
    db.prepare(`DELETE FROM fact_provenance WHERE ${inIds('fact_id')} OR ${inIds('source_fact_id')}`).run(ids, ids);
    db.prepare(`DELETE FROM facts WHERE ${inIds('id')}`).run(ids);
    // A delete only marks the words in the full-text index; a rebuild removes them.
    db.exec("INSERT INTO search_facts_fts(search_facts_fts) VALUES ('rebuild')");
    db.exec('COMMIT');
    // Pages that were freed before this call can hold older copies of the text.
    try {
      db.exec('VACUUM');
    } catch (error: unknown) {
      result.warnings.push(`the fact is deleted, but free space in ${DATA_DIR}/impact.db can still hold its text, because VACUUM failed: ${error instanceof Error ? error.message : String(error)}. Run VACUUM as described in "Database size" in docs/operations.md.`);
    }
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) {
      result.warnings.push(`another process is using ${DATA_DIR}/impact.db, so impact.db or impact.db-wal can still hold the text until that process stops and the next write is done`);
    }
    return result;
  } catch (error: unknown) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function recall(db: Db, input: RecallInput): RecallResult {
  const k = Math.min(input.k ?? 20, MAX_RECALL_K);

  // The scope is every transaction reachable from asOfTx, or else from the
  // branch head, so merged and forked-from history is included. Archived
  // transactions (gc-branches sweep) are always excluded so soft-deleted
  // speculative branches stop surfacing facts via recall.
  const params: Array<string | number | null> = [scopeHead(db, input)];
  const conditions: string[] = [notSupersededSql('f', 't')];
  if (input.entity !== undefined) {
    conditions.push('f.entity_id = ?');
    params.push(input.entity);
  }
  if (input.attribute !== undefined) {
    conditions.push('f.attribute = ?');
    params.push(input.attribute);
  }

  const visible = `
    SELECT f.id, f.entity_id, f.attribute, f.value_blob, f.op, t.id AS tx_id, f.redacted, t.ts, t.rowid AS tx_seq
    FROM facts f
    INNER JOIN transactions t ON ${latestAssertionSql('f', 't')}
    WHERE ${conditions.join(' AND ')}
  `;
  const sql = input.currentOnly === true
    ? `WITH RECURSIVE ${scopeTxsCte('?')},
      ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (PARTITION BY entity_id, attribute, value_blob ORDER BY tx_seq DESC, id ASC) AS rn
        FROM (${visible})
      )
      SELECT id, entity_id, attribute, value_blob, op, tx_id, redacted, ts
      FROM ranked
      WHERE rn = 1 AND op = 'assert'
      ORDER BY tx_seq DESC, id ASC
      LIMIT ?`
    : `WITH RECURSIVE ${scopeTxsCte('?')}
      ${visible} ORDER BY tx_seq DESC, f.id ASC LIMIT ?`;

  const rows = db.prepare(sql).all(...params, k) as unknown as FactRow[];
  return { facts: rows.map(rowToRecalledFact) };
}

export function createBranch(db: Db, input: BranchInput): BranchResult {
  const fromName = input.from ?? 'main';

  db.exec('BEGIN IMMEDIATE');
  try {
    const fromBranch = loadBranch(db, fromName);

    const existing = db.prepare('SELECT id FROM branches WHERE name = ?').get(input.name);
    if (existing) {
      throw new Error(`branch already exists: ${input.name}`);
    }

    const createdAt = new Date().toISOString();
    const branchId = `br_${contentHash(input.name, fromBranch.id, createdAt).slice(0, 16)}`;

    db.prepare(
      'INSERT INTO branches (id, name, head_tx_id, parent_branch_id, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(branchId, input.name, fromBranch.head_tx_id, fromBranch.id, createdAt);
    unarchiveReachable(db, fromBranch.head_tx_id);

    db.exec('COMMIT');
    return { branchId, headTxId: fromBranch.head_tx_id };
  } catch (error: unknown) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Sync semantic recall — caller pre-computes the query embedding async
 * (expensive part), then this scores all matching candidates inside one
 * SELECT and returns the top-k by int8 dot product (vectors are
 * L2-normalized then int8-quantized so dot ≈ cosine similarity ranking).
 *
 * Filters apply BEFORE ranking: a candidate must (1) carry an embedding
 * for the SAME model as the query, and (2) match any entity/attribute/
 * branch/asOf/currentOnly filters supplied.
 */
export function recallSemantic(
  db: Db,
  queryEmbedding: EmbeddingResult,
  input: RecallInput
): RecallResult {
  const k = Math.min(input.k ?? 20, MAX_RECALL_K);
  // D-018: try the sqlite-vec ANN path first; fall back
  // to brute-force int8 dot product when the extension is unavailable
  // or no vec table has been built for this model yet.
  if (isVectorExtensionLoaded(db) && hasVecTable(db, queryEmbedding.model)) {
    const result = recallSemanticAnn(db, queryEmbedding, input, k);
    if (result !== null) return result;
  }
  return recallSemanticBruteForce(db, queryEmbedding, input, k);
}

/**
 * ANN path: query the per-model vec0 table for top-K nearest fact_ids,
 * then JOIN to apply the same archived/entity/attribute/branch filters
 * recall has always applied. We over-fetch by `ANN_OVER_FETCH_FACTOR`
 * to compensate for rows dropped by the post-JOIN filters; if even
 * after over-fetch we get fewer than k results, that's still correct
 * (returns whatever is left). Returns null when the vec table is empty
 * or a SQL error surfaces — the caller will fall back to brute force.
 */
function recallSemanticAnn(
  db: Db,
  queryEmbedding: EmbeddingResult,
  input: RecallInput,
  k: number
): RecallResult | null {
  const tableName = vecTableName(queryEmbedding.model);
  const overFetch = Math.max(k * ANN_OVER_FETCH_FACTOR, ANN_OVER_FETCH_MIN);

  const conditions: string[] = ["f.op = 'assert'", notSupersededSql('f', 't')];
  const params: Array<string | number | null> = [];
  if (input.entity !== undefined) {
    conditions.push('f.entity_id = ?');
    params.push(input.entity);
  }
  if (input.attribute !== undefined) {
    conditions.push('f.attribute = ?');
    params.push(input.attribute);
  }
  if (input.currentOnly === true) {
    conditions.push(currentOnlyNotShadowedSql('f', 't'));
  }

  const sql = `
    WITH RECURSIVE ${scopeTxsCte('?')},
    ranked AS (
      SELECT fact_id, distance
      FROM ${tableName}
      WHERE embedding MATCH vec_int8(?) AND k = ?
    )
    SELECT f.id, f.entity_id, f.attribute, f.value_blob, f.op, t.id AS tx_id, f.redacted, t.ts
    FROM ranked r
    INNER JOIN facts f ON f.id = r.fact_id
    INNER JOIN transactions t ON ${latestAssertionSql('f', 't')}
    WHERE ${conditions.join(' AND ')}
    ORDER BY r.distance ASC
    LIMIT ?
  `;
  const head = scopeHead(db, input);
  try {
    const rows = db
      .prepare(sql)
      .all(head, queryEmbedding.vector, overFetch, ...params, k) as unknown as FactRow[];
    return { facts: rows.map(rowToRecalledFact) };
  } catch {
    return null;
  }
}

function recallSemanticBruteForce(
  db: Db,
  queryEmbedding: EmbeddingResult,
  input: RecallInput,
  k: number
): RecallResult {
  const conditions: string[] = ['fe.model = ?', "f.op = 'assert'", notSupersededSql('f', 't')];
  const params: Array<string | number | null> = [scopeHead(db, input), queryEmbedding.model];
  if (input.entity !== undefined) {
    conditions.push('f.entity_id = ?');
    params.push(input.entity);
  }
  if (input.attribute !== undefined) {
    conditions.push('f.attribute = ?');
    params.push(input.attribute);
  }
  if (input.currentOnly === true) {
    conditions.push(currentOnlyNotShadowedSql('f', 't'));
  }

  const sql = `
    WITH RECURSIVE ${scopeTxsCte('?')}
    SELECT f.id, f.entity_id, f.attribute, f.value_blob, f.op, t.id AS tx_id, f.redacted, t.ts,
           fe.vector, fe.dim
    FROM facts f
    INNER JOIN fact_embeddings fe ON f.id = fe.fact_id
    INNER JOIN transactions t ON ${latestAssertionSql('f', 't')}
    WHERE ${conditions.join(' AND ')}
  `;

  const rows = db.prepare(sql).all(...params) as unknown as FactWithEmbeddingRow[];
  return rankSemanticFacts(rows, queryEmbedding, k);
}

/**
 * D-018: backfill vec0 tables from the canonical
 * fact_embeddings rows. Useful after upgrading an existing repo
 * (which has int8 vectors in fact_embeddings but no vec0 tables yet)
 * or after a reembed run on a fresh model. Idempotent: each model is
 * fully rewritten (DELETE + INSERT).
 */
export function reindexVecOnRepo(
  repoRoot: string,
  options: ReindexVecOptions = {}
): ReindexVecResult {
  return withAgentMemoryDb(repoRoot, false, (db) => reindexVec(db, options));
}

export function reindexVec(db: Db, options: ReindexVecOptions = {}): ReindexVecResult {
  if (!isVectorExtensionLoaded(db)) {
    return { extensionLoaded: false, models: [] };
  }
  const filterParams: string[] = [];
  let modelFilter = '';
  if (options.model !== undefined) {
    modelFilter = ' WHERE model = ?';
    filterParams.push(options.model);
  }
  const groups = db
    .prepare(
      `SELECT model, dim, COUNT(*) AS n
       FROM fact_embeddings${modelFilter}
       GROUP BY model, dim`
    )
    .all(...filterParams) as Array<{ model: string; dim: number; n: number }>;

  const result: ReindexVecResult = { extensionLoaded: true, models: [] };
  for (const group of groups) {
    if (!ensureVecTable(db, group.model, group.dim)) continue;
    const tableName = vecTableName(group.model);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`DELETE FROM ${tableName}`);
      const insert = db.prepare(
        `INSERT INTO ${tableName} (fact_id, embedding) VALUES (?, vec_int8(?))`
      );
      const rows = db
        .prepare(
          'SELECT fact_id, vector FROM fact_embeddings WHERE model = ? AND dim = ?'
        )
        .all(group.model, group.dim) as Array<{ fact_id: string; vector: Buffer }>;
      let written = 0;
      for (const row of rows) {
        insert.run(row.fact_id, row.vector);
        written += 1;
      }
      db.exec('COMMIT');
      result.models.push({ model: group.model, dim: group.dim, written });
    } catch (error: unknown) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return result;
}

const DEFAULT_REEMBED_MODEL = 'Xenova/multilingual-e5-base';

export function withAgentMemoryDb<T>(
  repoRoot: string,
  readOnly: boolean,
  callback: (db: Db) => T
): T {
  const root = normalizeRepoRoot(repoRoot);
  const db = openDatabase(root, { readOnly });
  try {
    getRepoId(db, root);
    if (readOnly) {
      assertCurrentSchema(db, 'agent memory read APIs');
    }
    return callback(db);
  } finally {
    db.close();
  }
}

export function mergeBranches(db: Db, input: MergeBranchInput): MergeBranchResult {
  assertDistinctMergeBranches(input.target, input.source);
  const agent = input.agent ?? 'mcp:merge';

  db.exec('BEGIN IMMEDIATE');
  try {
    const target = loadWritableBranch(db, input.target);
    const source = loadBranch(db, input.source);
    if (source.head_tx_id === null) {
      throw new Error(`source branch has no head: ${input.source}`);
    }

    const ts = new Date().toISOString();
    const mergeTxId = contentHash(
      target.head_tx_id ?? '',
      source.head_tx_id,
      target.id,
      source.id,
      ts,
      agent
    );

    db.prepare(
      'INSERT OR IGNORE INTO transactions (id, parent_tx_id, branch_id, ts, agent, index_run_id) VALUES (?, ?, ?, ?, ?, NULL)'
    ).run(mergeTxId, target.head_tx_id, target.id, ts, agent);

    if (target.head_tx_id) {
      db.prepare(
        'INSERT OR IGNORE INTO transaction_parents (tx_id, parent_tx_id) VALUES (?, ?)'
      ).run(mergeTxId, target.head_tx_id);
    }
    db.prepare(
      'INSERT OR IGNORE INTO transaction_parents (tx_id, parent_tx_id) VALUES (?, ?)'
    ).run(mergeTxId, source.head_tx_id);

    db.prepare('UPDATE branches SET head_tx_id = ? WHERE id = ?').run(mergeTxId, target.id);
    unarchiveReachable(db, mergeTxId);

    db.exec('COMMIT');
    return {
      mergeTxId,
      targetBranchId: target.id,
      sourceBranchId: source.id,
      previousTargetHead: target.head_tx_id,
      sourceHead: source.head_tx_id
    };
  } catch (error: unknown) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function trace(db: Db, input: TraceInput): TraceResult {
  assertCurrentSchema(db, 'parallax_trace');
  const depth = Math.min(input.depth ?? 5, MAX_TRACE_DEPTH);

  // Archived transactions (gc-branches sweep) are excluded so trace mirrors
  // recall behaviour after a soft-delete. Forensic walks across abandoned
  // branches require an explicit unarchive step.
  const startRow = db
    .prepare(
      `SELECT f.id, f.entity_id, f.attribute, f.value_blob, f.op, t.id AS tx_id, f.redacted, t.ts
       FROM facts f
       INNER JOIN transactions t ON ${latestAssertionSql('f', 't', false)}
       WHERE f.id = ?`
    )
    .get(input.factId) as FactRow | undefined;
  if (!startRow) {
    throw new Error(`fact not found: ${input.factId}`);
  }

  return traceFactSources(startRow, depth, (frontier) => {
    const placeholders = frontier.map(() => '?').join(',');
    const sourceRows = db
      .prepare(
        `SELECT f.id, f.entity_id, f.attribute, f.value_blob, f.op, t.id AS tx_id, f.redacted, t.ts,
                fp.fact_id AS edge_fact_id,
                fp.source_fact_id AS edge_source_fact_id,
                fp.kind AS edge_kind
         FROM fact_provenance fp
         INNER JOIN facts f ON fp.source_fact_id = f.id
         INNER JOIN transactions t ON ${latestAssertionSql('f', 't', false)}
         INNER JOIN transactions edge_tx ON edge_tx.id = fp.tx_id
         WHERE fp.fact_id IN (${placeholders}) AND edge_tx.archived = 0`
      )
      .all(...frontier) as unknown as TraceSourceRow[];

    return sourceRows;
  });
}

/**
 * Resolve the Lifecycle ('static' | 'dynamic') of a fact attribute by
 * consulting attribute_defs.is_code_relation. Indexer-emitted code
 * relations (imports, calls, depends_on, affects) are 'static' because
 * they are derived deterministically from repository state. Agent-
 * decision attributes (observed, verified, concern, reflection, ...)
 * default to 'dynamic' because they reflect mutable agent observations.
 *
 * Unknown attributes (not yet seen by ensureAttributeDef) default to
 * 'dynamic' since they originate from agent calls. This avoids
 * reporting an attribute as 'static' before it has been registered.
 */
export function factLifecycle(db: Db, attribute: string): Lifecycle {
  const row = db
    .prepare('SELECT is_code_relation FROM attribute_defs WHERE name = ?')
    .get(attribute) as { is_code_relation: number } | undefined;
  if (!row) {
    return 'dynamic';
  }
  return row.is_code_relation === 1 ? 'static' : 'dynamic';
}
export type { BranchInput,BranchResult,MergeBranchInput,MergeBranchResult,RecalledFact,RecallInput,RecallResult,ReembedOptions,ReembedResult,ReindexVecOptions,ReindexVecResult,RememberInput,RememberResult,RememberValue,TraceEdge,TraceInput,TraceResult } from "../../domain/local-memory/model.js";
export function reembedCandidates(repoRoot: string, targetModel: string, all: boolean): ReembedCandidate[] {
  return withAgentMemoryDb(repoRoot, true, (db) => {
    const baseSql =
      "SELECT id, entity_id, attribute, value_blob FROM facts WHERE redacted = 0 AND op = 'assert'";
    if (all) {
      return db.prepare(baseSql).all() as unknown as ReembedCandidate[];
    }
    const sql = `${baseSql}
      AND NOT EXISTS (
        SELECT 1 FROM fact_embeddings fe
        WHERE fe.fact_id = facts.id AND fe.model = ?
      )`;
    return db.prepare(sql).all(targetModel) as unknown as ReembedCandidate[];
  });

}

export function replaceFactEmbeddings(repoRoot: string, embeddings: Array<{ factId: string; result: EmbeddingResult }>): number {
  return withAgentMemoryDb(repoRoot, false, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = db.prepare(
        "INSERT OR REPLACE INTO fact_embeddings (fact_id, model, vector, dim, created_at) VALUES (?, ?, ?, ?, datetime('now'))"
      );
      // D-018: dual-write to vec0 if available. Prepare
      // per-model vec delete+insert pair lazily so we only pay the
      // CREATE/PREPARE cost once per distinct model in the batch.
      const vecStmtCachePair = new Map<
        string,
        { delete: ReturnType<typeof db.prepare>; insert: ReturnType<typeof db.prepare> } | null
      >();
      const vecStmtFor = (
        model: string,
        dim: number
      ): { delete: ReturnType<typeof db.prepare>; insert: ReturnType<typeof db.prepare> } | null => {
        const cached = vecStmtCachePair.get(model);
        if (cached !== undefined) return cached;
        const ready = ensureVecTable(db, model, dim);
        if (!ready) {
          vecStmtCachePair.set(model, null);
          return null;
        }
        const tableName = vecTableName(model);
        const pair = {
          delete: db.prepare(`DELETE FROM ${tableName} WHERE fact_id = ?`),
          insert: db.prepare(
            `INSERT INTO ${tableName} (fact_id, embedding) VALUES (?, vec_int8(?))`
          )
        };
        vecStmtCachePair.set(model, pair);
        return pair;
      };
      let count = 0;
      for (const { factId, result } of embeddings) {
        stmt.run(factId, result.model, result.vector, result.dim);
        const vecStmts = vecStmtFor(result.model, result.dim);
        if (vecStmts) {
          vecStmts.delete.run(factId);
          vecStmts.insert.run(factId, result.vector);
        }
        count += 1;
      }
      db.exec('COMMIT');
      return count;
    } catch (error: unknown) {
      db.exec('ROLLBACK');
      throw error;
    }
  });

}