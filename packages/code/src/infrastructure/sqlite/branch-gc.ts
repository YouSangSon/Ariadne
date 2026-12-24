import { assertAbandonableBranch, branchGcCandidates, MS_PER_DAY, PROTECTED_BRANCH, validateBranchRetention } from "../../domain/local-memory/branches.js";
import type { AbandonBranchInput, AbandonBranchResult, BranchRow, GcBranchesOptions, GcBranchesResult, RestoreBranchInput, RestoreBranchResult } from "../../domain/local-memory/branches.js";
import { unarchiveReachable } from "./fact-visibility.js";
import type { Db } from "./store.js";

/**
 * Mark a branch as abandoned. The branch's transactions stay queryable
 * via trace() and as_of_tx walks, but a subsequent gc-branches pass
 * will set transactions.archived = 1 so recall() / recallSemantic()
 * stop surfacing facts whose only path is through this branch.
 *
 * The 'main' branch is protected — the user must rename their primary
 * line of work before abandoning it. Idempotent: re-abandoning an
 * already-abandoned branch returns alreadyAbandoned=true and does not
 * touch the row.
 */
export function abandonBranch(db: Db, input: AbandonBranchInput): AbandonBranchResult {
  assertAbandonableBranch(input.name);
  db.exec('BEGIN IMMEDIATE');
  try {
    const branch = db
      .prepare('SELECT id, name, state FROM branches WHERE name = ?')
      .get(input.name) as BranchRow | undefined;
    if (!branch) {
      throw new Error(`branch not found: ${input.name}`);
    }
    if (branch.state === 'abandoned') {
      db.exec('COMMIT');
      return {
        branchId: branch.id,
        name: branch.name,
        state: 'abandoned',
        alreadyAbandoned: true
      };
    }
    db.prepare("UPDATE branches SET state = 'abandoned' WHERE id = ?").run(branch.id);
    db.exec('COMMIT');
    return {
      branchId: branch.id,
      name: branch.name,
      state: 'abandoned',
      alreadyAbandoned: false
    };
  } catch (error: unknown) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Sweep abandoned branches. For each branch with state='abandoned' and
 * name != 'main', mark that branch's transactions as archived, except those
 * an active branch still reaches (merged in, or forked from).
 * Facts are NEVER deleted — they are content-addressable and may be
 * referenced by other (active) branches. Setting transactions.archived
 * to 1 is what hides them from recall().
 *
 * Phase 4 P4: when `maxAgeDays` is provided, the pass first
 * auto-abandons every active non-main branch whose most-recent activity
 * timestamp (the later of head_tx_id's transactions.ts and
 * branches.created_at) is older than the cutoff `now - maxAgeDays days`.
 * Auto-abandoned branches then participate in the same archive sweep,
 * so a single call atomically performs `active → abandoned → archived`
 * for the qualifying branches. The original behaviour without
 * `maxAgeDays` is unchanged (backward compatible).
 *
 * dryRun reports what would be auto-abandoned and archived without
 * writing. Useful for estimating impact before committing.
 *
 * Decision rationale: D-017 (auto-abandon piggybacks on gc; explicit
 * `maxAgeDays` flag with no default; main is always protected;
 * non-active non-abandoned branches are silently skipped).
 */
export function gcBranches(db: Db, options: GcBranchesOptions = {}): GcBranchesResult {
  const dryRun = options.dryRun === true;
  const { maxAgeDays } = options;
  validateBranchRetention(maxAgeDays);

  // Candidates are read inside the transaction so a concurrent write counts as activity.
  if (!dryRun) {
    db.exec('BEGIN IMMEDIATE');
  }
  try {
    const autoAbandonedIds = new Set<string>();
    let autoAbandonCandidates: BranchRow[] = [];
    if (maxAgeDays !== undefined) {
      const cutoff = new Date(Date.now() - maxAgeDays * MS_PER_DAY).toISOString();
      autoAbandonCandidates = db
        .prepare(
          `SELECT b.id, b.name, b.state
           FROM branches b
           LEFT JOIN transactions t ON b.head_tx_id = t.id
           WHERE b.state = 'active'
             AND b.name != ?
             AND MAX(COALESCE(t.ts, b.created_at), b.created_at) < ?`
        )
        .all(PROTECTED_BRANCH, cutoff) as unknown as BranchRow[];
      for (const candidate of autoAbandonCandidates) {
        autoAbandonedIds.add(candidate.id);
      }
    }

    const realAbandoned = db
      .prepare("SELECT id, name, state FROM branches WHERE state = 'abandoned' AND name != ?")
      .all(PROTECTED_BRANCH) as unknown as BranchRow[];

    const branches = branchGcCandidates(realAbandoned, autoAbandonCandidates);

    const result: GcBranchesResult = {
      scanned: branches.length,
      archivedTransactions: 0,
      autoAbandoned: autoAbandonCandidates.length,
      branches: [],
      dryRun
    };
    if (!dryRun && autoAbandonCandidates.length > 0) {
      const promote = db.prepare("UPDATE branches SET state = 'abandoned' WHERE id = ?");
      for (const candidate of autoAbandonCandidates) {
        promote.run(candidate.id);
      }
    }

    // Swept branches are excluded by id because a dry run has not flipped their state.
    const sweepable = `branch_id = ? AND archived = 0 AND id NOT IN (
      WITH RECURSIVE reachable(id) AS (
        SELECT head_tx_id FROM branches
        WHERE head_tx_id IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?))
        UNION
        SELECT tp.parent_tx_id FROM transaction_parents tp, reachable r WHERE tp.tx_id = r.id
      )
      SELECT id FROM reachable
    )`;
    const sweptIds = JSON.stringify(branches.map((branch) => branch.id));
    const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE ${sweepable}`);
    const archiveStmt = db.prepare(`UPDATE transactions SET archived = 1 WHERE ${sweepable}`);
    for (const branch of branches) {
      const row = countStmt.get(branch.id, sweptIds) as { n: number };
      const archivedTransactions = row.n;
      if (!dryRun && archivedTransactions > 0) {
        archiveStmt.run(branch.id, sweptIds);
      }
      result.archivedTransactions += archivedTransactions;
      result.branches.push({
        name: branch.name,
        branchId: branch.id,
        archivedTransactions,
        autoAbandoned: autoAbandonedIds.has(branch.id)
      });
    }
    if (!dryRun) {
      db.exec('COMMIT');
    }
    return result;
  } catch (error: unknown) {
    if (!dryRun) {
      db.exec('ROLLBACK');
    }
    throw error;
  }
}

/**
 * Restore an abandoned branch. The reverse path of `abandonBranch` +
 * `gcBranches`: the branch state moves from 'abandoned' back to
 * 'active', and any transactions previously archived by gcBranches are
 * un-archived (transactions.archived = 0). Recall, recallSemantic,
 * and trace will then surface the branch's facts again automatically
 * because their archived = 0 filter starts matching once more.
 *
 * Idempotent: calling restore on an already-active branch returns
 * alreadyActive=true with unarchivedTransactions=0 and writes nothing.
 *
 * Decision rationale: D-016 (i) was rejected because mental model
 * "I restored the branch but I still cannot see the facts" violates
 * least-surprise; (iii) was rejected because two-step restoration
 * doubles user error surface. (ii) — state plus tx unarchive in a
 * single call — is what this function implements.
 */
export function restoreBranch(db: Db, input: RestoreBranchInput): RestoreBranchResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const branch = db
      .prepare('SELECT id, name, state, head_tx_id FROM branches WHERE name = ?')
      .get(input.name) as (BranchRow & { head_tx_id: string | null }) | undefined;
    if (!branch) {
      throw new Error(`branch not found: ${input.name}`);
    }
    if (branch.state === 'active') {
      db.exec('COMMIT');
      return {
        branchId: branch.id,
        name: branch.name,
        state: 'active',
        unarchivedTransactions: 0,
        alreadyActive: true
      };
    }
    if (branch.state !== 'abandoned') {
      // Future-proof: only 'active' (no-op) and 'abandoned' (restore)
      // are valid restore inputs. Any other state — currently only
      // reachable if a future change introduces e.g. 'merged' — must
      // surface an explicit error rather than have RestoreBranchResult
      // lie that state is now 'active'.
      throw new Error(
        `cannot restore branch '${input.name}' from state '${branch.state}' — only 'abandoned' or already-'active' branches are restorable`
      );
    }

    db.prepare("UPDATE branches SET state = 'active' WHERE id = ?").run(branch.id);
    const unarchiveStmt = db.prepare(
      'UPDATE transactions SET archived = 0 WHERE branch_id = ? AND archived = 1'
    );
    const archivedCount = (
      db
        .prepare('SELECT COUNT(*) AS n FROM transactions WHERE branch_id = ? AND archived = 1')
        .get(branch.id) as { n: number }
    ).n;
    if (archivedCount > 0) {
      unarchiveStmt.run(branch.id);
    }
    unarchiveReachable(db, branch.head_tx_id);
    db.exec('COMMIT');
    return {
      branchId: branch.id,
      name: branch.name,
      state: 'active',
      unarchivedTransactions: archivedCount,
      alreadyActive: false
    };
  } catch (error: unknown) {
    db.exec('ROLLBACK');
    throw error;
  }
}
export type { AbandonBranchInput,AbandonBranchResult,GcBranchesOptions,GcBranchesResult,GcBranchSummary,RestoreBranchInput,RestoreBranchResult } from "../../domain/local-memory/branches.js";
