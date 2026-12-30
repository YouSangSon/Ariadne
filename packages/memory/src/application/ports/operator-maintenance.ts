import type { ScopeRef } from "../../domain/model/memory.js";

export type FailedJob = {
  queue: "ingest" | "compaction";
  id: number;
  memoryId: number;
  attempts: number;
  lastError: string | null;
};

export type FailedJobCounts = { ingest: number; compaction: number };

export const RETENTION_KINDS = ["auditRows", "contextPacks", "archivedCopies", "goalRuns"] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];
export type RetentionCounts = Record<RetentionKind, number>;

/** An active memory and the vectors that the database expects for it. */
export type IndexedMemory = {
  id: number;
  organizationId: string;
  updatedAt: string;
  /** A chunk without a point ID was never indexed completely. */
  chunks: { pointId: string | null; currentEmbedding: boolean }[];
};

export type EmbeddingIdentity = { provider: string; model: string; dimensions: number; version: string };

export type OperatorRepository = {
  listOrganizationIds(): Promise<string[]>;
  listMemoryScopes(): Promise<(ScopeRef & { organizationId: string })[]>;

  countFailedJobs(organizationId: string): Promise<FailedJobCounts>;
  /** The newest failed jobs, at most `limit` of each queue. */
  listFailedJobs(organizationId: string, limit: number): Promise<FailedJob[]>;
  /** Makes every failed job due now, with all its attempts. */
  requeueFailedJobs(organizationId: string): Promise<FailedJobCounts>;

  /** The moment `days` ago on the clock of the database. */
  retentionCutoff(days: number): Promise<string>;
  countExpired(organizationId: string, cutoff: string): Promise<RetentionCounts>;
  /** Deletes at most `limit` rows and returns how many. */
  deleteExpired(organizationId: string, cutoff: string, kind: RetentionKind, limit: number): Promise<number>;

  /** One JSON text per row, read in pages. */
  exportRows(organizationId: string, userScopeId?: string): AsyncIterable<string>;

  /** Active memories in ID order, of every organization when none is given. */
  listIndexedMemories(input: {
    organizationId?: string;
    afterId: number;
    limit: number;
    embedding: EmbeddingIdentity;
  }): Promise<IndexedMemory[]>;
  /** The active memories among these IDs. */
  findIndexedMemories(memoryIds: readonly number[], embedding: EmbeddingIdentity): Promise<IndexedMemory[]>;
};
