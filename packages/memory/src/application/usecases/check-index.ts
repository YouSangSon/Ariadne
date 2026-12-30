import type { EmbeddingIdentity, IndexedMemory, OperatorRepository } from "../ports/operator-maintenance.js";
import type { MemoryWriteCoordinator } from "../ports/memory-write.js";
import type { VectorIndex } from "../ports/vector-index.js";
import type { StoredVector, VectorReader } from "../ports/vector-reader.js";
import { refreshCanonicalMemoryIndex } from "../indexing/canonical-indexing.js";

const PAGE_SIZE = 500;
const MAX_LISTED = 1_000;

export type IndexCheckResult = {
  /** True when the database and the vector store agree, after the repair if there was one. */
  ok: boolean;
  checked: { memories: number; vectors: number };
  /** Memories without all their vectors. */
  missing: { count: number; memoryIds: number[] };
  /** Memories whose vectors are from an older text or another embedding model. */
  outdated: { count: number; memoryIds: number[] };
  /** Vectors that belong to no active memory. */
  extra: { count: number; vectorIds: string[] };
  /** Only after a repair. */
  repaired?: { memories: number; vectors: number };
  failed?: { count: number; memoryIds: number[]; firstError?: string };
};

/** Compares the vector store with the database, which is the original. */
export async function checkIndex(input: {
  organizationId?: string;
  repair: boolean;
  operator: Pick<OperatorRepository, "listIndexedMemories" | "findIndexedMemories">;
  vectors: VectorReader;
  vectorIndex: Pick<VectorIndex, "delete">;
  writes: Pick<MemoryWriteCoordinator, "record">;
  embedding: EmbeddingIdentity;
}): Promise<IndexCheckResult> {
  const { organizationId, repair, operator, vectors, embedding } = input;
  const missing = { count: 0, memoryIds: [] as number[] };
  const outdated = { count: 0, memoryIds: [] as number[] };
  const extra = { count: 0, vectorIds: [] as string[] };
  const checked = { memories: 0, vectors: 0 };
  const repaired = { memories: 0, vectors: 0 };
  const failed: NonNullable<IndexCheckResult["failed"]> = { count: 0, memoryIds: [] };

  // Extra vectors first. After a restore of an older database, a new chunk can get the ID of an old vector.
  // If such a vector is deleted here, the second pass finds it missing and writes it again.
  const extraIds: string[] = [];
  let belongsTogether = false;
  let after: string | undefined;
  do {
    const page = await vectors.listVectors({ organizationId, after, limit: PAGE_SIZE });
    checked.vectors += page.vectors.length;
    // Read after the vectors, so a memory saved in between is known here.
    const memoryIds = [...new Set(page.vectors.flatMap(({ memoryId }) => (memoryId === null ? [] : [memoryId])))];
    const memories = new Map((await operator.findIndexedMemories(memoryIds, embedding)).map((memory) => [memory.id, memory]));
    const ids = page.vectors.filter((vector) => isExtra(vector, memories.get(vector.memoryId ?? 0))).map(({ id }) => id);
    extra.count += ids.length;
    list(extra.vectorIds, ids);
    if (repair) extraIds.push(...ids);
    belongsTogether ||= page.vectors.some((vector) => {
      const memory = memories.get(vector.memoryId ?? 0);
      return !isExtra(vector, memory) && vector.updatedAt === memory?.updatedAt;
    });
    after = page.next;
  } while (after !== undefined);
  // Memory and vector IDs start at the same numbers in every installation, so equal IDs alone prove nothing.
  if (extraIds.length > 0 && !belongsTogether) {
    if (organizationId !== undefined) {
      throw new Error(
        "No vector of this organization fits the database, so nothing was deleted: they can be leftovers, or belong to " +
          "another installation. Run index-check --all --repair, which can tell them apart by the other organizations.",
      );
    }
    throw new Error(
      "No vector fits the database, so nothing was deleted: DATABASE_URL and the vector store may belong to different " +
        "installations. If they belong together, run reindex --all first, or delete the collection when the database is empty.",
    );
  }
  for (let start = 0; start < extraIds.length; start += PAGE_SIZE) {
    const ids = extraIds.slice(start, start + PAGE_SIZE);
    await input.vectorIndex.delete(ids);
    repaired.vectors += ids.length;
  }

  let afterId = 0;
  for (;;) {
    const memories = await operator.listIndexedMemories({ organizationId, afterId, limit: PAGE_SIZE, embedding });
    const pointIds = memories.flatMap(({ chunks }) => chunks.flatMap(({ pointId }) => (pointId === null ? [] : [pointId])));
    const stored = new Map((await vectors.getVectors(pointIds)).map((vector) => [vector.id, vector]));
    for (const memory of memories) {
      const state = stateOf(memory, stored, embedding);
      if (state === "current") continue;
      const found = state === "missing" ? missing : outdated;
      found.count += 1;
      list(found.memoryIds, [memory.id]);
      if (!repair) continue;
      try {
        await refresh(input.writes, memory);
        repaired.memories += 1;
      } catch (error: unknown) {
        failed.count += 1;
        list(failed.memoryIds, [memory.id]);
        failed.firstError ??= error instanceof Error ? error.message : String(error);
      }
    }
    checked.memories += memories.length;
    if (memories.length < PAGE_SIZE) break;
    afterId = memories[memories.length - 1]!.id;
  }

  return {
    ok: repair ? failed.count === 0 : missing.count + outdated.count + extra.count === 0,
    checked,
    missing,
    outdated,
    extra,
    ...(repair ? { repaired, failed } : {}),
  };
}

function isExtra(vector: StoredVector, memory: IndexedMemory | undefined): boolean {
  if (!memory || memory.organizationId !== vector.organizationId) return true;
  // While a memory is being indexed its new vectors have no ID in the database yet.
  return memory.chunks.every(({ pointId }) => pointId !== null && pointId !== vector.id);
}

function stateOf(memory: IndexedMemory, stored: ReadonlyMap<string, StoredVector>, embedding: EmbeddingIdentity): "missing" | "outdated" | "current" {
  const vectors = memory.chunks.map(({ pointId }) => (pointId === null ? undefined : stored.get(pointId)));
  if (vectors.length === 0 || vectors.includes(undefined)) return "missing";
  const current = memory.chunks.every(({ currentEmbedding }) => currentEmbedding) && vectors.every((vector) =>
    vector!.memoryId === memory.id && vector!.organizationId === memory.organizationId
    && vector!.updatedAt === memory.updatedAt && vector!.embeddingVersion === embedding.version);
  return current ? "current" : "outdated";
}

async function refresh(writes: Pick<MemoryWriteCoordinator, "record">, { id, organizationId }: IndexedMemory): Promise<void> {
  await writes.record(organizationId, [id], async (scope) => {
    const record = await scope.repository.getMemoryRecordById(id, organizationId);
    // Without a record the memory was erased meanwhile.
    if (record) await refreshCanonicalMemoryIndex({ ...scope, record, reuseUnchangedChunks: true });
  });
}

function list<T>(target: T[], found: readonly T[]): void {
  target.push(...found.slice(0, MAX_LISTED - target.length));
}
