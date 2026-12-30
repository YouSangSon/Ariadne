import type { ErasureTarget, MemoryErasureRepository } from "../../application/ports/memory-erasure.js";
import type { PgPool, PgQueryable } from "./connection.js";

type Filter = { values: unknown[]; memories: string; archives: string; goalRuns: string; compactionRuns: string; contextPacks: string };

// A pack names a memory as <scope type>:<scope id>:<id>, and a scope id can contain a colon.
const PACKS_WITH = (ids: string) =>
  `EXISTS (SELECT 1 FROM jsonb_array_elements_text(selected_memory_ids) AS used(id) WHERE substring(used.id FROM '[^:]*$') = ANY(${ids}::text[]))`;

export function filterFor(organizationId: string, target: ErasureTarget): Filter {
  if (target === "organization") {
    return { values: [organizationId], memories: "TRUE", archives: "TRUE", goalRuns: "TRUE", compactionRuns: "TRUE", contextPacks: "TRUE" };
  }
  if ("memoryId" in target) {
    return {
      values: [organizationId, target.memoryId],
      memories: "id = $2::bigint",
      archives: "source_record_id = $2::bigint",
      goalRuns: "FALSE",
      compactionRuns: "FALSE",
      contextPacks: PACKS_WITH("ARRAY[$2]"),
    };
  }
  const scope = "scope_type = $2 AND scope_id = $3";
  return {
    values: [organizationId, target.scopeType, target.scopeId],
    memories: scope,
    archives: scope,
    goalRuns: scope,
    compactionRuns: scope,
    contextPacks: `(($2 = 'project' AND project_key = $3) OR ${PACKS_WITH(`ARRAY(
      SELECT id::text FROM memory_records WHERE organization_id = $1 AND ${scope}
      UNION SELECT source_record_id::text FROM memory_archive WHERE organization_id = $1 AND ${scope})`)})`,
  };
}

const idsOf = async (db: PgQueryable, sql: string, values: unknown[]) =>
  (await db.query<{ id: string | number }>(sql, values)).rows.map((row) => Number(row.id));

const idsWithTextOf = (db: PgQueryable, organizationId: string, memoryId: number) =>
  idsOf(
    db,
    `WITH erased AS (
       SELECT content FROM memory_records WHERE organization_id = $1 AND id = $2
       UNION SELECT content FROM memory_archive WHERE organization_id = $1 AND source_record_id = $2
     ), copies AS (
       SELECT id, content FROM memory_records WHERE organization_id = $1
       UNION ALL SELECT source_record_id, content FROM memory_archive WHERE organization_id = $1
     )
     SELECT DISTINCT id FROM copies WHERE id <> $2 AND content IN (SELECT content FROM erased) ORDER BY id`,
    [organizationId, memoryId],
  );

export function createMemoryErasureRepository(pool: PgPool): MemoryErasureRepository {
  return {
    async count(organizationId, target) {
      const filter = filterFor(organizationId, target);
      const counts = await Promise.all(
        (
          [
            ["memory_records", filter.memories],
            ["memory_archive", filter.archives],
            ["context_pack_runs", filter.contextPacks],
            ["goal_runs", filter.goalRuns],
          ] as const
        ).map(async ([table, condition]) => {
          // FALSE names no parameter, and Postgres refuses a value that the statement does not use.
          const result = condition === "FALSE"
            ? undefined
            : await pool.query<{ count: string }>(
              `SELECT count(*) AS count FROM ${table} WHERE organization_id = $1 AND ${condition}`,
              filter.values,
            );
          return Number(result?.rows[0]?.count ?? 0);
        }),
      );
      const [memories = 0, archivedCopies = 0, contextPacks = 0, goalRuns = 0] = counts;
      return { memories, archivedCopies, contextPacks, goalRuns };
    },

    async nextMemoryIds(organizationId, target, limit) {
      const { memories, archives, values } = filterFor(organizationId, target);
      return idsOf(
        pool,
        `SELECT id FROM memory_records WHERE organization_id = $1 AND ${memories}
         UNION SELECT source_record_id FROM memory_archive WHERE organization_id = $1 AND ${archives}
         ORDER BY id LIMIT ${limit}`,
        values,
      );
    },

    sameTextMemoryIds: (organizationId, memoryId) => idsWithTextOf(pool, organizationId, memoryId),

    async eraseMemories(organizationId, memoryIds) {
      return inTransaction(pool, async (client) => {
        // Every writer locks in ID order. These locks wait for a context pack or a restore that uses the rows,
        // so the statements below see what it stored.
        await client.query("SELECT 1 FROM memory_records WHERE organization_id = $1 AND id = ANY($2::bigint[]) ORDER BY id FOR UPDATE", [organizationId, memoryIds]);
        await client.query("SELECT 1 FROM memory_archive WHERE organization_id = $1 AND source_record_id = ANY($2::bigint[]) ORDER BY id FOR UPDATE", [organizationId, memoryIds]);
        const copies = memoryIds.length === 1 ? await idsWithTextOf(client, organizationId, memoryIds[0]!) : [];
        await client.query(
          `DELETE FROM context_pack_runs WHERE organization_id = $1 AND ${PACKS_WITH("$2")}`,
          [organizationId, memoryIds.map(String)],
        );
        await client.query("DELETE FROM memory_archive WHERE organization_id = $1 AND source_record_id = ANY($2::bigint[])", [organizationId, memoryIds]);
        // Chunks, index jobs, tags, relationships and entity mentions go with the record.
        await client.query("DELETE FROM memory_records WHERE organization_id = $1 AND id = ANY($2::bigint[])", [organizationId, memoryIds]);
        return copies;
      });
    },

    async eraseRest(organizationId, target) {
      const { goalRuns, compactionRuns, contextPacks, values } = filterFor(organizationId, target);
      await inTransaction(pool, async (client) => {
        if (goalRuns !== "FALSE") {
          // An iteration locks its run and then the memories that it links, so lock in the same order.
          const goals = [await idsOf(client, `SELECT id FROM goal_runs WHERE organization_id = $1 AND ${goalRuns} ORDER BY id FOR UPDATE`, values)];
          await client.query("UPDATE memory_records SET goal_run_id = NULL WHERE goal_run_id = ANY($1::bigint[])", goals);
          await client.query("DELETE FROM goal_runs WHERE id = ANY($1::bigint[])", goals);
        }
        if (compactionRuns !== "FALSE") {
          // They name the person or project. A run with archived copies of another target stays.
          await client.query(
            `DELETE FROM compaction_runs AS run WHERE organization_id = $1 AND ${compactionRuns}
               AND NOT EXISTS (SELECT 1 FROM memory_archive WHERE compaction_run_id = run.id)`,
            values,
          );
        }
        await client.query(`DELETE FROM context_pack_runs WHERE organization_id = $1 AND ${contextPacks}`, values);
        await deleteUnused(client, organizationId, "sources", `
          NOT EXISTS (SELECT 1 FROM memory_records WHERE source_id = item.id)
          AND NOT EXISTS (SELECT 1 FROM memory_archive WHERE source_id = item.id)`);
        await deleteUnused(client, organizationId, "entities", `
          NOT EXISTS (SELECT 1 FROM memory_entity_mentions WHERE entity_id = item.id)
          AND NOT EXISTS (SELECT 1 FROM entity_relationships WHERE item.id IN (from_entity_id, to_entity_id))`);
      });
    },
  };
}

// Deleting a source or an entity deletes what refers to it. A write may start to use a row after the first look,
// so lock the rows and look again. Rows that a write holds are in use and stay.
async function deleteUnused(client: PgQueryable, organizationId: string, table: "sources" | "entities", unused: string): Promise<void> {
  const locked = await client.query<{ id: string }>(
    `SELECT id FROM ${table} AS item WHERE organization_id = $1 AND ${unused} FOR UPDATE SKIP LOCKED`,
    [organizationId],
  );
  await client.query(`DELETE FROM ${table} AS item WHERE id = ANY($1::bigint[]) AND ${unused}`, [locked.rows.map((row) => row.id)]);
}

export async function inTransaction<T>(pool: PgPool, work: (client: PgQueryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
