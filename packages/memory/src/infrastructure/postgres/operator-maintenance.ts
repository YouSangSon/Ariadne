import { RETENTION_KINDS, type EmbeddingIdentity, type FailedJob, type FailedJobCounts, type IndexedMemory, type OperatorRepository, type RetentionCounts, type RetentionKind } from "../../application/ports/operator-maintenance.js";
import type { ScopeType } from "../../domain/model/memory.js";
import type { PgPool } from "./connection.js";
import { toIsoString } from "./db-utils.js";
import { filterFor, inTransaction } from "./memory-erasure.js";

// Pages hold whole texts, so they stay small.
const EXPORT_PAGE_SIZE = 100;

const EXPIRED: Record<RetentionKind, { table: string; condition: string }> = {
  auditRows: { table: "audit_log", condition: "created_at < $2::timestamptz" },
  contextPacks: { table: "context_pack_runs", condition: "created_at < $2::timestamptz" },
  // Until its vector is deleted, the row is the only record of which vector to delete.
  archivedCopies: { table: "memory_archive", condition: "archived_at < $2::timestamptz AND qdrant_status = 'deleted'" },
  goalRuns: { table: "goal_runs", condition: "status <> 'active' AND COALESCE(closed_at, updated_at) < $2::timestamptz" },
};

type IndexedMemoryRow = {
  id: string;
  organization_id: string;
  updated_at: Date;
  chunks: { pointId: string | null; currentEmbedding: boolean }[];
};

const INDEXED_MEMORY_COLUMNS = `
  mr.id, mr.organization_id, mr.updated_at,
  ARRAY(
    SELECT jsonb_build_object('pointId', mc.qdrant_point_id, 'currentEmbedding',
      mc.embedding_provider = $1 AND mc.embedding_model = $2 AND mc.embedding_dimensions = $3 AND mc.embedding_version = $4)
    FROM memory_chunks AS mc WHERE mc.memory_record_id = mr.id ORDER BY mc.chunk_index
  ) AS chunks`;

const embeddingValues = ({ provider, model, dimensions, version }: EmbeddingIdentity) => [provider, model, dimensions, version];

const mapIndexedMemory = (row: IndexedMemoryRow): IndexedMemory => ({
  id: Number(row.id),
  organizationId: row.organization_id,
  updatedAt: toIsoString(row.updated_at),
  chunks: row.chunks,
});

export function createOperatorRepository(pool: PgPool): OperatorRepository {
  const count = async (sql: string, values: unknown[]) =>
    Number((await pool.query<{ count: string }>(sql, values)).rows[0]?.count ?? 0);

  return {
    async listOrganizationIds() {
      const result = await pool.query<{ organization_id: string }>(
        `SELECT organization_id FROM memory_records
         UNION SELECT organization_id FROM memory_archive
         UNION SELECT organization_id FROM audit_log
         UNION SELECT organization_id FROM context_pack_runs
         UNION SELECT organization_id FROM goal_runs
         ORDER BY organization_id`,
      );
      return result.rows.map((row) => row.organization_id);
    },

    async listMemoryScopes() {
      const result = await pool.query<{ organization_id: string; scope_type: ScopeType; scope_id: string }>(
        "SELECT DISTINCT organization_id, scope_type, scope_id FROM memory_records ORDER BY organization_id, scope_type, scope_id",
      );
      return result.rows.map((row) => ({ organizationId: row.organization_id, scopeType: row.scope_type, scopeId: row.scope_id }));
    },

    async countFailedJobs(organizationId) {
      const [ingest, compaction] = await Promise.all(["ingest_jobs", "memory_archive"].map((table) =>
        count(`SELECT count(*) AS count FROM ${table} WHERE qdrant_status = 'failed' AND organization_id = $1`, [organizationId])));
      return { ingest: ingest!, compaction: compaction! };
    },

    async listFailedJobs(organizationId, limit) {
      type Row = { id: string; memory_id: string; attempts: number; last_error: string | null };
      const [ingest, compaction] = await Promise.all([
        pool.query<Row>(
          `SELECT id, memory_record_id AS memory_id, qdrant_attempts AS attempts, qdrant_last_error AS last_error
           FROM ingest_jobs WHERE qdrant_status = 'failed' AND organization_id = $1 ORDER BY id DESC LIMIT $2`,
          [organizationId, limit],
        ),
        pool.query<Row>(
          `SELECT id, source_record_id AS memory_id, qdrant_attempt_count AS attempts, qdrant_last_error AS last_error
           FROM memory_archive WHERE qdrant_status = 'failed' AND organization_id = $1 ORDER BY id DESC LIMIT $2`,
          [organizationId, limit],
        ),
      ]);
      const map = (queue: FailedJob["queue"]) => (row: Row): FailedJob =>
        ({ queue, id: Number(row.id), memoryId: Number(row.memory_id), attempts: row.attempts, lastError: row.last_error });
      return [...ingest.rows.map(map("ingest")), ...compaction.rows.map(map("compaction"))];
    },

    async requeueFailedJobs(organizationId) {
      // With the attempts left as they are, the next sweep would give up at once.
      const result = await pool.query<{ ingest: string; compaction: string }>(
        `WITH ingest AS (
           UPDATE ingest_jobs SET qdrant_status = 'pending', qdrant_attempts = 0, qdrant_next_retry_at = NOW(), updated_at = NOW()
           WHERE qdrant_status = 'failed' AND organization_id = $1 RETURNING 1
         ), compaction AS (
           UPDATE memory_archive SET qdrant_status = 'pending', qdrant_attempt_count = 0, qdrant_next_retry_at = NOW()
           WHERE qdrant_status = 'failed' AND organization_id = $1 RETURNING 1
         )
         SELECT (SELECT count(*) FROM ingest) AS ingest, (SELECT count(*) FROM compaction) AS compaction`,
        [organizationId],
      );
      const row = result.rows[0]!;
      return { ingest: Number(row.ingest), compaction: Number(row.compaction) } satisfies FailedJobCounts;
    },

    async retentionCutoff(days) {
      const result = await pool.query<{ cutoff: Date }>("SELECT NOW() - make_interval(days => $1::int) AS cutoff", [days]);
      return toIsoString(result.rows[0]!.cutoff);
    },

    async countExpired(organizationId, cutoff) {
      const counts = await Promise.all(RETENTION_KINDS.map(async (kind) => {
        const { table, condition } = EXPIRED[kind];
        return [kind, await count(`SELECT count(*) AS count FROM ${table} WHERE organization_id = $1 AND ${condition}`, [organizationId, cutoff])];
      }));
      return Object.fromEntries(counts) as RetentionCounts;
    },

    async deleteExpired(organizationId, cutoff, kind, limit) {
      const { table, condition } = EXPIRED[kind];
      return inTransaction(pool, async (client) => {
        // A row that another write holds is in use and stays for the next run.
        const locked = await client.query<{ id: string }>(
          `SELECT id FROM ${table} WHERE organization_id = $1 AND ${condition} ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED`,
          [organizationId, cutoff, limit],
        );
        const ids = [locked.rows.map((row) => row.id)];
        if (kind === "goalRuns") await client.query("UPDATE memory_records SET goal_run_id = NULL WHERE goal_run_id = ANY($1::bigint[])", ids);
        await client.query(`DELETE FROM ${table} WHERE id = ANY($1::bigint[])`, ids);
        return locked.rows.length;
      });
    },

    async *exportRows(organizationId, userScopeId) {
      const { values, memories, archives, goalRuns, compactionRuns, contextPacks } =
        filterFor(organizationId, userScopeId === undefined ? "organization" : { scopeType: "user", scopeId: userScopeId });
      const tables: { table: string; condition: string; row?: string }[] = [
        // A source has the scope columns of a memory.
        { table: "sources", condition: memories },
        {
          table: "memory_records",
          condition: memories,
          // The search column repeats the text.
          row: `to_jsonb(item) - 'search_vector' || jsonb_build_object('tags', ARRAY(SELECT tag FROM memory_tags WHERE memory_record_id = item.id ORDER BY tag))`,
        },
        { table: "memory_archive", condition: archives },
        { table: "goal_runs", condition: goalRuns },
        { table: "goal_run_iterations", condition: `goal_run_id IN (SELECT id FROM goal_runs WHERE organization_id = $1 AND ${goalRuns})` },
        { table: "compaction_runs", condition: compactionRuns },
        { table: "context_pack_runs", condition: contextPacks },
        {
          table: "audit_log",
          // Audit rows name no user scope, so these are the calls that touched a memory of the person.
          condition: userScopeId === undefined ? "TRUE" : `EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
              CASE jsonb_typeof(metadata->'memoryIds') WHEN 'array' THEN metadata->'memoryIds' ELSE '[]'::jsonb END
            ) AS used(id) WHERE used.id = ANY(ARRAY(
              SELECT id::text FROM memory_records WHERE organization_id = $1 AND ${memories}
              UNION SELECT source_record_id::text FROM memory_archive WHERE organization_id = $1 AND ${archives})))`,
        },
      ];
      for (const { table, condition, row = "to_jsonb(item)" } of tables) {
        let afterId = "0";
        for (;;) {
          // As text: a number above 2^53 would change in JavaScript.
          const page = await pool.query<{ id: string; line: string }>(
            `SELECT id, jsonb_build_object('table', '${table}', 'row', ${row})::text AS line
             FROM ${table} AS item WHERE organization_id = $1 AND ${condition} AND id > $${values.length + 1}::bigint
             ORDER BY id LIMIT ${EXPORT_PAGE_SIZE}`,
            [...values, afterId],
          );
          for (const { line } of page.rows) yield line;
          if (page.rows.length < EXPORT_PAGE_SIZE) break;
          afterId = page.rows[page.rows.length - 1]!.id;
        }
      }
    },

    async listIndexedMemories({ organizationId, afterId, limit, embedding }) {
      const values: unknown[] = [...embeddingValues(embedding), afterId, limit];
      const inOrganization = organizationId === undefined ? "" : `AND mr.organization_id = $${values.push(organizationId)}`;
      const result = await pool.query<IndexedMemoryRow>(
        `SELECT ${INDEXED_MEMORY_COLUMNS} FROM memory_records AS mr
         WHERE mr.durability <> 'archived' AND mr.id > $5 ${inOrganization} ORDER BY mr.id LIMIT $6`,
        values,
      );
      return result.rows.map(mapIndexedMemory);
    },

    async findIndexedMemories(memoryIds, embedding) {
      const result = await pool.query<IndexedMemoryRow>(
        `SELECT ${INDEXED_MEMORY_COLUMNS} FROM memory_records AS mr WHERE mr.durability <> 'archived' AND mr.id = ANY($5::bigint[])`,
        [...embeddingValues(embedding), memoryIds],
      );
      return result.rows.map(mapIndexedMemory);
    },
  };
}
