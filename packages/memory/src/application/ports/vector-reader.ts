export type StoredVector = {
  id: string;
  /** Null when the vector names no usable memory. */
  memoryId: number | null;
  organizationId: string | null;
  updatedAt: string | null;
  embeddingVersion: string | null;
};

/** Reads what a vector store holds, without the vectors, to compare it with the database. */
export type VectorReader = {
  /** A page in a fixed order. `next` is missing on the last page. Deleting returned vectors skips none. */
  listVectors(input: { organizationId?: string; after?: string; limit: number }): Promise<{ vectors: StoredVector[]; next?: string }>;
  getVectors(ids: readonly string[]): Promise<StoredVector[]>;
};
