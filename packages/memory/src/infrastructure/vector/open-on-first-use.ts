import type { VectorIndex } from "../../application/ports/vector-index.js";

/** For a vector store that was down at the start: every call first opens the collection, until that has worked once. */
export function openOnFirstUse(index: VectorIndex, dimensions: number): VectorIndex {
  let opened: Promise<void> | null = null;
  const open = (): Promise<void> => {
    opened ??= index.ensureCollection(dimensions).catch((error: unknown) => {
      opened = null;
      throw error;
    });
    return opened;
  };
  return {
    ensureCollection: open,
    query: async (...args) => { await open(); return index.query(...args); },
    upsert: async (...args) => { await open(); return index.upsert(...args); },
    delete: async (...args) => { await open(); return index.delete(...args); },
    deleteByRecordIds: async (...args) => { await open(); return index.deleteByRecordIds(...args); },
  };
}
