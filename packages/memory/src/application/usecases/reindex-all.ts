import type { ScopeRef } from "../../domain/model/memory.js";

export type ReindexAllResult = {
  organizations: { organizationId: string; scopes: number; chunkCount: number }[];
  failed: { organizationId: string; scope: string; error: string }[];
};

/** Goes on after a scope that fails, so that one broken memory does not leave every later organization without vectors. */
export async function reindexAll(
  scopes: readonly (ScopeRef & { organizationId: string })[],
  reindex: (organizationId: string, scope: ScopeRef) => Promise<{ chunkCount: number }>,
): Promise<ReindexAllResult> {
  const organizations = new Map<string, ReindexAllResult["organizations"][number]>();
  const failed: ReindexAllResult["failed"] = [];
  for (const { organizationId, scopeType, scopeId } of scopes) {
    const total = organizations.get(organizationId) ?? { organizationId, scopes: 0, chunkCount: 0 };
    organizations.set(organizationId, total);
    try {
      total.chunkCount += (await reindex(organizationId, { scopeType, scopeId })).chunkCount;
      total.scopes += 1;
    } catch (error: unknown) {
      failed.push({ organizationId, scope: `${scopeType}:${scopeId}`, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { organizations: [...organizations.values()], failed };
}
