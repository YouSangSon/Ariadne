import type { Db } from "./store.js";

export const MAIN_HEAD_SQL = "(SELECT head_tx_id FROM branches WHERE name = 'main')";

/** CTE body: every transaction reachable from a head, including merged-in branches. */
export function scopeTxsCte(headSql: string): string {
  return `scope_txs(id) AS (
    SELECT ${headSql}
    UNION
    SELECT tp.parent_tx_id
    FROM transaction_parents tp, scope_txs s
    WHERE tp.tx_id = s.id
  )`;
}

/** History an active branch builds on must stay visible even if its own branch was swept. */
export function unarchiveReachable(db: Db, headTxId: string | null): void {
  db.prepare(`
    WITH RECURSIVE ${scopeTxsCte('?')}
    UPDATE transactions SET archived = 0
    WHERE archived = 1 AND id IN (SELECT id FROM scope_txs)
  `).run(headTxId);
}

/**
 * Join condition binding a fact to its latest unarchived assertion (by rowid, the
 * commit order: ts can step back with the clock), so the join also drops facts never asserted in scope. Unary + keeps the planner on the
 * primary-key lookup instead of a scan of the archived index.
 */
export function latestAssertionSql(factAlias: string, txAlias: string, scoped = true): string {
  return `${txAlias}.rowid = (
    SELECT assertion_tx.rowid
    FROM transactions assertion_tx
    WHERE assertion_tx.id IN (
        SELECT ${factAlias}.tx_id
        UNION ALL
        SELECT fr.tx_id FROM fact_reassertions fr WHERE fr.fact_id = ${factAlias}.id
      )
      AND +assertion_tx.archived = 0
      ${scoped ? 'AND +assertion_tx.id IN (SELECT id FROM scope_txs)' : ''}
    ORDER BY assertion_tx.rowid DESC
    LIMIT 1
  )`;
}

/** A fact stays hidden until it is asserted again after the edge that superseded it. */
export function notSupersededSql(factAlias: string, txAlias: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM fact_provenance supersession_fp
    INNER JOIN facts superseding_fact ON superseding_fact.id = supersession_fp.fact_id
    INNER JOIN transactions supersession_tx ON supersession_tx.id = supersession_fp.tx_id
    WHERE supersession_fp.source_fact_id = ${factAlias}.id
      AND supersession_fp.kind = 'supersedes'
      AND superseding_fact.op = 'assert'
      AND +supersession_tx.archived = 0
      AND +supersession_tx.id IN (SELECT id FROM scope_txs)
      AND supersession_tx.rowid > ${txAlias}.rowid
  )`;
}
