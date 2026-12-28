import type { ErasureCounts, ErasureTarget, MemoryErasureRepository } from "../ports/memory-erasure.js";
import type { MemoryWriteCoordinator } from "../ports/memory-write.js";

const BATCH_SIZE = 100;

export type EraseMemoryResult = {
  applied: boolean;
  found: ErasureCounts;
  /** Copies of the same text under another ID. They are not erased. */
  sameTextMemoryIds: number[];
};

/** Removes the text itself. `delete_memory` only archives a memory. */
export async function eraseMemory(input: {
  organizationId: string;
  target: ErasureTarget;
  apply: boolean;
  erasure: MemoryErasureRepository;
  writes: Pick<MemoryWriteCoordinator, "record">;
}): Promise<EraseMemoryResult> {
  const { organizationId, target, apply, erasure, writes } = input;
  const found = await erasure.count(organizationId, target);
  const oneMemory = typeof target === "object" && "memoryId" in target;
  let sameTextMemoryIds =
    oneMemory
      ? await erasure.sameTextMemoryIds(organizationId, target.memoryId)
      : [];
  if (!apply) return { applied: false, found, sameTextMemoryIds };

  for (;;) {
    const memoryIds = await erasure.nextMemoryIds(organizationId, target, BATCH_SIZE);
    if (memoryIds.length === 0) break;
    await writes.record(organizationId, memoryIds, async ({ vectorIndex }) => {
      // Vectors first: after a stop in between, the rows still say which vectors to remove.
      await vectorIndex.deleteByRecordIds(memoryIds, { organizationId });
      const copies = await erasure.eraseMemories(organizationId, memoryIds);
      if (oneMemory) sameTextMemoryIds = copies;
    });
  }
  await erasure.eraseRest(organizationId, target);

  const left = await erasure.count(organizationId, target);
  if (Object.values(left).some((count) => count > 0)) {
    throw new Error(`Another process wrote to the erased target meanwhile. Stop it and run this again. Left: ${JSON.stringify(left)}`);
  }
  return { applied: true, found, sameTextMemoryIds };
}
