import { RETENTION_KINDS, type OperatorRepository, type RetentionCounts, type RetentionKind } from "../ports/operator-maintenance.js";

const BATCH_SIZE = 1_000;

/** Counts what is older than the cutoff, and with `apply` deletes it in batches. */
export async function applyRetention(input: {
  organizationId: string;
  cutoff: string;
  apply: boolean;
  /** Every kind when it is not given. */
  only?: RetentionKind;
  operator: Pick<OperatorRepository, "countExpired" | "deleteExpired">;
}): Promise<{ found: Partial<RetentionCounts>; deleted?: Partial<RetentionCounts> }> {
  const { organizationId, cutoff, apply, only, operator } = input;
  const counts = await operator.countExpired(organizationId, cutoff);
  const found = only ? { [only]: counts[only] } : counts;
  if (!apply) return { found };
  const deleted: Partial<RetentionCounts> = {};
  for (const kind of only ? [only] : RETENTION_KINDS) {
    let total = 0;
    for (;;) {
      const count = await operator.deleteExpired(organizationId, cutoff, kind, BATCH_SIZE);
      total += count;
      if (count === 0) break;
    }
    deleted[kind] = total;
  }
  return { found, deleted };
}
