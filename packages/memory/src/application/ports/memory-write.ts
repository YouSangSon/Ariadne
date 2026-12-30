import { CallerError } from "../../domain/errors.js";
import type { AddMemoryInput, IngestJob, SearchMemoryResult } from "../../domain/model/memory.js";
import type { ChunkEmbeddingConfig, EmbeddingClient, MemoryChunkRepository } from "./indexing.js";
import type { ArchiveRow, MemoryArchiveRepository } from "./memory-archive.js";
import type { CanonicalMemoryRepository, GoalRunRepository, IngestJobRepository } from "./memory-repositories.js";
import type { VectorIndex } from "./vector-index.js";


export type MemoryWriteScope = {
  repository: CanonicalMemoryRepository;
  chunkRepository: MemoryChunkRepository;
  ingestJobs: IngestJobRepository;
  archiveRepository: MemoryArchiveRepository;
  goalRuns: GoalRunRepository;
  embeddings: EmbeddingClient;
  embedding: ChunkEmbeddingConfig;
  vectorIndex: VectorIndex;
  writes: MemoryWriteCoordinator;
};

// A write waited too long, for the lock of the memory or for its turn. Nothing was changed.
export class MemoryWriteBusyError extends CallerError {
  constructor(message = "another write to this memory is still running; try again", options?: ErrorOptions) {
    super(message, "busy", options);
    this.name = "MemoryWriteBusyError";
  }
}

export type MemoryWriteCoordinator = {
  record<T>(organizationId: string, recordIds: readonly number[], work: (scope: MemoryWriteScope) => Promise<T>): Promise<T>;
  archive<T>(organizationId: string, archiveId: number, work: (scope: MemoryWriteScope) => Promise<T>): Promise<T>;
  // With reuse, an active memory that this save would only repeat goes to reuse, and nothing is created.
  create<T>(
    memory: AddMemoryInput,
    work: (scope: MemoryWriteScope, record: SearchMemoryResult, job: IngestJob) => Promise<T>,
    reuse?: (record: SearchMemoryResult, indexPending: boolean) => T,
  ): Promise<T>;
  // Call from an archive scope so lock order stays archive -> restored record.
  restore<T>(archive: ArchiveRow, organizationId: string, work: (scope: MemoryWriteScope, record: SearchMemoryResult, job: IngestJob) => Promise<T>): Promise<T>;
};
