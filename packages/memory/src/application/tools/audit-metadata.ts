import type { AuditMetadata } from "../ports/audit-log.js";
import type { ToolCaller } from "../ports/tool-runtime.js";

type Fields = Record<string, unknown>;

/**
 * What a call touched: IDs, counts and names of changed fields. Memory text, tags and queries stay out,
 * because the log outlives the memory and more people may read it.
 */
export function auditMetadata(input: {
  tool: string;
  toolInput: object;
  result?: unknown;
  caller?: ToolCaller;
}): AuditMetadata {
  const toolInput = input.toolInput as Fields;
  const result = (input.result ?? {}) as Fields;
  const goalRun = result.goalRun as Fields | null | undefined;
  const { via, address, issuer } = input.caller ?? {};

  const memoryIds = ids(
    toolInput.memoryId,
    toolInput.memoryIds,
    toolInput.changedMemoryIds,
    result.memoryId,
    result.selectedMemoryIds,
    result.archivedIds,
    result.mergedIds,
    pick(result.results, "id"),
    pick(result.memories, "id"),
    pick(result.outcomes, "restoredRecordId"),
    pick(result.outcomes, "sourceRecordId"),
  );
  const archiveIds = ids(toolInput.archiveIds, result.previousArchiveId, pick(result.outcomes, "previousArchiveId"));
  const goalRunIds = ids(toolInput.goalRunId, goalRun?.id, pick(result.goalRuns, "id"));

  return {
    ...(memoryIds.length > 0 ? { memoryIds } : {}),
    ...(archiveIds.length > 0 ? { archiveIds } : {}),
    ...(goalRunIds.length > 0 ? { goalRunIds } : {}),
    ...(input.tool === "update_memory" ? { changedFields: changedFields(toolInput) } : {}),
    ...(typeof toolInput.dryRun === "boolean" ? { dryRun: toolInput.dryRun } : {}),
    ...present(result, [
      "updated", "archived", "chunkCount", "compactionRunId",
      "restoredCount", "skippedCount", "failedCount",
    ]),
    ...present({ via, address, issuer }, ["via", "address", "issuer"]),
  };
}

function ids(...values: unknown[]): number[] {
  // Some tools name an ID as text.
  // A denied call is not validated yet, so a value may be an object that has no number.
  const named = values.flat().filter((value) => typeof value === "number" || typeof value === "string");
  return [...new Set(named.map(Number))].filter((id) => Number.isSafeInteger(id) && id > 0);
}

function pick(rows: unknown, field: string): unknown[] {
  return Array.isArray(rows) ? rows.map((row: Fields) => row[field]) : [];
}

function present(fields: Fields, names: readonly string[]): AuditMetadata {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = fields[name];
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? [[name, value]] : [];
    }),
  );
}

function changedFields(toolInput: Fields): string[] {
  // A denied call is not validated yet, so it may name any field.
  return ["content", "durability", "importance", "kind", "revalidation", "summary", "tags", "title"]
    .filter((name) => toolInput[name] !== undefined);
}
