import { RETENTION_KINDS, type OperatorRepository, type RetentionCounts } from "../ports/operator-maintenance.js";

const BATCH_SIZE = 1_000;

/** Counts what is older than the cutoff, and with `apply` deletes it in batches. */
export async function applyRetention(input: {
  organizationId: string;
  cutoff: string;
  apply: boolean;
  operator: Pick<OperatorRepository, "countExpired" | "deleteExpired">;
}): Promise<{ found: RetentionCounts; deleted?: RetentionCounts }> {
  const { organizationId, cutoff, apply, operator } = input;
  const found = await operator.countExpired(organizationId, cutoff);
  if (!apply) return { found };
  const deleted: RetentionCounts = { auditRows: 0, contextPacks: 0, archivedCopies: 0, goalRuns: 0 };
  for (const kind of RETENTION_KINDS) {
    for (;;) {
      const count = await operator.deleteExpired(organizationId, cutoff, kind, BATCH_SIZE);
      deleted[kind] += count;
      if (count === 0) break;
    }
  }
  return { found, deleted };
}
