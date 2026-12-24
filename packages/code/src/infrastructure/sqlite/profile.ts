import { partitionProfile } from "../../domain/local-memory/profile.js";
import type { BranchRow, FactRow, ProfileResult } from "../../domain/local-memory/profile.js";
import { latestAssertionSql, notSupersededSql, scopeTxsCte } from "./fact-visibility.js";
import { withAgentMemoryDb } from "./local-memory.js";
import type { Db } from "./store.js";

function collectProfile(
  db: Db,
  branch: BranchRow,
  entity: string,
  k: number,
  asOfTx: string | undefined
): ProfileResult {
  const sql = `
    WITH RECURSIVE ${scopeTxsCte('?')}
    SELECT f.id, f.entity_id, f.attribute, f.value_blob, f.op, t.id AS tx_id, f.redacted, t.ts,
           COALESCE(ad.is_code_relation, 0) AS is_code_relation
    FROM facts f
    INNER JOIN transactions t ON ${latestAssertionSql('f', 't')}
    LEFT JOIN attribute_defs ad ON ad.name = f.attribute
    WHERE f.entity_id = ? AND ${notSupersededSql('f', 't')}
    ORDER BY t.rowid DESC, f.id ASC
  `;
  const rows = db.prepare(sql).all(asOfTx ?? branch.head_tx_id, entity) as unknown as FactRow[];

  return partitionProfile(rows, entity, branch.name, k);
}
export type { ProfileOptions,ProfileResult } from "../../domain/local-memory/profile.js";

export function readProfile(repoRoot: string, branchName: string, entity: string, k: number, asOfTx: string | undefined): ProfileResult {
  return withAgentMemoryDb(repoRoot, true, (db) => {
    const branch = db
      .prepare('SELECT id, name, head_tx_id FROM branches WHERE name = ?')
      .get(branchName) as BranchRow | undefined;
    if (!branch) {
      throw new Error(`branch not found: ${branchName}`);
    }
    return collectProfile(db, branch, entity, k, asOfTx);
  });
}