import type { ScopeRef } from "../../domain/model/memory.js";

export type ErasureTarget = { memoryId: number } | ScopeRef | "organization";

export type ErasureCounts = {
  memories: number;
  archivedCopies: number;
  contextPacks: number;
  goalRuns: number;
};

export type MemoryErasureRepository = {
  count(organizationId: string, target: ErasureTarget): Promise<ErasureCounts>;
  /** IDs of memories and archived copies that still hold text. */
  nextMemoryIds(organizationId: string, target: ErasureTarget, limit: number): Promise<number[]>;
  /** Other memories with exactly the same text, such as a restored copy. */
  sameTextMemoryIds(organizationId: string, memoryId: number): Promise<number[]>;
  /** For one memory, returns the same IDs as `sameTextMemoryIds` at the moment of the erasure. */
  eraseMemories(organizationId: string, memoryIds: readonly number[]): Promise<number[]>;
  /** Goal runs, compaction runs and context packs of the target, then sources and entities that no memory uses any more. */
  eraseRest(organizationId: string, target: ErasureTarget): Promise<void>;
};
