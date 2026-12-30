import type { AuditLogRepository } from "../../application/ports/audit-log.js";
import type { OperatorRepository } from "../../application/ports/operator-maintenance.js";
import type { VectorReader } from "../../application/ports/vector-reader.js";
import { resolvePostgresPoolConfig, resolveServiceConfig } from "../../infrastructure/configuration/config.js";
import { createAuditLogRepository } from "../../infrastructure/postgres/audit-log-repository.js";
import { createPgPool } from "../../infrastructure/postgres/connection.js";
import { runMigrations } from "../../infrastructure/postgres/migrate.js";
import { createOperatorRepository } from "../../infrastructure/postgres/operator-maintenance.js";
import { createQdrantClient } from "../../infrastructure/vector/client.js";
import { createPgVectorIndex } from "../../infrastructure/vector/pgvector-index.js";
import { createQdrantVectorIndex } from "../../infrastructure/vector/qdrant-index.js";

const OPERATOR_CONNECTIONS = 4;

export type OperatorServices = {
  operator: OperatorRepository;
  auditLog: AuditLogRepository;
  openVectorReader(): VectorReader;
  close(): Promise<void>;
};

export async function bootstrapOperatorServices(): Promise<OperatorServices> {
  const config = resolveServiceConfig();
  // Counts, deletes and exports over a large database may run for minutes, so these sessions have no time limits.
  const pool = createPgPool({
    connectionString: config.databaseUrl,
    ...resolvePostgresPoolConfig(process.env),
    max: OPERATOR_CONNECTIONS,
  });
  try {
    await runMigrations(pool);
  } catch (error: unknown) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  return {
    operator: createOperatorRepository(pool),
    auditLog: createAuditLogRepository(pool),
    openVectorReader: () => config.vectorBackend === "pgvector"
      ? createPgVectorIndex(pool)
      : createQdrantVectorIndex(createQdrantClient({ url: config.qdrant.url, apiKey: config.qdrant.apiKey }), config.qdrant.collectionName),
    close: () => pool.end(),
  };
}
