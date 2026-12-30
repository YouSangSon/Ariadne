// The operator commands of the CLI against a real database and a real vector store.
//
//   PGVECTOR_TEST_URL=postgres://user:pass@127.0.0.1:5432/db npx vitest run tests/cli-operators.integration.test.ts
//
// With QDRANT_TEST_URL and QDRANT_TEST_API_KEY the vector tests also run against Qdrant.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runIngestSweep } from "../src/application/usecases/ingest-sweeper.js";
import { runOutboxSweep } from "../src/application/usecases/outbox-sweeper.js";
import type { CanonicalServices } from "../src/application/contracts/tools.js";
import { bootstrapCanonicalServices } from "../src/composition/runtime/canonical-services.js";
import { rootLogger } from "../src/infrastructure/observability/logger.js";
import { createBackgroundQueueMetricsCollector } from "../src/infrastructure/postgres/background-queue-metrics.js";
import { createPgPool, type PgPool } from "../src/infrastructure/postgres/connection.js";
import { createQdrantClient } from "../src/infrastructure/vector/client.js";
import { runCli } from "../src/interfaces/cli/cli.js";
import { CliProblem } from "../src/interfaces/cli/operator-commands.js";
import { createToolRegistry } from "../src/interfaces/mcp/server.js";

const TEST_URL = process.env.PGVECTOR_TEST_URL?.trim();
const QDRANT_URL = process.env.QDRANT_TEST_URL?.trim();
const QDRANT_KEY = process.env.QDRANT_TEST_API_KEY?.trim();

describe.skipIf(!TEST_URL).each(QDRANT_URL && QDRANT_KEY ? ["pgvector", "qdrant"] : ["pgvector"])("operator commands with %s", (backend) => {
  const databaseName = `akasha_operators_${randomUUID().replaceAll("-", "")}`;
  let admin: PgPool;
  let db: PgPool;
  let services: CanonicalServices;

  beforeAll(async () => {
    const url = new URL(TEST_URL!);
    url.pathname = "/postgres";
    admin = createPgPool({ connectionString: url.toString(), max: 1 });
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    url.pathname = `/${databaseName}`;
    db = createPgPool({ connectionString: url.toString(), max: 2 });
    if (backend === "pgvector") await db.query("CREATE EXTENSION vector");
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("VECTOR_BACKEND", backend);
    vi.stubEnv("QDRANT_URL", QDRANT_URL ?? "http://127.0.0.1:9");
    vi.stubEnv("QDRANT_API_KEY", QDRANT_KEY ?? "unused");
    vi.stubEnv("QDRANT_COLLECTION_NAME", databaseName);
    vi.stubEnv("EMBEDDING_PROVIDER", "local");
    vi.stubEnv("EMBEDDING_DIMENSIONS", "8");
    services = await bootstrapCanonicalServices();
  });

  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await runCli(["erase", "--organization-id", "acme", "--all", "--apply"]);
    await runCli(["erase", "--organization-id", "other", "--all", "--apply"]);
    await db.query("DELETE FROM audit_log");
  });

  afterAll(async () => {
    try {
      await services?.close?.();
      await db?.end();
      if (backend === "qdrant") await createQdrantClient({ url: QDRANT_URL!, apiKey: QDRANT_KEY! }).deleteCollection(databaseName);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await admin.end();
      vi.unstubAllEnvs();
    }
  });

  const registry = () => createToolRegistry({ cwd: process.cwd(), defaultActor: "test", withCanonicalServices: (work) => work(services) });

  async function remember(organizationId: string, scope: { projectKey: string } | { userScopeId: string }, content: string): Promise<number> {
    const saved = await registry().add_memory({
      organizationId, kind: "fact", content, ...("projectKey" in scope ? { scope: "project" as const, ...scope } : { scope: "user" as const, ...scope }),
    });
    return Number(saved.memoryId.slice(saved.memoryId.lastIndexOf(":") + 1));
  }

  const json = async (...args: string[]) => JSON.parse(await runCli(args));
  async function problem(...args: string[]) {
    const error: unknown = await runCli(args).then(() => undefined, (reason) => reason);
    expect(error).toBeInstanceOf(CliProblem);
    return JSON.parse((error as CliProblem).output);
  }
  const pointOf = async (id: number) =>
    (await db.query<{ point: string }>("SELECT qdrant_point_id AS point FROM memory_chunks WHERE memory_record_id = $1", [id])).rows[0]!.point;
  const audited = async (tool: string) =>
    (await db.query<{ organization_id: string; metadata: unknown }>("SELECT organization_id, metadata FROM audit_log WHERE tool = $1 AND actor = 'cli' ORDER BY organization_id, id", [tool])).rows;

  it("finds missing, extra and outdated vectors and repairs them", async () => {
    const missing = await remember("acme", { projectKey: "one" }, "the vector of this memory gets lost");
    const outdated = await remember("other", { userScopeId: "ann" }, "this memory changes behind the back of the vector store");
    const unindexed = await remember("other", { projectKey: "two" }, "this memory never got chunks");
    await remember("acme", { projectKey: "one" }, "this memory stays");
    expect(await json("index-check", "--all")).toMatchObject({ ok: true, checked: { memories: 4, vectors: 4 } });

    await services.vectorIndex.delete([await pointOf(missing)]);
    await db.query("UPDATE memory_records SET updated_at = NOW() + INTERVAL '1 second' WHERE id = $1", [outdated]);
    await services.vectorIndex.deleteByRecordIds([unindexed]);
    await db.query("DELETE FROM memory_chunks WHERE memory_record_id = $1", [unindexed]);
    const extraId = "00000000-0000-8000-8000-0000ffffffff";
    await services.vectorIndex.upsert([{
      id: extraId,
      vector: [1, 0, 0, 0, 0, 0, 0, 0],
      payload: { memory_record_id: 999_999, organization_id: "acme", scope_type: "project", scope_id: "one", project_key: "one", kind: "fact" },
    }]);

    const found = {
      missing: { count: 2, memoryIds: [missing, unindexed] },
      outdated: { count: 1, memoryIds: [outdated] },
      extra: { count: 1, vectorIds: [extraId] },
    };
    expect(await problem("index-check", "--all")).toMatchObject({ ok: false, ...found });
    expect(await problem("index-check", "--organization-id", "acme")).toMatchObject({
      missing: { memoryIds: [missing] }, outdated: { count: 0 }, extra: { count: 1 },
    });
    expect(await json("index-check", "--all", "--repair")).toMatchObject({ ok: true, ...found, repaired: { memories: 3, vectors: 1 }, failed: { count: 0 } });
    expect(await json("index-check", "--all")).toMatchObject({ ok: true, checked: { memories: 4, vectors: 4 } });
  });

  it.each<[string, Record<string, unknown>]>([
    ["importance", { importance: 5 }],
    ["title", { title: "Renamed" }],
  ])("finds nothing to repair after an update of only the %s", async (_field, change) => {
    const id = await remember("acme", { projectKey: "one" }, "somebody rates this memory");
    expect(await registry().update_memory({ organizationId: "acme", memoryId: id, ...change })).toMatchObject({ updated: true });
    expect(await json("index-check", "--all")).toMatchObject({ ok: true, checked: { memories: 1, vectors: 1 } });
  });

  it("removes the vectors that an organization without memories left behind", async () => {
    await remember("other", { projectKey: "two" }, "shows that both stores belong together");
    const id = await remember("acme", { projectKey: "one" }, "its row is gone, its vector is not");
    await db.query("DELETE FROM memory_records WHERE id = $1", [id]);
    await expect(runCli(["index-check", "--organization-id", "acme", "--repair"])).rejects.toThrow("Run index-check --all --repair");
    expect(await json("index-check", "--all", "--repair")).toMatchObject({ ok: true, repaired: { vectors: 1 } });
    expect(await json("index-check", "--organization-id", "acme")).toMatchObject({ ok: true, checked: { vectors: 0 } });
  });

  it("calls vectors of another embedding model outdated", async () => {
    const id = await remember("acme", { projectKey: "one" }, "indexed with an older model");
    await db.query("UPDATE memory_chunks SET embedding_model = 'older' WHERE memory_record_id = $1", [id]);
    expect(await problem("index-check", "--organization-id", "acme")).toMatchObject({ outdated: { memoryIds: [id] } });
  });

  it("repairs a memory whose vector ID was taken by an older database", async () => {
    const id = await remember("acme", { projectKey: "one" }, "restored from a backup");
    await remember("acme", { projectKey: "one" }, "this vector shows that both stores belong together");
    await services.vectorIndex.upsert([{
      id: await pointOf(id),
      vector: [1, 0, 0, 0, 0, 0, 0, 0],
      payload: { memory_record_id: 999_999, organization_id: "other", scope_type: "project", scope_id: "x", project_key: "x", kind: "fact" },
    }]);
    expect(await problem("index-check", "--all")).toMatchObject({ outdated: { memoryIds: [id] }, extra: { count: 1 } });
    await json("index-check", "--all", "--repair");
    expect(await json("index-check", "--all")).toMatchObject({ ok: true, checked: { memories: 2, vectors: 2 } });
  });

  it("deletes nothing when the vectors belong to another installation", async () => {
    // The database of another installation has the same first IDs, but not the same times.
    await remember("acme", { projectKey: "one" }, "the vectors of the right installation");
    const id = await remember("acme", { projectKey: "one" }, "has no row in the wrong database");
    await db.query("UPDATE memory_records SET updated_at = updated_at + INTERVAL '1 hour'");
    await db.query("DELETE FROM memory_records WHERE id = $1", [id]);
    await expect(runCli(["index-check", "--all", "--repair"])).rejects.toThrow("nothing was deleted");
    expect(await problem("index-check", "--all")).toMatchObject({ checked: { vectors: 2 }, extra: { count: 1 } });
    await db.query("UPDATE memory_records SET updated_at = updated_at - INTERVAL '1 hour'");
    await json("index-check", "--all", "--repair");
    expect((await audited("repair_index")).map(({ organization_id }) => organization_id)).toEqual(["acme"]);
  });

  it("indexes every organization, project and user again", async () => {
    const ids = [
      await remember("acme", { projectKey: "one" }, "first"),
      await remember("acme", { userScopeId: "ann" }, "second"),
      await remember("other", { projectKey: "two" }, "third"),
    ];
    await services.vectorIndex.deleteByRecordIds(ids);
    expect(await json("reindex", "--all")).toEqual({
      organizations: [{ organizationId: "acme", scopes: 2, chunkCount: 2 }, { organizationId: "other", scopes: 1, chunkCount: 1 }],
      failed: [],
    });
    expect(await json("index-check", "--all")).toMatchObject({ ok: true, checked: { vectors: 3 } });
    expect(await audited("reindex_memory")).toHaveLength(2);
  });

  it("puts failed jobs back so that the next sweep finishes them, and leaves other jobs alone", async () => {
    const ingest = await remember("acme", { projectKey: "one" }, "its indexing gave up");
    const waiting = await remember("acme", { projectKey: "one" }, "its indexing waits for a retry");
    const foreign = await remember("other", { projectKey: "two" }, "gave up in another organization");
    await services.vectorIndex.deleteByRecordIds([ingest]);
    await db.query(
      `UPDATE ingest_jobs SET qdrant_status = 'failed', qdrant_attempts = 300, qdrant_next_retry_at = NULL, qdrant_last_error = 'no space'
       WHERE memory_record_id = ANY($1::bigint[])`, [[ingest, foreign]]);
    await db.query(
      "UPDATE ingest_jobs SET qdrant_status = 'pending', qdrant_attempts = 7, qdrant_next_retry_at = NOW() + INTERVAL '1 hour' WHERE memory_record_id = $1", [waiting]);
    await archivedRow("acme", { status: "failed", attempts: 300, age: "1 day" });

    const list = await json("queue", "--organization-id", "acme");
    expect(list).toMatchObject({ requeued: false, organizations: [{ organizationId: "acme", failed: { ingest: 1, compaction: 1 } }] });
    expect(list.organizations[0].jobs).toMatchObject([
      { queue: "ingest", memoryId: ingest, attempts: 300, lastError: "no space" },
      { queue: "compaction", attempts: 300 },
    ]);
    expect((await json("queue", "--all")).organizations).toHaveLength(2);
    expect(await sweep()).toMatchObject([{ scanned: 0 }, { scanned: 0 }]);

    expect(await json("queue", "--organization-id", "acme", "--requeue")).toMatchObject({ organizations: [{ requeued: { ingest: 1, compaction: 1 } }] });
    const jobOf = async (id: number) => (await db.query(
      "SELECT qdrant_status, qdrant_attempts, qdrant_next_retry_at > NOW() AS later FROM ingest_jobs WHERE memory_record_id = $1", [id])).rows[0];
    expect(await jobOf(waiting)).toEqual({ qdrant_status: "pending", qdrant_attempts: 7, later: true });
    expect(await jobOf(foreign)).toMatchObject({ qdrant_status: "failed", qdrant_attempts: 300 });
    expect(await audited("requeue_jobs")).toEqual([{ organization_id: "acme", metadata: { ingest: 1, compaction: 1 } }]);

    const due = await createBackgroundQueueMetricsCollector(db).collect(await databaseNow());
    expect(due.rows.filter(({ state }) => state === "due")).toEqual([
      { queue: "ingest", state: "due", count: 1, oldestSeconds: expect.any(Number) },
      // The gauge counts only rows with recorded vector IDs.
      { queue: "compaction", state: "due", count: 1, oldestSeconds: expect.any(Number) },
    ]);
    expect(await sweep()).toMatchObject([{ scanned: 1, completed: 1, failed: 0 }, { scanned: 1, cleaned: 1, failed: 0 }]);
    expect(await json("queue", "--organization-id", "acme")).toEqual({ requeued: false, organizations: [] });
    expect(await json("index-check", "--organization-id", "acme")).toMatchObject({ ok: true });
  });

  it("measures how long the first due job waits", async () => {
    const id = await remember("acme", { projectKey: "one" }, "waits for a sweeper");
    await db.query("UPDATE ingest_jobs SET qdrant_status = 'pending', qdrant_next_retry_at = NOW() - INTERVAL '90 seconds' WHERE memory_record_id = $1", [id]);
    const { rows } = await createBackgroundQueueMetricsCollector(db).collect(await databaseNow());
    const [ingest, compaction] = rows.filter(({ state }) => state === "due");
    expect(ingest!.oldestSeconds).toBeGreaterThanOrEqual(90);
    expect(ingest!.oldestSeconds).toBeLessThan(150);
    expect(compaction).toEqual({ queue: "compaction", state: "due", count: 0 });
  });

  it("counts old rows, and deletes them in batches only with --apply", async () => {
    const id = await remember("acme", { projectKey: "one" }, "linked to an old goal");
    const kept = [
      await archivedRow("acme", { status: "deleted", age: "10 days" }),
      // Their vectors are not deleted yet.
      await archivedRow("acme", { status: "pending", age: "100 days" }),
      await archivedRow("acme", { status: "failed", age: "100 days" }),
      await archivedRow("other", { status: "deleted", age: "100 days" }),
    ];
    await archivedRow("acme", { status: "deleted", age: "100 days" });
    await db.query(
      `INSERT INTO audit_log (organization_id, actor, tool, outcome, duration_ms, created_at)
       SELECT 'acme', 'old', 'search_memory', 'ok', 1, NOW() - INTERVAL '31 days' FROM generate_series(1, 2500)
       UNION ALL SELECT 'acme', 'new', 'search_memory', 'ok', 1, NOW() - INTERVAL '29 days'
       UNION ALL SELECT 'other', 'old', 'search_memory', 'ok', 1, NOW() - INTERVAL '31 days'`);
    await db.query("INSERT INTO context_pack_runs (organization_id, project_key, task, selected_memory_ids, pack_markdown, created_at) VALUES ('acme', 'one', 't', '[]', 'p', NOW() - INTERVAL '31 days')");
    const goals = await db.query<{ id: string }>(
      `INSERT INTO goal_runs (organization_id, scope_type, scope_id, goal, status, created_at, updated_at, closed_at) VALUES
        ('acme', 'project', 'one', 'closed long ago', 'completed', NOW() - INTERVAL '40 days', NOW() - INTERVAL '31 days', NOW() - INTERVAL '31 days'),
        ('acme', 'project', 'one', 'still open', 'active', NOW() - INTERVAL '40 days', NOW() - INTERVAL '40 days', NULL) RETURNING id`);
    await db.query("UPDATE memory_records SET goal_run_id = $2 WHERE id = $1", [id, goals.rows[0]!.id]);

    const found = { auditRows: 2500, contextPacks: 1, archivedCopies: 1, goalRuns: 1 };
    const args = ["retention", "--older-than", "30d", "--organization-id", "acme"];
    expect(await json(...args)).toMatchObject({ applied: false, organizations: [{ organizationId: "acme", found }] });
    expect(await json(...args)).toMatchObject({ organizations: [{ found }] });
    expect(await audited("apply_retention")).toEqual([]);

    const copies = { archivedCopies: 1 };
    expect((await json(...args, "--only", "archived-copies")).organizations).toEqual([{ organizationId: "acme", found: copies }]);
    expect((await json(...args, "--only", "archived-copies", "--apply")).organizations).toEqual([{ organizationId: "acme", found: copies, deleted: copies }]);
    expect(await json(...args)).toMatchObject({ organizations: [{ found: { ...found, archivedCopies: 0 } }] });
    await archivedRow("acme", { status: "deleted", age: "100 days" });

    expect(await json(...args, "--apply")).toMatchObject({ applied: true, organizations: [{ found, deleted: found }] });
    expect(await audited("apply_retention")).toEqual([
      { organization_id: "acme", metadata: { olderThanDays: 30, ...copies } }, { organization_id: "acme", metadata: { olderThanDays: 30, ...found } },
    ]);
    expect((await json(...args)).organizations[0].found).toEqual({ auditRows: 0, contextPacks: 0, archivedCopies: 0, goalRuns: 0 });
    expect((await db.query("SELECT id FROM memory_archive ORDER BY id")).rows).toEqual(kept.map((archiveId) => ({ id: archiveId })));
    expect((await db.query("SELECT goal FROM goal_runs")).rows).toEqual([{ goal: "still open" }]);
    expect((await db.query("SELECT goal_run_id FROM memory_records WHERE id = $1", [id])).rows).toEqual([{ goal_run_id: null }]);
    expect((await json("retention", "--older-than", "30d", "--all")).organizations).toMatchObject([
      { organizationId: "acme" }, { organizationId: "other", found: { auditRows: 1, archivedCopies: 1 } },
    ]);
  });

  it("exports an organization or a person as JSON Lines, page by page", async () => {
    const mine = await remember("acme", { userScopeId: "ann" }, "ann prefers short names");
    await remember("acme", { userScopeId: "bob" }, "bob prefers long names");
    await remember("other", { userScopeId: "ann" }, "ann of another organization");
    await db.query(
      `INSERT INTO context_pack_runs (organization_id, project_key, task, selected_memory_ids, pack_markdown)
       SELECT 'acme', 'one', 'task ' || n, jsonb_build_array('user:ann:' || $1::text), 'big number' FROM generate_series(1, 250) AS n`, [String(mine)]);
    const goal = await registry().start_goal_run({ organizationId: "acme", scope: "user", userScopeId: "ann", goal: "goal of ann" });
    await registry().record_iteration({ organizationId: "acme", goalRunId: goal.goalRun.id, attempt: "try", outcome: "success" });

    const person = await exported("--organization-id", "acme", "--user", "ann");
    const counts: Record<string, number> = {};
    for (const { table } of person) counts[table] = (counts[table] ?? 0) + 1;
    expect(counts).toEqual({
      sources: 1, memory_records: 1, goal_runs: 1, goal_run_iterations: 1, context_pack_runs: 250, audit_log: 1,
    });
    expect(person.find(({ table }) => table === "memory_records")!.row).toMatchObject({ id: mine, content: "ann prefers short names", tags: [] });
    expect(JSON.stringify(person)).not.toMatch(/bob|another organization|search_vector/);

    const organization = JSON.stringify(await exported("--organization-id", "acme"));
    expect(organization).toMatch(/bob prefers long names/);
    expect(organization).not.toMatch(/another organization/);
    expect(await audited("export_memory")).toMatchObject([
      { organization_id: "acme", metadata: { target: "user", rows: 255 } }, { metadata: { target: "organization" } },
    ]);
  });

  it("stops an export whose reader went away", async () => {
    await remember("acme", { projectKey: "one" }, "never arrives");
    const stdout = new Writable({ write(_chunk, _encoding, done) { done(new Error("write EPIPE")); } });
    await expect(runCli(["export", "--organization-id", "acme"], { stdout })).rejects.toThrow("write EPIPE");
    expect((await db.query("SELECT outcome FROM audit_log WHERE tool = 'export_memory'")).rows).toEqual([{ outcome: "error" }]);
  });

  async function exported(...args: string[]): Promise<{ table: string; row: Record<string, unknown> }[]> {
    let text = "";
    const stdout = new Writable({ write(chunk, _encoding, done) { text += chunk; setImmediate(done); } });
    expect(await runCli(["export", ...args], { stdout })).toBe("");
    expect(text.endsWith("\n")).toBe(true);
    return text.trimEnd().split("\n").map((line) => JSON.parse(line));
  }

  async function databaseNow(): Promise<Date> {
    return (await db.query<{ now: Date }>("SELECT clock_timestamp() + INTERVAL '10 milliseconds' AS now")).rows[0]!.now;
  }

  async function sweep() {
    const now = await databaseNow();
    const { ingestJobs, chunkRepository, embeddings, vectorIndex, writes, archiveRepository } = services;
    return [
      await runIngestSweep({ writes, ingestJobs, chunkRepository, embeddings, vectorIndex, logger: rootLogger, now: () => now }),
      await runOutboxSweep({ archiveRepository, vectorIndex, logger: rootLogger, now: () => now }),
    ];
  }

  async function archivedRow(organizationId: string, { status, attempts = 1, age }: { status: string; attempts?: number; age: string }): Promise<string> {
    const result = await db.query<{ id: string }>(
      `WITH run AS (
         INSERT INTO compaction_runs (organization_id, actor, scope_type, scope_id, dry_run, plan_generated_at, idempotency_key)
         VALUES ($1, 'test', 'project', 'one', false, NOW(), gen_random_uuid()) RETURNING id
       )
       INSERT INTO memory_archive (compaction_run_id, organization_id, source_record_id, archive_reason, scope_type, scope_id, kind, content, durability,
         importance, qdrant_point_ids, qdrant_status, qdrant_attempt_count, original_created_at, original_updated_at, archived_at)
       SELECT id, $1, 1000000 + id, 'duplicate', 'project', 'one', 'fact', 'archived', 'ephemeral', 0, ARRAY['00000000-0000-8000-8000-00000000ffff'], $2, $3, NOW(), NOW(), NOW() - $4::interval
       FROM run RETURNING id`,
      [organizationId, status, attempts, age],
    );
    return result.rows[0]!.id;
  }
});
