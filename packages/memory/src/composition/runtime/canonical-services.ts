// Canonical-services bootstrap + memoized resolver. Extracted from server.ts
// to keep that file focused on the registry/dispatch surface. The
// memoization pattern is load-bearing: if bootstrap fails, the cached promise
// is cleared so the next call can retry, but on success the singleton is
// reused for the lifetime of the process (saves a Postgres pool + migration
// run on every tool call).

import type {
  CanonicalServices
} from "../../application/contracts/tools.js";
import { createCanonicalServicesResolver as createResolver } from "../../application/tools/canonical-services.js";
import { plainTextConnections, resolvePostgresPoolConfig, resolveServiceConfig } from "../../infrastructure/configuration/config.js";
import { createAuditLogRepository } from "../../infrastructure/postgres/audit-log-repository.js";
import { timeEmbeddings, timePool, timeVectorIndex, type DependencyCall } from "../../infrastructure/observability/dependency-calls.js";
import { rootLogger } from "../../infrastructure/observability/logger.js";
import { createMemoryChunkRepository } from "../../infrastructure/postgres/canonical-indexing.js";
import { createPgPool, type PgPool } from "../../infrastructure/postgres/connection.js";
import { createGoalRunRepository } from "../../infrastructure/postgres/goal-run-repository.js";
import { createIngestJobRepository } from "../../infrastructure/postgres/ingest-job-repository.js";
import { createMemoryArchiveRepository } from "../../infrastructure/postgres/memory-archive-repository.js";
import { createMemoryErasureRepository } from "../../infrastructure/postgres/memory-erasure.js";
import { createMemoryRepository } from "../../infrastructure/postgres/memory-repository.js";
import { createMemoryWriteCoordinator } from "../../infrastructure/postgres/memory-write-coordinator.js";
import { runMigrations } from "../../infrastructure/postgres/migrate.js";
import { createQdrantClient } from "../../infrastructure/vector/client.js";
import { openOnFirstUse } from "../../infrastructure/vector/open-on-first-use.js";
import { createPgVectorIndex } from "../../infrastructure/vector/pgvector-index.js";
import { createQdrantVectorIndex } from "../../infrastructure/vector/qdrant-index.js";
import { createEmbeddingProvider } from "./embedding-factory.js";

const MAINTENANCE_CONNECTIONS = 2;

export async function bootstrapCanonicalServices(observe: (call: DependencyCall) => void = () => {}): Promise<CanonicalServices> {
  const config = resolveServiceConfig();
  for (const warning of plainTextConnections({
    databaseUrl: config.databaseUrl,
    qdrantUrl: config.vectorBackend === "qdrant" ? config.qdrant.url : undefined,
  })) rootLogger.warn({ event: "connection.plain_text" }, warning);
  const pool = timePool(createPgPool({
    connectionString: config.databaseUrl,
    ...config.postgres.pool,
  }), observe);
  // Migrations, index builds and reindex may run and wait for minutes, so their sessions have no time limits.
  const maintenancePool = createPgPool({
    connectionString: config.databaseUrl,
    ...resolvePostgresPoolConfig(process.env),
    max: MAINTENANCE_CONNECTIONS,
  });
  const closePools = async () => {
    await Promise.all([pool.end(), maintenancePool.end()]);
  };

  try {
    await runMigrations(maintenancePool);

    let vectorIndex: CanonicalServices["vectorIndex"];

    if (config.vectorBackend === "pgvector") {
      await createPgVectorIndex(maintenancePool).ensureCollection(config.embedding.dimensions);
      vectorIndex = timeVectorIndex(createPgVectorIndex(pool), observe);
    } else {
      const openQdrant = (timeoutMs?: number) => createQdrantVectorIndex(
        createQdrantClient({ url: config.qdrant.url, apiKey: config.qdrant.apiKey, timeoutMs }),
        config.qdrant.collectionName,
      );
      // An index over a large collection takes longer to build than a request may wait.
      vectorIndex = timeVectorIndex(openQdrant(config.remoteCallTimeoutMs), observe);
      try {
        await openQdrant().ensureCollection(config.embedding.dimensions);
      } catch (err: unknown) {
        rootLogger.warn(
          { event: "vector.open_failed", err },
          "the Qdrant collection did not open; memories are saved and searched as text until it does",
        );
        vectorIndex = openOnFirstUse(vectorIndex, config.embedding.dimensions);
      }
    }

    const embeddings = timeEmbeddings(createEmbeddingProvider({
      config: config.embedding,
      openaiApiKey: config.openai.apiKey,
      timeoutMs: config.remoteCallTimeoutMs,
    }), observe);
    const createWrites = (writePool: PgPool, maxSessions: number) => createMemoryWriteCoordinator({
      pool: writePool,
      maxSessions,
      embeddings,
      embedding: {
        provider: config.embedding.provider,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
        version: config.embedding.version,
        targetTokens: config.embedding.chunkTargetTokens,
        overlapTokens: config.embedding.chunkOverlapTokens,
      },
      vectorIndexForPool: config.vectorBackend === "pgvector"
        ? (scopedPool) => timeVectorIndex(createPgVectorIndex(scopedPool), observe)
        : () => vectorIndex,
    });

    return {
      config: {
        qdrant: {
          collectionName: config.qdrant.collectionName,
        },
        embedding: config.embedding,
      },
      repository: createMemoryRepository(pool),
      chunkRepository: createMemoryChunkRepository(pool),
      ingestJobs: createIngestJobRepository(pool),
      auditLog: createAuditLogRepository(pool),
      archiveRepository: createMemoryArchiveRepository(pool),
      goalRuns: createGoalRunRepository(pool),
      embeddings,
      writes: createWrites(pool, Math.max(1, Math.floor(config.postgres.pool.max / 2))),
      maintenanceWrites: createWrites(maintenancePool, MAINTENANCE_CONNECTIONS),
      erasure: createMemoryErasureRepository(maintenancePool),
      vectorIndex,
      close: closePools,
    };
  } catch (error: unknown) {
    await closePools().catch(() => undefined);
    throw error;
  }
}

export type { WithCanonicalServices } from "../../application/contracts/tools.js";
export { createServiceBackedAuditLog } from "../../application/tools/canonical-services.js";
export function createCanonicalServicesResolver(
  options: import("../../application/tools/canonical-services.js").CanonicalServicesResolverOptions,
  observe?: (call: DependencyCall) => void,
) { return createResolver(options, () => bootstrapCanonicalServices(observe)); }

export type { CanonicalServicesResolverOptions } from "../../application/tools/canonical-services.js";
