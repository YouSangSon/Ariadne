import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eraseMemory } from "../../src/application/usecases/erase-memory.js";
import type { ErasureTarget } from "../../src/application/ports/memory-erasure.js";
import { memoryContentDigest } from "../../src/application/tools/memory-revalidation.js";
import { createAuditLogRepository } from "../../src/infrastructure/postgres/audit-log-repository.js";
import { createMemoryErasureRepository } from "../../src/infrastructure/postgres/memory-erasure.js";
import { applyCompaction } from "../../src/application/usecases/apply-compaction.js";
import { runIngestSweep } from "../../src/application/usecases/ingest-sweeper.js";
import { runOutboxSweep } from "../../src/application/usecases/outbox-sweeper.js";
import { unarchiveCompaction } from "../../src/application/usecases/unarchive-compaction.js";
import {
  createPgPool,
  type PgPool,
  type PgPoolClient,
  type PgQueryable,
  type PgQueryRow,
} from "../../src/infrastructure/postgres/connection.js";
import { migrateFromEnv, runMigrations } from "../../src/infrastructure/postgres/migrate.js";
import { createGoalRunRepository } from "../../src/infrastructure/postgres/goal-run-repository.js";
import { createIngestJobRepository } from "../../src/infrastructure/postgres/ingest-job-repository.js";
import { rootLogger } from "../../src/infrastructure/observability/logger.js";
import { createMemoryChunkRepository } from "../../src/infrastructure/postgres/canonical-indexing.js";
import { refreshCanonicalMemoryIndex, reindexCanonicalMemory, writeCanonicalMemory } from "../../src/application/indexing/canonical-indexing.js";
import { type ChunkEmbeddingConfig, type EmbeddingClient } from "../../src/application/ports/indexing.js";
import { createMemoryArchiveRepository } from "../../src/infrastructure/postgres/memory-archive-repository.js";
import { createMemoryRepository } from "../../src/infrastructure/postgres/memory-repository.js";
import { createMemoryWriteCoordinator } from "../../src/infrastructure/postgres/memory-write-coordinator.js";
import { createPendingIndexJob } from "../../src/application/indexing/pending-index-job.js";
import { bootstrapCanonicalServices } from "../../src/composition/runtime/canonical-services.js";
import { createToolRegistry } from "../../src/interfaces/mcp/server.js";
import { startIngestSweeper } from "../../src/interfaces/worker/ingest-sweeper-loop.js";
import { type MemoryWriteScope } from "../../src/application/ports/memory-write.js";
import type { AddMemoryInput, IngestJob } from "../../src/domain/model/memory.js";
import type { DependencyCall } from "../../src/infrastructure/observability/dependency-calls.js";
import { createPgVectorIndex } from "../../src/infrastructure/vector/pgvector-index.js";
import type { VectorIndex, VectorPoint } from "../../src/application/ports/vector-index.js";

// CI opts in explicitly; an opted-in connection/migration failure must fail.
// PGVECTOR_TEST_URL selects the pgvector CI service when present.
const ENABLED = process.env.AKASHA_WRITE_CONCURRENCY_TEST === "1";
const HAS_PGVECTOR_URL = Boolean(process.env.PGVECTOR_TEST_URL?.trim());
const scopeRef = { scopeType: "project" as const, scopeId: "write-concurrency" };
const embedding: ChunkEmbeddingConfig = {
  provider: "local",
  model: "deterministic-test",
  dimensions: 3,
  version: "write-concurrency-v1",
  targetTokens: 32,
  overlapTokens: 0,
};

type ClientErrorEvents = Required<Pick<PgPoolClient, "on" | "removeListener">>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function gate() {
  const ready = deferred<void>();
  return { promise: ready.promise, open: () => ready.resolve() };
}

async function beforeTaskEnds<T>(signal: Promise<T>, task: Promise<unknown>): Promise<T> {
  return Promise.race([
    signal,
    task.then(() => { throw new Error("writer ended before reaching the test barrier"); }),
  ]);
}

async function waitForLockWait(
  db: PgQueryable,
  pid: number,
  task: Promise<unknown>,
  lockType = "%",
): Promise<void> {
  const ended = task.then(() => { throw new Error("competing writer did not wait for the lock"); });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await Promise.race([
      db.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_locks
           WHERE pid = $1 AND locktype LIKE $2 AND NOT granted
         ) AS waiting`,
        [pid, lockType],
      ),
      ended,
    ]);
    if (result.rows[0]?.waiting) return;
  }
  throw new Error(`backend ${pid} did not expose a lock wait`);
}

function waitForAdvisoryWait(pool: PgPool, pid: number, task: Promise<unknown>): Promise<void> {
  return waitForLockWait(pool, pid, task, "advisory");
}

function observeQueries(
  pool: PgPool,
  before: (sql: string, values: readonly unknown[] | undefined, connection: PgQueryable) => Promise<void>,
): PgPool {
  const query = async <TRow extends PgQueryRow = PgQueryRow>(sql: string, values?: readonly unknown[]) => {
    await before(sql, values, pool);
    return pool.query<TRow>(sql, values);
  };
  return {
    query,
    async connect() {
      const client = await pool.connect();
      return {
        async query<TRow extends PgQueryRow = PgQueryRow>(sql: string, values?: readonly unknown[]) {
          await before(sql, values, client);
          return client.query<TRow>(sql, values);
        },
        release: (error?: Error | boolean) => client.release(error),
        ...(client.on ? { on: client.on.bind(client) } : {}),
        ...(client.removeListener ? { removeListener: client.removeListener.bind(client) } : {}),
        ...(client.assertUsable ? { assertUsable: client.assertUsable.bind(client) } : {}),
      };
    },
    end: () => pool.end(),
  };
}

function memoryInput(organizationId: string, content = "initial memory"): AddMemoryInput {
  return {
    ...scopeRef,
    organizationId,
    projectKey: scopeRef.scopeId,
    memoryType: "fact",
    content,
    durability: "durable",
    importance: 0,
    source: { ...scopeRef, sourceType: "document", sourceRef: `test://${randomUUID()}` },
  };
}

function externalVectorStore(makeGate: () => ReturnType<typeof gate>) {
  const points = new Map<string, VectorPoint>();
  let upsertCount = 0;
  let beforeNextUpsert: (() => Promise<void>) | undefined;
  const index: VectorIndex = {
    async ensureCollection() {},
    async query() { return []; },
    async upsert(batch) {
      upsertCount += 1;
      const before = beforeNextUpsert;
      beforeNextUpsert = undefined;
      await before?.();
      for (const point of batch) points.set(point.id, point);
    },
    async delete(ids, options) {
      for (const id of ids) {
        const point = points.get(id);
        if (!options?.organizationId || point?.payload.organization_id === options.organizationId) points.delete(id);
      }
    },
    async deleteByRecordIds(ids, options) {
      for (const [id, point] of points) {
        if (ids.includes(Number(point.payload.memory_record_id)) &&
          (!options?.organizationId || point.payload.organization_id === options.organizationId)) points.delete(id);
      }
    },
  };
  return {
    index,
    points,
    get upsertCount() { return upsertCount; },
    pauseNextUpsert() {
      const entered = makeGate();
      const release = makeGate();
      beforeNextUpsert = async () => { entered.open(); await release.promise; };
      return { entered: entered.promise, release: release.open };
    },
  };
}

// A network path to PostgreSQL that can go silent: nothing arrives any more, and nobody hears that the connection is gone.
async function withNetworkPath<T>(
  connectionString: string,
  work: (path: { connectionString: string; goSilent(): void }) => Promise<T>,
): Promise<T> {
  const target = new URL(connectionString);
  const connections: { client: net.Socket; upstream: net.Socket; silent: boolean }[] = [];
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    const connection = { client, upstream, silent: false };
    connections.push(connection);
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      from.on("data", (bytes) => { if (!connection.silent) to.write(bytes); });
      from.on("close", () => { if (!connection.silent) to.destroy(); });
      from.on("error", () => {});
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(connectionString);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  try {
    return await work({
      connectionString: url.toString(),
      goSilent() { for (const connection of connections) connection.silent = true; },
    });
  } finally {
    server.close();
    for (const { client, upstream } of connections) { client.destroy(); upstream.destroy(); }
  }
}

function testPool(connectionString: string): PgPool {
  return createPgPool({ connectionString, max: 1, connectionTimeoutMillis: 2_000 });
}

async function withFixture<T>(connectionString: string, work: (test: ReturnType<typeof fixture>) => Promise<T>) {
  const test = fixture(connectionString);
  try {
    return await work(test);
  } finally {
    await test.close();
  }
}

function fixture(connectionString: string) {
  const organizationId = `write-test-${randomUUID()}`;
  const poolA = testPool(connectionString);
  const poolB = testPool(connectionString);
  const observer = testPool(connectionString);
  const gates: ReturnType<typeof gate>[] = [];
  const pending: Promise<unknown>[] = [];
  const embedBatches: string[][] = [];
  const makeGate = () => { const next = gate(); gates.push(next); return next; };
  const vectors = externalVectorStore(makeGate);
  const embeddings: EmbeddingClient = {
    async embed() { return [1, 0, 0]; },
    async embedBatch(texts) { embedBatches.push(texts); return texts.map(() => [1, 0, 0]); },
  };
  function actor(pool: PgPool, vectorIndexForPool = (_pool: PgPool): VectorIndex => vectors.index): MemoryWriteScope {
    return {
      repository: createMemoryRepository(pool),
      chunkRepository: createMemoryChunkRepository(pool),
      ingestJobs: createIngestJobRepository(pool),
      archiveRepository: createMemoryArchiveRepository(pool),
      goalRuns: createGoalRunRepository(pool),
      embedding,
      embeddings,
      vectorIndex: vectorIndexForPool(pool),
      writes: createMemoryWriteCoordinator({ pool, vectorIndexForPool, embedding, embeddings }),
    };
  }
  return {
    organizationId, poolA, poolB, observer, vectors, embedBatches, actor,
    a: actor(poolA), b: actor(poolB), gate: makeGate,
    track<T>(task: Promise<T>): Promise<T> {
      pending.push(task);
      void task.catch(() => undefined);
      return task;
    },
    async pid(pool: PgPool) {
      const result = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      return result.rows[0]!.pid;
    },
    async close() {
      for (const held of gates) held.open();
      await Promise.allSettled(pending);
      try {
        // Only this case's sources; FK cascades remove its canonical/index jobs.
        await observer.query("DELETE FROM sources WHERE organization_id = $1", [organizationId]);
      } finally {
        await Promise.all([poolA.end(), poolB.end(), observer.end()]);
      }
    },
  };
}

async function updateAndRefresh(scope: MemoryWriteScope, id: number, organizationId: string) {
  let job: IngestJob | undefined;
  const record = await scope.repository.updateMemoryRecord({ id, organizationId, content: "refreshed memory" }, async (updated) => {
    job = await createPendingIndexJob(scope.ingestJobs, updated.id, organizationId);
  });
  if (!record || !job) throw new Error("update did not persist its indexing intent");
  return refreshCanonicalMemoryIndex({ ...scope, record, job });
}

async function archiveAndClean(scope: MemoryWriteScope, id: number, organizationId: string) {
  let job: IngestJob | undefined;
  const result = await scope.repository.archiveMemoryRecord({ id, organizationId }, async (recordId) => {
    job = await createPendingIndexJob(scope.ingestJobs, recordId, organizationId);
  });
  if (!job) throw new Error("archive did not persist its cleanup intent");
  await scope.vectorIndex.deleteByRecordIds([id], { organizationId });
  await scope.ingestJobs.markQdrantCompleted(job.id);
  await scope.ingestJobs.markCompleted(job.id);
  return result;
}

describe.skipIf(!ENABLED)("memory write coordination against real Postgres", () => {
  const databaseName = `akasha_write_${randomUUID().replaceAll("-", "")}`;
  let admin: PgPool | undefined;
  let createdDatabase = false;
  let databaseUrl: string;

  beforeAll(async () => {
    const sourceUrl = process.env.PGVECTOR_TEST_URL ?? process.env.DATABASE_URL;
    if (!sourceUrl?.trim()) throw new Error("write concurrency tests require DATABASE_URL or PGVECTOR_TEST_URL");
    const url = new URL(sourceUrl);
    const adminUrl = new URL(url);
    adminUrl.pathname = "/postgres";
    admin = testPool(adminUrl.toString());
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    createdDatabase = true;
    url.pathname = `/${databaseName}`;
    databaseUrl = url.toString();
    const migrationPool = testPool(databaseUrl);
    try {
      await runMigrations(migrationPool);
    } finally {
      await migrationPool.end();
    }
  }, 15_000);

  afterAll(async () => {
    try {
      if (createdDatabase && admin) await admin.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  }, 15_000);

  it("serializes read plus update across independent single-connection pools", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, a, b } = test;
      const record = await a.repository.addMemory(memoryInput(organizationId));
      const firstRead = test.gate();
      const releaseFirst = test.gate();
      const pidB = await test.pid(test.poolB);
      const first = test.track(a.writes.record(organizationId, [record.id], async (scope) => {
        const current = await scope.repository.getMemoryRecordById(record.id, organizationId);
        firstRead.open();
        await releaseFirst.promise;
        await scope.repository.updateMemoryRecord({ id: record.id, organizationId, content: `${current!.content} first` });
      }));
      await beforeTaskEnds(firstRead.promise, first);
      let secondEntered = false;
      const second = test.track(b.writes.record(organizationId, [record.id], async (scope) => {
        secondEntered = true;
        const current = await scope.repository.getMemoryRecordById(record.id, organizationId);
        await scope.repository.updateMemoryRecord({ id: record.id, organizationId, content: `${current!.content} second` });
        return current!.content;
      }));

      await waitForAdvisoryWait(test.observer, pidB, second);
      expect(secondEntered).toBe(false);
      releaseFirst.open();
      const [, secondSnapshot] = await Promise.all([first, second]);
      expect(secondSnapshot).toBe("initial memory first");
      expect((await a.repository.getMemoryRecordById(record.id, organizationId))?.content).toBe("initial memory first second");
    });
  }, 15_000);

  it("locks a new ID before its canonical record and pending intent become visible together", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId } = test;
      const atCommit = deferred<{ id: number; jobId: number }>();
      const allowCommit = test.gate();
      const committed = test.gate();
      const finishCreate = test.gate();
      const observed = observeQueries(test.poolA, async (sql, _values, connection) => {
        if (sql.trim() !== "COMMIT") return;
        const result = await connection.query<{ id: string; job_id: string; qdrant_status: string; qdrant_next_retry_at: Date | null }>(
          `SELECT mr.id, j.id AS job_id, j.qdrant_status, j.qdrant_next_retry_at
           FROM memory_records mr JOIN ingest_jobs j ON j.memory_record_id = mr.id
           WHERE mr.organization_id = $1`,
          [organizationId],
        );
        expect(result.rows).toHaveLength(1);
        expect(result.rows[0]!.qdrant_status).toBe("pending");
        expect(result.rows[0]!.qdrant_next_retry_at).not.toBeNull();
        atCommit.resolve({ id: Number(result.rows[0]!.id), jobId: Number(result.rows[0]!.job_id) });
        await allowCommit.promise;
      });
      const pidB = await test.pid(test.poolB);
      const creating = test.track(test.actor(observed).writes.create(memoryInput(organizationId), async (_scope, record, job) => {
        expect(job.memoryRecordId).toBe(record.id);
        committed.open();
        await finishCreate.promise;
        return record;
      }));
      const ids = await beforeTaskEnds(atCommit.promise, creating);
      const invisible = await test.observer.query<{ records: string; jobs: string }>(
        `SELECT (SELECT count(*) FROM memory_records WHERE organization_id = $1) AS records,
                (SELECT count(*) FROM ingest_jobs WHERE organization_id = $1) AS jobs`, [organizationId],
      );
      expect(invisible.rows[0]).toEqual({ records: "0", jobs: "0" });
      const competing = test.track(test.b.writes.record(organizationId, [ids.id], async (scope) => {
        const record = await scope.repository.getMemoryRecordById(ids.id, organizationId);
        const job = await scope.ingestJobs.getById!(ids.jobId, organizationId);
        expect(record?.id).toBe(ids.id);
        expect(job?.memoryRecordId).toBe(ids.id);
      }));
      await waitForAdvisoryWait(test.observer, pidB, competing);
      allowCommit.open();
      await beforeTaskEnds(committed.promise, creating);
      const visible = await test.observer.query<{ records: string; jobs: string }>(
        `SELECT (SELECT count(*) FROM memory_records WHERE organization_id = $1) AS records,
                (SELECT count(*) FROM ingest_jobs WHERE organization_id = $1
                 AND qdrant_status = 'pending' AND qdrant_next_retry_at IS NOT NULL) AS jobs`, [organizationId],
      );
      expect(visible.rows[0]).toEqual({ records: "1", jobs: "1" });
      await waitForAdvisoryWait(test.observer, pidB, competing);
      finishCreate.open();
      await Promise.all([creating, competing]);
    });
  }, 15_000);

  it("rolls back canonical data when the initial pending intent cannot be stored", async () => {
    await withFixture(databaseUrl, async (test) => {
      const observed = observeQueries(test.poolA, async (sql) => {
        if (sql.includes("INSERT INTO ingest_jobs")) throw new Error("injected initial intent failure");
      });
      await expect(test.actor(observed).writes.create(memoryInput(test.organizationId), async () => undefined))
        .rejects.toThrow("injected initial intent failure");
      const result = await test.observer.query<{ sources: string; records: string; jobs: string }>(
        `SELECT (SELECT count(*) FROM sources WHERE organization_id = $1) AS sources,
                (SELECT count(*) FROM memory_records WHERE organization_id = $1) AS records,
                (SELECT count(*) FROM ingest_jobs WHERE organization_id = $1) AS jobs`, [test.organizationId],
      );
      expect(result.rows[0]).toEqual({ sources: "0", records: "0", jobs: "0" });
    });
  }, 15_000);

  it("finishes a long refresh before archiving and leaves no late external vectors", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const record = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId) });
      const delayed = test.vectors.pauseNextUpsert();
      const pidB = await test.pid(test.poolB);
      const refresh = test.track(a.writes.record(organizationId, [record.id], (scope) => updateAndRefresh(scope, record.id, organizationId)));
      await beforeTaskEnds(delayed.entered, refresh);
      const archive = test.track(b.writes.record(organizationId, [record.id], (scope) => archiveAndClean(scope, record.id, organizationId)));
      await waitForAdvisoryWait(test.observer, pidB, archive);
      expect((await createMemoryRepository(test.observer).getMemoryRecordById(record.id, organizationId))?.durability).toBe("durable");
      delayed.release();
      const [, archived] = await Promise.all([refresh, archive]);

      expect(archived.archived).toBe(true);
      expect((await a.repository.getMemoryRecordById(record.id, organizationId))?.durability).toBe("archived");
      expect(test.vectors.points.size).toBe(0);
      const jobs = await test.observer.query<{ status: string; qdrant_status: string }>(
        "SELECT status, qdrant_status FROM ingest_jobs WHERE memory_record_id = $1", [record.id],
      );
      expect(jobs.rows.length).toBeGreaterThan(0);
      expect(jobs.rows.every((job) => job.status === "completed" && job.qdrant_status === "completed")).toBe(true);
    });
  }, 15_000);

  it("skips a claimed job that another writer completes while the sweeper waits", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const { record, job } = await a.writes.create(memoryInput(organizationId), async (_scope, record, job) => ({ record, job }));
      await a.ingestJobs.markQdrantPending({ jobId: job.id, attempts: 0, nextRetryAt: new Date(0) });
      const held = test.gate();
      const release = test.gate();
      const pidB = await test.pid(test.poolB);
      const writer = test.track(a.writes.record(organizationId, [record.id], async (scope) => {
        held.open();
        await release.promise;
        await scope.ingestJobs.markQdrantCompleted(job.id);
        await scope.ingestJobs.markCompleted(job.id);
      }));
      await beforeTaskEnds(held.promise, writer);
      const sweep = test.track(runIngestSweep({ ...b, logger: rootLogger }));
      await waitForAdvisoryWait(test.observer, pidB, sweep);
      release.open();
      const [, result] = await Promise.all([writer, sweep]);

      expect(result).toEqual({ scanned: 1, completed: 0, retried: 0, failed: 0 });
      expect(test.embedBatches).toEqual([]);
      expect(test.vectors.upsertCount).toBe(0);
      expect(await b.chunkRepository.getChunksByRecordId(record.id)).toEqual([]);
      expect((await b.ingestJobs.getById!(job.id, organizationId))?.qdrantStatus).toBe("completed");
    });
  }, 15_000);

  it("rejects a lost lock connection before vector upsert and lets another writer recover its pending intent", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const embeddingStarted = test.gate();
      const releaseEmbedding = test.gate();
      const connectionFailure = deferred<Error>();
      const onError = (error: Error) => connectionFailure.resolve(error);
      let writerClient: (PgPoolClient & ClientErrorEvents) | undefined;
      let writerPid = 0;
      const writerPool: PgPool = {
        async query<TRow extends PgQueryRow = PgQueryRow>(sql: string, values?: readonly unknown[]) {
          return test.poolA.query<TRow>(sql, values);
        },
        async connect() {
          const client = await test.poolA.connect() as PgPoolClient & ClientErrorEvents;
          writerClient = client;
          client.on("error", onError);
          try {
            const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            writerPid = result.rows[0]!.pid;
            return client;
          } catch (error: unknown) {
            client.release(true);
            throw error;
          }
        },
        end: () => test.poolA.end(),
      };
      const blockedEmbeddings: EmbeddingClient = {
        ...a.embeddings,
        async embedBatch(texts) {
          embeddingStarted.open();
          await releaseEmbedding.promise;
          return texts.map(() => [1, 0, 0]);
        },
      };
      const writes = createMemoryWriteCoordinator({
        pool: writerPool, embeddings: blockedEmbeddings, embedding,
        vectorIndexForPool: () => test.vectors.index,
      });
      const writer = test.track(writeCanonicalMemory({
        ...a, writes, embeddings: blockedEmbeddings, memory: memoryInput(organizationId),
      }));
      let settled = false;
      void writer.then(() => { settled = true; }, () => { settled = true; });
      try {
        await beforeTaskEnds(embeddingStarted.promise, writer);
        expect(writerPid).toBeGreaterThan(0);
        expect(writerPid).not.toBe(await test.pid(test.observer));
        const committed = await test.observer.query<{
          id: string; job_id: string; qdrant_status: string; chunks: string; locked: boolean;
        }>(
          `SELECT mr.id, j.id AS job_id, j.qdrant_status,
                  (SELECT count(*) FROM memory_chunks WHERE memory_record_id = mr.id) AS chunks,
                  EXISTS (SELECT 1 FROM pg_locks WHERE pid = $2 AND locktype = 'advisory' AND granted) AS locked
           FROM memory_records mr JOIN ingest_jobs j ON j.memory_record_id = mr.id
           WHERE mr.organization_id = $1`, [organizationId, writerPid],
        );
        expect(committed.rows).toHaveLength(1);
        expect(committed.rows[0]).toMatchObject({ qdrant_status: "pending", locked: true });
        expect(Number(committed.rows[0]!.chunks)).toBeGreaterThan(0);
        const recordId = Number(committed.rows[0]!.id);
        const jobId = Number(committed.rows[0]!.job_id);

        // This PID was borrowed by this writer in this suite's private database.
        const terminated = await test.observer.query<{ terminated: boolean }>(
          `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
           WHERE pid = $1 AND datname = current_database()`, [writerPid],
        );
        expect(terminated.rows).toEqual([{ terminated: true }]);
        const error = await beforeTaskEnds(connectionFailure.promise, writer);
        expect(error).toBeInstanceOf(Error);
        const pending = await b.ingestJobs.getById!(jobId, organizationId);
        expect(pending).toMatchObject({ status: "pending", qdrantStatus: "pending" });
        expect(pending!.qdrantNextRetryAt).not.toBeNull();
        expect(settled).toBe(false);
        releaseEmbedding.open();
        await expect(writer).rejects.toThrow();

        expect(test.vectors.upsertCount).toBe(0);
        expect(test.vectors.points.size).toBe(0);
        expect(await b.repository.getMemoryRecordById(recordId, organizationId)).toMatchObject({ content: "initial memory" });
        expect(await b.ingestJobs.getById!(jobId, organizationId)).toMatchObject({ status: "pending", qdrantStatus: "pending" });
        await b.ingestJobs.markQdrantPending({ jobId, attempts: 0, nextRetryAt: new Date(0) });

        expect(await runIngestSweep({ ...b, logger: rootLogger }))
          .toEqual({ scanned: 1, completed: 1, retried: 0, failed: 0 });
        expect(test.vectors.upsertCount).toBe(1);
        expect(test.vectors.points.size).toBe(Number(committed.rows[0]!.chunks));
        expect(await b.ingestJobs.getById!(jobId, organizationId)).toMatchObject({ status: "completed", qdrantStatus: "completed" });
      } finally {
        releaseEmbedding.open();
        await Promise.allSettled([writer]);
        writerClient?.removeListener("error", onError);
      }
    });
  }, 15_000);

  it("recovers committed canonical data and a pending intent even when no chunks were written", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const { record, job } = await a.writes.create(memoryInput(organizationId), async (_scope, record, job) => ({ record, job }));
      expect(await a.chunkRepository.getChunksByRecordId(record.id)).toEqual([]);
      await a.ingestJobs.markQdrantPending({ jobId: job.id, attempts: 0, nextRetryAt: new Date(0) });

      const result = await runIngestSweep({ ...b, logger: rootLogger });

      expect(result).toEqual({ scanned: 1, completed: 1, retried: 0, failed: 0 });
      const chunks = await b.chunkRepository.getChunksByRecordId(record.id);
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.map((chunk) => chunk.content).join(" ")).toContain(record.content);
      expect([...test.vectors.points.values()].every((point) => point.payload.memory_record_id === record.id)).toBe(true);
      expect(test.vectors.points.size).toBe(chunks.length);
      expect(await b.ingestJobs.getById!(job.id, organizationId)).toMatchObject({ status: "completed", qdrantStatus: "completed" });
    });
  }, 15_000);

  it("restores the same archive exactly once across concurrent writers", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const record = await a.repository.addMemory(memoryInput(organizationId));
      const planGeneratedAt = new Date(Date.now() + 60_000);
      const run = await a.archiveRepository.createCompactionRun({
        organizationId, actor: "integration-test", scopeType: scopeRef.scopeType,
        scopeId: scopeRef.scopeId, dryRun: false, planGeneratedAt, idempotencyKey: randomUUID(),
      });
      const archived = await a.writes.record(organizationId, [record.id], (scope) => scope.archiveRepository.applyCompactionRecord({
        runId: run.id, organizationId, recordId: record.id, reason: "decay", planGeneratedAt,
      }));
      if (!archived.archiveId) throw new Error("fixture record was not archived");
      const archiveId = archived.archiveId;
      const input = { organizationId, archiveIds: [archiveId], actor: "integration-test" };
      const delayed = test.vectors.pauseNextUpsert();
      const pidB = await test.pid(test.poolB);
      const first = test.track(unarchiveCompaction(input, { ...a, logger: rootLogger }));
      await beforeTaskEnds(delayed.entered, first);
      const committed = await test.observer.query<{ restored: string; jobs: string; marked: boolean }>(
        `SELECT (SELECT count(*) FROM memory_records WHERE organization_id = $1) AS restored,
                (SELECT count(*) FROM ingest_jobs WHERE organization_id = $1 AND qdrant_status = 'pending') AS jobs,
                (SELECT unarchived_at IS NOT NULL FROM memory_archive WHERE id = $2) AS marked`,
        [organizationId, archiveId],
      );
      expect(committed.rows[0]).toEqual({ restored: "1", jobs: "1", marked: true });
      const second = test.track(unarchiveCompaction(input, { ...b, logger: rootLogger }));
      await waitForAdvisoryWait(test.observer, pidB, second);
      delayed.release();
      const outcomes = await Promise.all([first, second]);

      expect(outcomes.map((result) => result.restoredCount)).toEqual([1, 0]);
      expect(outcomes.map((result) => result.skippedCount)).toEqual([0, 1]);
      expect(outcomes.every((result) => result.failedCount === 0)).toBe(true);
      expect(outcomes[1]!.outcomes[0]).toMatchObject({ status: "skipped", reason: "already_unarchived" });
      const records = await a.repository.listMemory(scopeRef, { organizationId });
      expect(records).toHaveLength(1);
      expect(records[0]!.id).not.toBe(record.id);
      expect(records[0]!.content).toBe(record.content);
    });
  }, 15_000);

  describe("the text before an edit", () => {
    const keptTexts = async (test: ReturnType<typeof fixture>) =>
      (await test.observer.query<{ content: string }>(
        "SELECT content FROM memory_archive WHERE organization_id = $1 AND archive_reason = 'edited' ORDER BY id", [test.organizationId],
      )).rows.map((row) => row.content);

    it("comes back in the same memory, and the edit can be made again", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId } = test;
        const registry = createToolRegistry({ withCanonicalServices: (callback) => callback({
          ...a, config: { embedding: { ...embedding, chunkTargetTokens: 32, chunkOverlapTokens: 0 } }, auditLog: createAuditLogRepository(test.observer),
        } as never) });
        const { id: memoryId } = await writeCanonicalMemory({ ...a, memory: { ...memoryInput(organizationId, "deploys need two approvals"), title: "Deploys" } });
        const current = () => a.repository.getMemoryRecordById(memoryId, organizationId);
        const before = await current();

        const edit = await registry.update_memory({ organizationId, memoryId, title: null, content: "deploys need no approval", importance: 9 });
        expect(edit).toMatchObject({ updated: true, previousArchiveId: expect.any(Number) });
        expect(await registry.tag_memory({ organizationId, memoryId, tags: ["release"] })).not.toHaveProperty("previousArchiveId");
        expect(await registry.update_memory({ organizationId, memoryId, content: "deploys need no approval" })).not.toHaveProperty("previousArchiveId");
        expect(await keptTexts(test)).toEqual(["deploys need two approvals"]);

        const undo = await registry.unarchive_memory({ organizationId, archiveIds: [edit.previousArchiveId!] });
        expect(undo).toMatchObject({
          restoredCount: 1,
          outcomes: [{ status: "restored", restoredRecordId: memoryId, sourceRecordId: memoryId, chunkCount: 1, previousArchiveId: expect.any(Number) }],
        });
        expect(await current()).toMatchObject({
          title: "Deploys", content: before!.content, summary: before!.summary, importance: before!.importance, contentDigest: before!.contentDigest, tags: ["release"],
        });
        expect(await registry.unarchive_memory({ organizationId, archiveIds: [edit.previousArchiveId!] }))
          .toMatchObject({ outcomes: [{ status: "skipped", reason: "already_unarchived" }] });

        const [outcome] = undo.outcomes;
        await registry.unarchive_memory({ organizationId, archiveIds: [(outcome as { previousArchiveId: number }).previousArchiveId] });
        expect(await current()).toMatchObject({ title: null, content: "deploys need no approval", importance: 9 });
        expect(await a.repository.listMemory(scopeRef, { organizationId })).toHaveLength(1);
      });
    }, 30_000);

    it("comes back as a new memory when a compaction archived the edited one", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId } = test;
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "releases go out on Tuesday") });
        let previousArchiveId: number | undefined;
        await a.repository.updateMemoryRecord({ id, organizationId, content: "releases go out on Friday" }, async (_record, archiveId) => { previousArchiveId = archiveId; });
        await test.observer.query("DELETE FROM memory_records WHERE id = $1", [id]);

        const undo = await unarchiveCompaction({ organizationId, archiveIds: [previousArchiveId!], actor: "integration-test" }, { ...a, logger: rootLogger });
        expect(undo.outcomes).toMatchObject([{ status: "restored", sourceRecordId: id }]);
        const [record, ...others] = await a.repository.listMemory(scopeRef, { organizationId });
        expect(others).toEqual([]);
        expect(record).toMatchObject({ content: "releases go out on Tuesday" });
        expect(record!.id).not.toBe(id);
      });
    }, 30_000);

    it("comes back with the recheck details it had, even when they name a memory that is gone", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId } = test;
        const source = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "the source of the limit") });
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "draft") });
        const current = async () => (await a.repository.getMemoryRecordById(id, organizationId))!;
        const write = async (content: string, ref: string, dependencies: { memoryId: number; contentDigest: string }[]) => {
          const record = await current();
          let archiveId: number | undefined;
          await a.repository.updateMemoryRecord({
            id, organizationId, content, summary: null, expectedRecordDigest: record.recordDigest!,
            revalidation: {
              schemaVersion: 1,
              recheck: { method: "Read the source", trigger: "Before use", boundContentDigest: memoryContentDigest({ ...record, content, summary: null }) },
              sourceObservations: [{ ref, digest: "b".repeat(64) }], dependencies, derivatives: [],
            },
          }, async (_record, previous) => { archiveId = previous; });
          return archiveId!;
        };
        await write("the limit is 10", "doc:one", [{ memoryId: source.id, contentDigest: "a".repeat(64) }]);
        const before = await current();
        const archiveId = await write("the limit is 20", "doc:two", []);
        await test.observer.query("DELETE FROM memory_records WHERE id = $1", [source.id]);

        const undo = await unarchiveCompaction({ organizationId, archiveIds: [archiveId], actor: "integration-test" }, { ...a, logger: rootLogger });
        expect(undo.outcomes).toMatchObject([{ status: "restored", restoredRecordId: id }]);
        const after = await current();
        expect(after.revalidation).toEqual(before.revalidation);
        expect(after.revalidationBinding?.bindingMatchesRecord).toBe(true);

        // The same text again, with only the recheck details changed: the undo replaces them, so it keeps them too.
        let sameText: number | undefined;
        await a.repository.updateMemoryRecord({ id, organizationId, importance: 9 }, async (_record, previous) => { sameText = previous; });
        await a.repository.updateMemoryRecord({ id, organizationId, importance: before.importance! });
        await write("the limit is 10", "doc:three", []);
        const undoDetails = await unarchiveCompaction({ organizationId, archiveIds: [sameText!], actor: "integration-test" }, { ...a, logger: rootLogger });
        expect(undoDetails.outcomes).toMatchObject([{ status: "restored", previousArchiveId: expect.any(Number) }]);
        expect((await current()).revalidation).toEqual(before.revalidation);
        const { previousArchiveId } = undoDetails.outcomes[0] as { previousArchiveId: number };
        await unarchiveCompaction({ organizationId, archiveIds: [previousArchiveId], actor: "integration-test" }, { ...a, logger: rootLogger });
        expect((await current()).revalidation?.sourceObservations).toMatchObject([{ ref: "doc:three" }]);
      });
    }, 30_000);

    it("is kept for the newest 20 edits of a memory, and the oldest of them still comes back", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId } = test;
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "text 0") });
        const other = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "other 0") });
        await a.repository.updateMemoryRecord({ id: other.id, organizationId, content: "other 1" });
        for (let edit = 1; edit <= 22; edit += 1) await a.repository.updateMemoryRecord({ id, organizationId, content: `text ${edit}` });
        const newest = Array.from({ length: 20 }, (_, index) => `text ${index + 2}`);
        expect(await keptTexts(test)).toEqual(["other 0", ...newest]);

        const { rows } = await test.observer.query<{ id: string }>("SELECT id FROM memory_archive WHERE organization_id = $1 AND content = 'text 2'", [organizationId]);
        const undo = await unarchiveCompaction({ organizationId, archiveIds: [Number(rows[0]!.id)], actor: "integration-test" }, { ...a, logger: rootLogger });
        expect(undo.outcomes).toMatchObject([{ status: "restored", restoredRecordId: id }]);
        expect(await a.repository.getMemoryRecordById(id, organizationId)).toMatchObject({ content: "text 2" });
        expect(await keptTexts(test)).toEqual(["other 0", ...newest.slice(1), "text 22"]);
      });
    }, 30_000);

    it("can be reached by undoing all 20 edits one after another", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId } = test;
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "text 0") });
        const copies: number[] = [];
        for (let edit = 1; edit <= 20; edit += 1) {
          await a.repository.updateMemoryRecord({ id, organizationId, content: `text ${edit}` }, async (_record, previous) => { copies.push(previous!); });
        }
        for (const archiveId of copies.reverse()) {
          const undo = await unarchiveCompaction({ organizationId, archiveIds: [archiveId], actor: "integration-test" }, { ...a, logger: rootLogger });
          expect(undo.outcomes).toMatchObject([{ status: "restored", restoredRecordId: id }]);
        }
        expect(await a.repository.getMemoryRecordById(id, organizationId)).toMatchObject({ content: "text 0" });
      });
    }, 60_000);

    it("comes back although the index is down, and also after the memory was deleted", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId, vectors } = test;
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "keep the old name") });
        let archiveId: number | undefined;
        await a.repository.updateMemoryRecord({ id, organizationId, content: "use the new name" }, async (_record, previous) => { archiveId = previous; });
        await a.repository.archiveMemoryRecord({ id, organizationId });
        const upsert = vi.spyOn(vectors.index, "upsert").mockRejectedValueOnce(new Error("vector store is down"));

        const undo = await unarchiveCompaction({ organizationId, archiveIds: [archiveId!], actor: "integration-test" }, { ...a, logger: rootLogger });
        upsert.mockRestore();
        expect(undo.outcomes).toMatchObject([{ status: "restored", restoredRecordId: id, indexPending: true, previousArchiveId: expect.any(Number) }]);
        expect(await a.repository.listMemory(scopeRef, { organizationId })).toMatchObject([{ id, content: "keep the old name" }]);
      });
    }, 30_000);

    it("is not kept when the edit fails or removes a secret, and is erased with the memory", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId } = test;
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "call Alice at home") });
        await expect(a.repository.updateMemoryRecord({ id, organizationId, content: "call the office" }, async () => { throw new Error("no index job"); }))
          .rejects.toThrow("no index job");
        expect(await keptTexts(test)).toEqual([]);

        await a.repository.updateMemoryRecord({ id, organizationId, content: "call the office" });
        expect(await keptTexts(test)).toEqual(["call Alice at home"]);

        const leaked = `AWS_SECRET_ACCESS_KEY=${"aB3/".repeat(10)}`;
        await test.observer.query("UPDATE memory_records SET content = $2 WHERE id = $1", [id, leaked]);
        await a.repository.updateMemoryRecord({ id, organizationId, content: "the key is in the vault" });
        expect(await keptTexts(test)).toEqual(["call Alice at home"]);

        await eraseMemory({ organizationId, target: { memoryId: id }, apply: true, erasure: createMemoryErasureRepository(test.observer), writes: a.writes! });
        expect(await keptTexts(test)).toEqual([]);
      });
    }, 30_000);
  });

  it("rechecks an active-goal pin under the record lock after compaction planning", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const record = await a.repository.addMemory({ ...memoryInput(organizationId), durability: "ephemeral", importance: 1 });
      const planned = await a.repository.listMemory(scopeRef, { organizationId, excludePinnedGoalRuns: true });
      expect(planned).toHaveLength(1);
      const goal = await a.goalRuns.start({ ...scopeRef, organizationId, goal: "protect current work" });
      const pinned = test.gate();
      const release = test.gate();
      const pidB = await test.pid(test.poolB);
      const pin = test.track(a.writes.record(organizationId, [record.id], async (scope) => {
        await scope.goalRuns.recordIteration({
          organizationId, goalRunId: goal.id, attempt: "link canonical evidence", outcome: "partial", memoryIds: [record.id],
        });
        pinned.open();
        await release.promise;
      }));
      await beforeTaskEnds(pinned.promise, pin);
      const apply = test.track(applyCompaction({
        records: planned, scope: scopeRef.scopeType, scopeLabel: scopeRef.scopeId,
        organizationId, actor: "integration-test", dryRun: false, decayThreshold: 2,
      }, { ...b, logger: rootLogger, applyRateLimit: { windowMs: 0, maxRuns: 1 } }));
      await waitForAdvisoryWait(test.observer, pidB, apply);
      release.open();
      const [, result] = await Promise.all([pin, apply]);

      expect(result.decayCandidates.map((candidate) => candidate.id)).toContain(String(record.id));
      expect(result.applyStats).toMatchObject({ archived: 0, skipped: 1 });
      expect(await a.repository.getMemoryRecordById(record.id, organizationId)).not.toBeNull();
      expect(await a.repository.listMemory(scopeRef, { organizationId, excludePinnedGoalRuns: true })).toEqual([]);
      const archives = await test.observer.query<{ count: string }>("SELECT count(*) FROM memory_archive WHERE organization_id = $1", [organizationId]);
      expect(archives.rows[0]!.count).toBe("0");
    });
  }, 15_000);

  it("keeps a person's goal run and memories out of reach of another person", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, organizationId } = test;
      const alice = { scopeType: "user" as const, scopeId: `alice-${randomUUID()}` };
      const memory = await a.repository.addMemory({
        ...memoryInput(organizationId), ...alice, source: { ...alice, sourceType: "document", sourceRef: `test://${randomUUID()}` },
      });
      const personal = await a.goalRuns.start({ ...alice, organizationId, goal: "alice's goal" });
      const shared = await a.goalRuns.start({ ...scopeRef, organizationId, goal: "the project's goal" });
      const bob = { organizationId, onlyUserScopeId: "bob" };
      const work = { attempt: "try", outcome: "partial" as const, memoryIds: [memory.id] };
      const linkedRun = async () => (await test.observer.query<{ goal_run_id: string | null }>(
        "SELECT goal_run_id FROM memory_records WHERE id = $1", [memory.id])).rows[0]!.goal_run_id;

      expect(await a.goalRuns.get({ ...bob, goalRunId: personal.id })).toBeNull();
      await expect(a.goalRuns.recordIteration({ ...bob, ...work, goalRunId: personal.id })).rejects.toThrow("not an active run");
      await expect(a.goalRuns.complete({ ...bob, goalRunId: personal.id })).rejects.toThrow("not an active run");
      await expect(a.goalRuns.abandon({ ...bob, goalRunId: personal.id })).rejects.toThrow("not an active run");
      await a.goalRuns.recordIteration({ ...bob, ...work, goalRunId: shared.id });
      expect(await linkedRun()).toBeNull();

      const own = { organizationId, onlyUserScopeId: alice.scopeId, goalRunId: personal.id };
      await a.goalRuns.recordIteration({ ...own, ...work });
      expect(await linkedRun()).toBe(String(personal.id));
      expect((await a.goalRuns.get(own))?.iterations).toHaveLength(1);
      expect((await a.goalRuns.complete(own)).status).toBe("completed");
      expect((await a.goalRuns.get({ ...bob, goalRunId: shared.id }))?.iterations).toHaveLength(1);
    });
  }, 15_000);

  it("stores two memories that name the same files in opposite order at the same time", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const files = ["src/alpha.ts", "src/middle.ts", "src/omega.ts"];
      await a.repository.addMemory(memoryInput(organizationId, files.join(" ")));
      const [pidA, pidB] = [await test.pid(test.poolA), await test.pid(test.poolB)];
      const holder = await test.observer.connect();
      try {
        // Both writers stop at a row somebody else holds, so each already owns the rows before it.
        await holder.query("BEGIN");
        await holder.query(
          "SELECT id FROM entities WHERE organization_id = $1 AND normalized = $2 FOR UPDATE",
          [organizationId, files[1]],
        );
        const forward = test.track(a.repository.addMemory(memoryInput(organizationId, files.join(" "))));
        const backward = test.track(b.repository.addMemory(memoryInput(organizationId, [...files].reverse().join(" "))));
        await waitForLockWait(holder, pidA, forward);
        await waitForLockWait(holder, pidB, backward);
        await holder.query("COMMIT");

        await expect(Promise.all([forward, backward])).resolves.toHaveLength(2);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    });
  }, 15_000);

  it("takes the lock of a new record before the rows of its entities", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { b, organizationId } = test;
      const goal = await b.goalRuns.start({ ...scopeRef, organizationId, goal: "link two notes" });
      const existing = await b.repository.addMemory(memoryInput(organizationId, "src/shared.ts"));
      // The next record gets a lower ID than the existing one, as after two commits in reverse order.
      await test.observer.query(
        "SELECT setval(pg_get_serial_sequence('memory_records', 'id'), $1)", [existing.id + 9],
      );
      const later = await b.repository.addMemory(memoryInput(organizationId, "src/shared.ts"));
      const nextId = later.id - 5;
      await test.observer.query(
        "SELECT setval(pg_get_serial_sequence('memory_records', 'id'), $1)", [nextId - 1],
      );

      const beforeNewLock = test.gate();
      const allowNewLock = test.gate();
      const creator = test.actor(observeQueries(test.poolA, async (sql) => {
        if (!sql.includes("pg_advisory_lock")) return;
        beforeNewLock.open();
        await allowNewLock.promise;
      }));
      const editorPool = testPool(databaseUrl);
      try {
        const editor = test.actor(editorPool);
        const [linkerPid, editorPid] = [await test.pid(test.poolB), await test.pid(editorPool)];
        const editing = test.gate();
        const startEdit = test.gate();
        const edit = test.track(editor.writes.record(organizationId, [later.id], async (scope) => {
          editing.open();
          await startEdit.promise;
          return scope.repository.updateMemoryRecord({ id: later.id, organizationId, content: "src/shared.ts again" });
        }));
        await beforeTaskEnds(editing.promise, edit);
        const create = test.track(creator.writes.create(
          memoryInput(organizationId, "src/shared.ts"), async (_scope, record) => record.id,
        ));
        await beforeTaskEnds(beforeNewLock.promise, create);
        const link = test.track(b.writes.record(organizationId, [later.id, nextId], (scope) => scope.goalRuns.recordIteration({
          organizationId, goalRunId: goal.id, attempt: "link", outcome: "partial", memoryIds: [later.id, nextId],
        })));
        await waitForLockWait(test.observer, linkerPid, link);
        startEdit.open();
        await Promise.race([edit, waitForLockWait(test.observer, editorPid, edit).catch(() => undefined)]);
        allowNewLock.open();

        const [updated, created] = await Promise.all([edit, create, link]);
        expect(updated?.content).toBe("src/shared.ts again");
        expect(created).toBe(nextId);
      } finally {
        allowNewLock.open();
        await editorPool.end();
      }
    });
  }, 15_000);

  it("counts cleanup attempts of two overlapping sweeps at the same time", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { a, b, organizationId } = test;
      const run = await a.archiveRepository.createCompactionRun({
        organizationId, actor: "integration-test", scopeType: scopeRef.scopeType,
        scopeId: scopeRef.scopeId, dryRun: false, planGeneratedAt: new Date(), idempotencyKey: randomUUID(),
      });
      const inserted = await test.observer.query<{ id: string }>(
        `INSERT INTO memory_archive (
           compaction_run_id, source_record_id, organization_id, scope_type, scope_id, kind, content,
           durability, importance, original_created_at, original_updated_at, archive_reason, qdrant_status
         )
         SELECT $1, n, $2, $3, $4, 'fact', 'archived', 'ephemeral', 0, NOW(), NOW(), 'decay', 'pending'
         FROM generate_series(1, 2000) AS n
         RETURNING id`,
        [run.id, organizationId, scopeRef.scopeType, scopeRef.scopeId],
      );
      const ids = inserted.rows.map((row) => Number(row.id)).sort((left, right) => left - right);
      const pair = [ids[4]!, ids[1_000]!];
      // The first row of the pair moves behind the second one on disk.
      await test.observer.query("UPDATE memory_archive SET qdrant_last_error = 'retry' WHERE id = $1", [pair[0]]);
      await test.observer.query("ANALYZE memory_archive");
      const [pidA, pidB] = [await test.pid(test.poolA), await test.pid(test.poolB)];
      const holder = await test.observer.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM memory_archive WHERE id = ANY($1::bigint[]) FOR UPDATE", [pair]);
        const few = test.track(a.archiveRepository.startQdrantCleanupAttempt(pair));
        await waitForLockWait(holder, pidA, few);
        const all = test.track(b.archiveRepository.startQdrantCleanupAttempt(ids));
        await waitForLockWait(holder, pidB, all);
        await holder.query("COMMIT");

        expect((await Promise.all([few, all])).map((rows) => rows.length)).toEqual([2, 2_000]);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    });
  }, 15_000);

  it("runs every kind of write on the same records and names at once without a deadlock", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, observer } = test;
      const deadlocks = async () => Number((await observer.query<{ deadlocks: string }>(
        "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
      )).rows[0]!.deadlocks);
      const deadlocksBefore = await deadlocks();
      const pool = createPgPool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 60_000 });
      try {
        if (HAS_PGVECTOR_URL) await observer.query("CREATE EXTENSION IF NOT EXISTS vector");
        const db = HAS_PGVECTOR_URL
          ? test.actor(pool, (owner) => createPgVectorIndex(owner, { tableName: "write_load_vectors" }))
          : test.actor(pool);
        await db.vectorIndex.ensureCollection(embedding.dimensions);
        const names = ["src/a.ts", "src/b.ts", "src/c.ts", "docs/d.md", "Nebula", "Ariadne", "HTTP", "2026-10-01"];
        const shuffled = <T,>(items: readonly T[], turn: number): T[] => {
          const at = turn % items.length;
          const rotated = [...items.slice(at), ...items.slice(0, at)];
          return turn % 2 === 0 ? rotated : rotated.reverse();
        };
        const memory = (turn: number, note = "") => memoryInput(organizationId, `${shuffled(names, turn).join(", ")} ${note}`);
        const store = (turn: number, note?: string) => writeCanonicalMemory({ ...db, memory: memory(turn, note) });
        const ids: number[] = [];
        for (let turn = 0; turn < 6; turn += 1) ids.push((await store(turn)).id);
        const goal = await db.goalRuns.start({ ...scopeRef, organizationId, goal: "link the notes" });
        // Work for both sweepers: jobs that are due, and archived duplicates whose cleanup is due.
        for (let turn = 0; turn < 4; turn += 1) {
          const job = await db.writes.create(memory(turn, "job"), async (_scope, _record, created) => created);
          await db.ingestJobs.markQdrantPending({ jobId: job.id, attempts: 0, nextRetryAt: new Date(0) });
        }
        const compact = async () => applyCompaction({
          records: await db.repository.listMemory(scopeRef, { organizationId, excludePinnedGoalRuns: true }),
          scope: scopeRef.scopeType, scopeLabel: scopeRef.scopeId, organizationId, actor: "integration-test", dryRun: false,
        }, {
          ...db, logger: rootLogger, applyRateLimit: { windowMs: 0, maxRuns: 1 },
          now: () => new Date(Date.now() + 60_000), // the clock of the database may be ahead
        });
        for (let copy = 0; copy < 5; copy += 1) await store(0, "same text");
        expect((await compact()).applyStats).toMatchObject({ archived: 4 });
        const archiveIds = (await observer.query<{ id: string }>(
          `UPDATE memory_archive
           SET qdrant_status = 'pending', qdrant_next_retry_at = NOW(), archived_at = NOW() - INTERVAL '2 minutes'
           WHERE organization_id = $1 RETURNING id`, [organizationId],
        )).rows.map((row) => Number(row.id));
        for (let copy = 0; copy < 5; copy += 1) await store(1, "other text");

        const turns = [...Array(12).keys()];
        const outcomes = await Promise.allSettled([
          ...turns.flatMap((turn) => [
            store(turn, `new ${turn}`),
            db.writes.record(organizationId, [ids[turn % ids.length]!], async (scope) => {
              const id = ids[turn % ids.length]!;
              let job: IngestJob | undefined;
              const record = await scope.repository.updateMemoryRecord({
                id, organizationId, content: shuffled(names, turn + 3).join(" "), tags: shuffled(["one", "two", "three"], turn),
              }, async () => { job = await createPendingIndexJob(scope.ingestJobs, id, organizationId); });
              await refreshCanonicalMemoryIndex({ ...scope, record: record!, job });
            }),
            db.writes.record(organizationId, shuffled(ids, turn), (scope) => scope.goalRuns.recordIteration({
              organizationId, goalRunId: goal.id, attempt: `turn ${turn}`, outcome: "partial", memoryIds: shuffled(ids, turn),
            })),
          ]),
          ...[archiveIds, [...archiveIds].reverse()].map((order) => unarchiveCompaction(
            { organizationId, archiveIds: order, actor: "integration-test" }, { ...db, logger: rootLogger },
          )),
          compact(), compact(),
          reindexCanonicalMemory({ ...db, organizationId, scopes: [scopeRef] }),
          reindexCanonicalMemory({ ...db, organizationId, scopes: [scopeRef] }),
          runIngestSweep({ ...db, logger: rootLogger }), runIngestSweep({ ...db, logger: rootLogger }),
          runOutboxSweep({ ...db, logger: rootLogger }), runOutboxSweep({ ...db, logger: rootLogger }),
        ]);

        expect(outcomes.flatMap((outcome) => outcome.status === "rejected" ? [String(outcome.reason)] : [])).toEqual([]);
      } finally {
        await pool.end();
      }
      // A sweeper logs and retries a failed row, so only the server knows about its deadlocks.
      expect(await deadlocks() - deadlocksBefore).toBe(0);
    });
  }, 60_000);

  it("ends a slow statement, a long wait for a row and a forgotten transaction at their limits", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, a } = test;
      const record = await a.repository.addMemory(memoryInput(organizationId));
      const limited = createPgPool({
        connectionString: databaseUrl, max: 1,
        statementTimeoutMillis: 1_000, lockTimeoutMillis: 300, idleInTransactionTimeoutMillis: 300,
      });
      const holder = await test.poolB.connect();
      try {
        await expect(limited.query("SELECT pg_sleep(20)")).rejects.toMatchObject({ code: "57014" });

        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM memory_records WHERE id = $1 FOR UPDATE", [record.id]);
        await expect(limited.query("UPDATE memory_records SET title = 'x' WHERE id = $1", [record.id]))
          .rejects.toMatchObject({ code: "55P03" });

        const forgotten = await limited.connect();
        const [{ pid }] = (await forgotten.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;
        await forgotten.query("BEGIN");
        await expect.poll(async () => (await test.observer.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rows,
          { timeout: 10_000 }).toEqual([]);
        await expect(forgotten.query("COMMIT")).rejects.toThrow();
        forgotten.release();

        expect((await limited.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
      } finally {
        await holder.query("ROLLBACK").finally(() => holder.release());
        await limited.end();
      }
    });
  }, 30_000);

  it("keeps working after its connections to PostgreSQL went silent", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, a, vectors } = test;
      await withNetworkPath(databaseUrl, async (path) => {
        const pool = createPgPool({ connectionString: path.connectionString, max: 1, queryTimeoutMillis: 1_000 });
        const server = test.actor(pool);
        const events: string[] = [];
        const record = ({ event }: { event: string }) => { events.push(event); };
        const logger = { info: record, warn: record, error: record } as unknown as typeof rootLogger;
        const job = await a.writes.create(memoryInput(organizationId), async (_scope, _record, created) => created);
        await a.ingestJobs.markQdrantPending({ jobId: job.id, attempts: 0, nextRetryAt: new Date(0) });
        await pool.query("SELECT 1"); // the pool holds a connection before the cut
        path.goSilent();

        const worker = startIngestSweeper({ ...server, logger, intervalMs: 1_000 });
        try {
          await expect.poll(() => vectors.points.size, { timeout: 20_000 }).toBe(1);
          expect(events).toContain("ingest.sweep_tick_failed");
        } finally {
          const stopped = await Promise.race([worker.stop().then(() => "stopped"), delay(5_000, "still running")]);
          expect(stopped).toBe("stopped");
          await pool.end();
        }
      });
    });
  }, 40_000);

  it("saves, edits and finds memories while Qdrant is down, and indexes them when it is back", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, observer } = test;
      const points = new Map<string, { id: string; payload: { memory_record_id: number } }>();
      let down = true;
      const qdrant = http.createServer(async (request, response) => {
        if (down) { request.socket.destroy(); return; }
        const body = JSON.parse(Buffer.concat(await request.toArray()).toString() || "{}");
        const answer = (result: unknown) =>
          response.setHeader("content-type", "application/json").end(JSON.stringify({ version: "1.14.1", status: "ok", result }));
        if (request.url!.includes("/points/query")) answer({ points: [...points.values()].map((point) => ({ ...point, score: 0.9 })) });
        else if (request.url!.includes("/points/delete")) { points.clear(); answer({}); }
        else if (request.url!.includes("/points")) { for (const point of body.points) points.set(point.id, point); answer({}); }
        else answer({ exists: true });
      });
      await new Promise<void>((resolve) => qdrant.listen(0, "127.0.0.1", resolve));
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined); // the client warns about http
      for (const [name, value] of Object.entries({
        DATABASE_URL: databaseUrl, VECTOR_BACKEND: "qdrant", QDRANT_API_KEY: "test-only",
        QDRANT_URL: `http://127.0.0.1:${(qdrant.address() as net.AddressInfo).port}`,
        EMBEDDING_PROVIDER: "local", EMBEDDING_DIMENSIONS: "8",
      })) vi.stubEnv(name, value);
      let services: Awaited<ReturnType<typeof bootstrapCanonicalServices>> | undefined;
      try {
        const calls: DependencyCall[] = [];
        const seen = () => new Set(calls.splice(0).map(({ dependency, outcome }) => `${dependency} ${outcome}`));
        services = await bootstrapCanonicalServices((call) => { calls.push(call); });
        calls.length = 0;
        const registry = createToolRegistry({ withCanonicalServices: (callback) => callback(services!) });
        const scope = { organizationId, projectKey: scopeRef.scopeId };
        const added = await registry.add_memory({ ...scope, scope: "project", kind: "decision", content: "backups run on heron" });
        expect(added).toMatchObject({ ok: true, indexPending: true });
        expect(calls.every(({ durationSeconds }) => durationSeconds > 0 && durationSeconds < 60)).toBe(true);
        expect(seen()).toEqual(new Set(["postgres ok", "embedding ok", "vector error"]));
        const memoryId = Number(added.memoryId);
        expect(await registry.update_memory({ organizationId, memoryId, content: "backups run on osprey" }))
          .toMatchObject({ updated: true, indexPending: true });
        const found = await registry.search_memory({ ...scope, query: "osprey" });
        expect(found).toMatchObject({ vectorSearchUnavailable: true, results: [{ id: memoryId, content: "backups run on osprey" }] });
        expect(await registry.build_context_pack({ ...scope, task: "osprey" }))
          .toMatchObject({ vectorSearchUnavailable: true, selectedMemoryIds: [`project:${scopeRef.scopeId}:${memoryId}`] });

        down = false;
        await observer.query("UPDATE ingest_jobs SET qdrant_next_retry_at = to_timestamp(0) WHERE organization_id = $1", [organizationId]);
        expect(await runIngestSweep({ ...services, logger: rootLogger })).toMatchObject({ completed: 2, failed: 0, retried: 0 });
        expect([...points.values()].map((point) => point.payload.memory_record_id)).toEqual([memoryId]);
        seen();
        const again = await registry.search_memory({ ...scope, query: "where do the copies go" });
        expect(seen()).toEqual(new Set(["postgres ok", "embedding ok", "vector ok"]));
        expect(again.vectorSearchUnavailable).toBeUndefined();
        expect(again.results.map((record) => record.id)).toEqual([memoryId]);
      } finally {
        qdrant.closeAllConnections();
        qdrant.close();
        await services?.close?.();
        vi.unstubAllEnvs();
        consoleWarn.mockRestore();
      }
    });
  }, 60_000);

  it("lets other organizations read while every write waits for a Qdrant that does not answer", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, a } = test;
      const readers = `${organizationId}-readers`;
      const waitingCalls: string[] = [];
      const qdrant = http.createServer((request, response) => {
        // The collection is there, but nothing that touches points gets an answer.
        if (request.url!.includes("/points")) waitingCalls.push(request.url!);
        else response.setHeader("content-type", "application/json").end('{"version":"1.14.1","result":{"exists":true}}');
      });
      await new Promise<void>((resolve) => qdrant.listen(0, "127.0.0.1", resolve));
      const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined); // the client warns about http
      for (const [name, value] of Object.entries({
        DATABASE_URL: databaseUrl, VECTOR_BACKEND: "qdrant", QDRANT_API_KEY: "test-only",
        QDRANT_URL: `http://127.0.0.1:${(qdrant.address() as net.AddressInfo).port}`,
        EMBEDDING_PROVIDER: "local", EMBEDDING_DIMENSIONS: "8",
        PG_POOL_MAX: "4", REMOTE_CALL_TIMEOUT_MS: "60000",
      })) vi.stubEnv(name, value);
      const services = await bootstrapCanonicalServices();
      let writes: Promise<unknown>[] = [];
      try {
        await a.repository.addMemory(memoryInput(readers));
        const registry = createToolRegistry({ withCanonicalServices: (callback) => callback(services) });
        writes = Array.from({ length: 8 }, (_, index) => test.track(registry.add_memory({
          organizationId, scope: "project", projectKey: scopeRef.scopeId, kind: "decision", content: `note ${index}`,
        })));
        await expect.poll(() => waitingCalls.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);

        const lists = await Promise.all([1, 2, 3].map(() => registry.list_memory({
          organizationId: readers, scope: "project", projectKey: scopeRef.scopeId,
        })));
        expect(lists.map((list) => list.memories.length)).toEqual([1, 1, 1]);
        expect(waitingCalls).toHaveLength(2); // half of the pool, and still waiting
      } finally {
        qdrant.closeAllConnections();
        qdrant.close();
        await Promise.allSettled(writes);
        await services.close?.();
        vi.unstubAllEnvs();
        consoleWarn.mockRestore();
        await test.observer.query("DELETE FROM sources WHERE organization_id = $1", [readers]);
      }
    });
  }, 60_000);

  it.skipIf(!HAS_PGVECTOR_URL)("limits how long a request waits, but not a migration or a reindex", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { organizationId, a, observer } = test;
      await observer.query("CREATE EXTENSION IF NOT EXISTS vector");
      const record = await a.repository.addMemory(memoryInput(organizationId));
      for (const [name, value] of Object.entries({
        DATABASE_URL: databaseUrl, VECTOR_BACKEND: "pgvector", EMBEDDING_PROVIDER: "local", EMBEDDING_DIMENSIONS: "8",
        PG_LOCK_TIMEOUT_MS: "300", PG_STATEMENT_TIMEOUT_MS: "1000", PG_QUERY_TIMEOUT_MS: "1500",
      })) vi.stubEnv(name, value);
      const longerThanEveryLimit = 2_500;
      const migration = await test.poolB.connect();
      let services: Awaited<ReturnType<typeof bootstrapCanonicalServices>> | undefined;
      try {
        // Another process applies the same new schema.
        await migration.query("DELETE FROM applied_schema");
        await migration.query("SELECT pg_advisory_lock($1, $2)", [0x41524941, 0x4d494752]);
        const starting = test.track(bootstrapCanonicalServices());
        await Promise.race([delay(longerThanEveryLimit), starting]);
        await migration.query("SELECT pg_advisory_unlock_all()");
        services = await starting;

        const registry = createToolRegistry({ withCanonicalServices: (callback) => callback(services!) });
        const busy = test.gate();
        const locked = test.gate();
        const writer = test.track(a.writes.record(organizationId, [record.id], async () => { locked.open(); await busy.promise; }));
        await beforeTaskEnds(locked.promise, writer);
        await expect(registry.update_memory({ organizationId, memoryId: record.id, content: "too late" }))
          .rejects.toThrow("another write to this memory is still running; try again");
        const reindex = test.track(registry.reindex_memory({ organizationId, projectKey: scopeRef.scopeId }));
        await Promise.race([delay(longerThanEveryLimit), reindex]);
        busy.open();
        expect(await reindex).toMatchObject({ ok: true, chunkCount: 1 });
        expect((await a.repository.getMemoryRecordById(record.id, organizationId))?.content).toBe("initial memory");
      } finally {
        vi.unstubAllEnvs();
        migration.release();
        await services?.close?.();
      }
    });
  }, 60_000);

  describe("a save that repeats an active memory", () => {
    const count = async (test: ReturnType<typeof fixture>) =>
      Number((await test.observer.query<{ count: string }>("SELECT count(*) FROM memory_records WHERE organization_id = $1", [test.organizationId])).rows[0]!.count);

    it("returns the memory that is there, also when both saves run at the same time", async () => {
      await withFixture(databaseUrl, async (test) => {
        const memory = { ...memoryInput(test.organizationId), projectKey: undefined, title: undefined };
        const saved = await Promise.all([test.a, test.b, test.a, test.b].map((scope) => writeCanonicalMemory({ ...scope, memory })));
        expect(new Set(saved.map((record) => record.id)).size).toBe(1);
        expect(await count(test)).toBe(1);
        expect(test.embedBatches).toHaveLength(1);
      });
    }, 15_000);

    it("reports that the index of the first save is still pending", async () => {
      await withFixture(databaseUrl, async (test) => {
        const memory = memoryInput(test.organizationId);
        await test.a.writes.create(memory, async () => undefined);
        const onIndexPending = vi.fn();
        await writeCanonicalMemory({ ...test.b, memory, onIndexPending });
        expect(onIndexPending).toHaveBeenCalledTimes(1);
        expect(await count(test)).toBe(1);
      });
    }, 15_000);

    it("starts the index job of the first save again when it gave up", async () => {
      await withFixture(databaseUrl, async (test) => {
        const memory = memoryInput(test.organizationId);
        const first = await writeCanonicalMemory({ ...test.a, memory });
        const job = async () => (await test.observer.query("SELECT qdrant_status, qdrant_attempts FROM ingest_jobs WHERE memory_record_id = $1", [first.id])).rows;
        const onIndexPending = vi.fn();
        await writeCanonicalMemory({ ...test.b, memory, onIndexPending });
        expect(onIndexPending).not.toHaveBeenCalled();
        await test.observer.query("UPDATE ingest_jobs SET qdrant_status = 'failed', qdrant_attempts = 300 WHERE memory_record_id = $1", [first.id]);
        expect((await writeCanonicalMemory({ ...test.b, memory, onIndexPending })).id).toBe(first.id);
        expect(onIndexPending).toHaveBeenCalledTimes(1);
        expect(await job()).toEqual([{ qdrant_status: "pending", qdrant_attempts: 0 }]);
      });
    }, 15_000);

    it("finds the memory through an index", async () => {
      await withFixture(databaseUrl, async (test) => {
        // In an almost empty table every index costs the same, so the plan would say nothing.
        const { id } = await writeCanonicalMemory({ ...test.a, memory: memoryInput(test.organizationId) });
        const client = await test.observer.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            `INSERT INTO memory_records (organization_id, scope_type, scope_id, project_key, kind, content, durability, source_id)
             SELECT organization_id, scope_type, scope_id, project_key, kind, 'text ' || n, durability, source_id
             FROM memory_records, generate_series(1, 2000) AS n WHERE id = $1`, [id]);
          await client.query("ANALYZE memory_records");
          const plan = await client.query<{ "QUERY PLAN": string }>(
            `EXPLAIN SELECT 1 FROM memory_records mr WHERE mr.organization_id = '${test.organizationId}' AND mr.scope_type = '${scopeRef.scopeType}' AND mr.scope_id = '${scopeRef.scopeId}'
             AND hashtextextended(mr.content, 0) = hashtextextended('text 7', 0)`);
          expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("idx_memory_records_scope_content");
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      });
    }, 15_000);

    it.each<[string, (memory: AddMemoryInput) => AddMemoryInput]>([
      ["content", (memory) => ({ ...memory, content: "initial memory." })],
      ["kind", (memory) => ({ ...memory, memoryType: "decision" })],
      ["title", (memory) => ({ ...memory, title: "Named" })],
      ["summary", (memory) => ({ ...memory, summary: "Short" })],
      ["importance", (memory) => ({ ...memory, importance: 1 })],
      ["durability", (memory) => ({ ...memory, durability: "ephemeral" })],
      ["project", (memory) => ({ ...memory, projectKey: "another" })],
      ["source", (memory) => ({ ...memory, source: { ...memory.source, sourceRef: "test://another" } })],
    ])("keeps two memories that differ in %s", async (_field, change) => {
      await withFixture(databaseUrl, async (test) => {
        const memory = memoryInput(test.organizationId);
        const first = await writeCanonicalMemory({ ...test.a, memory });
        const second = await writeCanonicalMemory({ ...test.a, memory: change(memory) });
        expect(second.id).not.toBe(first.id);
        expect(await count(test)).toBe(2);
      });
    }, 15_000);

    it.each<[string, string]>([
      ["tagged", "INSERT INTO memory_tags (organization_id, memory_record_id, tag) VALUES ($2, $1, 'reviewed')"],
      ["archived", "UPDATE memory_records SET durability = 'archived' WHERE id = $1 AND organization_id = $2"],
      ["edited", "UPDATE memory_records SET content = 'edited' WHERE id = $1 AND organization_id = $2"],
    ])("does not return a memory that was %s since", async (_state, sql) => {
      await withFixture(databaseUrl, async (test) => {
        const memory = memoryInput(test.organizationId);
        const first = await writeCanonicalMemory({ ...test.a, memory });
        await test.observer.query(sql, [first.id, test.organizationId]);
        expect((await writeCanonicalMemory({ ...test.a, memory })).id).not.toBe(first.id);
      });
    }, 15_000);
  });

  it.skipIf(!HAS_PGVECTOR_URL)("serves requests as a database user that can neither change the schema nor rewrite the audit log", async () => {
    await withFixture(databaseUrl, async (test) => {
      const { observer, organizationId } = test;
      const role = `memcore_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      const documented = readFileSync(new URL("../../docs/security.md", import.meta.url), "utf8")
        .split("### Database user")[1]!.match(/```sql\n([^]*?)```/)![1]!;
      const url = new URL(databaseUrl);
      url.username = role;
      url.password = password;
      let services: Awaited<ReturnType<typeof bootstrapCanonicalServices>> | undefined;
      let asService: PgPool | undefined;
      try {
        await observer.query(`CREATE EXTENSION IF NOT EXISTS vector`);
        await migrateFromEnv({ DATABASE_URL: databaseUrl, VECTOR_BACKEND: "pgvector", EMBEDDING_PROVIDER: "local", EMBEDDING_DIMENSIONS: "8" });
        await observer.query(documented.replaceAll("ariadne_service", role).replace("choose-a-password", password));
        for (const [name, value] of Object.entries({
          DATABASE_URL: url.toString(), VECTOR_BACKEND: "pgvector", EMBEDDING_PROVIDER: "local", EMBEDDING_DIMENSIONS: "8",
        })) vi.stubEnv(name, value);
        services = await bootstrapCanonicalServices();
        const registry = createToolRegistry({ withCanonicalServices: (callback) => callback(services!) });
        const scope = { organizationId, projectKey: scopeRef.scopeId };
        const added = await registry.add_memory({ ...scope, scope: "project", kind: "decision", content: "backups run on heron" });
        expect(added.indexPending).toBeUndefined();
        const memoryId = Number(added.memoryId);
        expect(await registry.update_memory({ organizationId, memoryId, content: "backups run on osprey", tags: ["ops"] })).toMatchObject({ updated: true });
        expect(await registry.search_memory({ ...scope, query: "osprey" })).toMatchObject({ results: [{ id: memoryId }] });
        await registry.delete_memory({ organizationId, memoryId });
        expect((await observer.query("SELECT 1 FROM audit_log WHERE organization_id = $1", [organizationId])).rows.length).toBeGreaterThan(0);

        asService = testPool(url.toString());
        // pg_dump reads the position of every sequence, and the backup job may use this user.
        const sequences = await observer.query<{ name: string }>("SELECT oid::regclass::text AS name FROM pg_class WHERE relkind = 'S' AND relnamespace = 'public'::regnamespace");
        expect(sequences.rows.length).toBeGreaterThan(5);
        for (const { name } of sequences.rows) await asService.query(`SELECT last_value FROM ${name}`);
        for (const sql of [
          "UPDATE audit_log SET actor = 'x'", "DELETE FROM audit_log", "TRUNCATE audit_log",
          "UPDATE applied_schema SET version = 0", "CREATE TABLE extra (id int)", "DROP TABLE memory_records",
        ]) await expect(asService.query(sql), sql).rejects.toMatchObject({ code: "42501" });

        // A build with a newer schema, before anybody ran the migrate command.
        await observer.query("UPDATE applied_schema SET sha256 = 'older'");
        await expect(bootstrapCanonicalServices()).rejects.toThrow(/Ariadne memory migrate.*MIGRATION_DATABASE_URL/s);
      } finally {
        vi.unstubAllEnvs();
        await services?.close?.();
        await asService?.end();
        await runMigrations(observer);
        await observer.query("DELETE FROM audit_log WHERE organization_id = $1", [organizationId]);
        await observer.query("DROP TABLE IF EXISTS memory_vectors");
        await observer.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      }
    });
  }, 30_000);

  describe("erase", () => {
    // As build_context_pack names a memory.
    const packId = (record: { scopeType: string; scopeId: string; id: number }) => `${record.scopeType}:${record.scopeId}:${record.id}`;

    // Every row of every table that holds text, as one string.
    async function storedText(pool: PgPool, organizationId: string, skip = ""): Promise<string> {
      const tables = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'organization_id'",
      );
      const rows = await Promise.all(tables.rows.filter((row) => row.table_name !== skip).map(async ({ table_name: table }) =>
        (await pool.query(`SELECT * FROM "${table}" WHERE organization_id = $1`, [organizationId])).rows));
      expect(rows.length).toBeGreaterThanOrEqual(8);
      return JSON.stringify(rows);
    }

    async function seed(test: ReturnType<typeof fixture>, organizationId: string, scope: typeof scopeRef | { scopeType: "user"; scopeId: string }, word: string) {
      const run = await test.a.goalRuns.start({ ...scope, organizationId, goal: `${word} goal` });
      await test.a.goalRuns.recordIteration({ organizationId, goalRunId: run.id, attempt: `${word} attempt`, outcome: "success" });
      const memory = (text: string) => ({
        ...memoryInput(organizationId, `${text} in src/${word}/file.ts`), ...scope, title: `${word} title`,
        projectKey: scope.scopeType === "project" ? scope.scopeId : undefined,
        source: { ...scope, sourceType: "document" as const, sourceRef: `test://${word}/${randomUUID()}`, title: `${word} source` },
      });
      const kept = await writeCanonicalMemory({ ...test.a, memory: memory(`${word} one`) });
      const copy = await writeCanonicalMemory({ ...test.a, memory: memory(`${word} one`) });
      await writeCanonicalMemory({ ...test.a, memory: memory(`${word} two`) });
      await applyCompaction({
        records: await test.a.repository.listMemory(scope, { organizationId }),
        scope: scope.scopeType, scopeLabel: scope.scopeId, organizationId, actor: "integration-test", dryRun: false,
      }, { ...test.a, logger: rootLogger, applyRateLimit: { windowMs: 0, maxRuns: 1 }, now: () => new Date(Date.now() + 60_000) });
      await test.observer.query("UPDATE memory_records SET goal_run_id = $2 WHERE id = $1", [kept.id, run.id]);
      await test.a.chunkRepository.createContextPackRun({
        organizationId, projectKey: "another-project", task: `${word} task`, selectedMemoryIds: [kept, copy].map(packId), packMarkdown: `${word} pack`,
      });
      return { kept, copy };
    }

    const run = (test: ReturnType<typeof fixture>, organizationId: string, target: ErasureTarget, apply: boolean) =>
      eraseMemory({ organizationId, target, apply, erasure: createMemoryErasureRepository(test.observer), writes: test.b.writes! });

    it.each([["project", scopeRef], ["user", { scopeType: "user" as const, scopeId: "alice" }], ["organization", "organization" as const]])(
      "leaves no text of a %s, and everything else",
      async (_name, target) => {
        await withFixture(databaseUrl, async (test) => {
          const { organizationId, observer, vectors } = test;
          const others = `${organizationId}-others`;
          try {
            await seed(test, organizationId, target === "organization" ? scopeRef : target, "unwanted");
            await seed(test, others, scopeRef, "neighbour");
            await seed(test, organizationId, { scopeType: "user", scopeId: "bob" }, target === "organization" ? "unwanted" : "bystander");
            const before = await storedText(observer, organizationId);
            // Entities that only an archived copy named are unused and go too.
            const neighbours = async () => (await storedText(observer, organizationId, "entities")).match(/bystander/g);
            const neighboursBefore = await neighbours();
            const othersBefore = await storedText(observer, others);

            const preview = await run(test, organizationId, target, false);
            expect(preview).toMatchObject({ applied: false, found: { archivedCopies: target === "organization" ? 2 : 1 } });
            expect(await storedText(observer, organizationId)).toBe(before);

            expect(await run(test, organizationId, target, true)).toEqual({ ...preview, applied: true });
            const after = await storedText(observer, organizationId);
            expect(after).not.toMatch(/unwanted/);
            expect(await neighbours()).toEqual(neighboursBefore);
            expect(await storedText(observer, others)).toBe(othersBefore);
            const vectorText = JSON.stringify([...vectors.points.values()]);
            expect(vectorText).not.toMatch(/unwanted/);
            expect(vectorText).toMatch(/neighbour/);
            expect((await run(test, organizationId, target, true)).found).toEqual({ memories: 0, archivedCopies: 0, contextPacks: 0, goalRuns: 0 });
          } finally {
            await run(test, others, "organization", true);
          }
        });
      },
      30_000,
    );

    it("erases one memory and names the copies of its text", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { organizationId, observer } = test;
        const { kept, copy } = await seed(test, organizationId, scopeRef, "single");
        const [erased, left] = (await test.a.repository.getMemoryRecordById(kept.id, organizationId)) ? [kept.id, copy.id] : [copy.id, kept.id];

        expect(await run(test, organizationId, { memoryId: erased }, true)).toEqual({
          applied: true, found: { memories: 1, archivedCopies: 0, contextPacks: 1, goalRuns: 0 }, sameTextMemoryIds: [left],
        });
        expect(await storedText(observer, organizationId)).toMatch(/single one/);
        expect(await run(test, organizationId, { memoryId: left }, true)).toMatchObject({ found: { archivedCopies: 1 }, sameTextMemoryIds: [] });
        expect(await storedText(observer, organizationId)).not.toMatch(/single one|single pack/);
        expect(await storedText(observer, organizationId)).toMatch(/single two/);
        await run(test, organizationId, "organization", true);
      });
    }, 30_000);

    it("keeps the rows when the vector store fails, so that a second run finishes", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { organizationId, vectors } = test;
        const record = await writeCanonicalMemory({ ...test.a, memory: memoryInput(organizationId, "stubborn text") });
        const remove = vi.spyOn(vectors.index, "deleteByRecordIds").mockRejectedValueOnce(new Error("vector store is down"));

        await expect(run(test, organizationId, scopeRef, true)).rejects.toThrow("vector store is down");
        expect(await test.a.repository.getMemoryRecordById(record.id, organizationId)).not.toBeNull();
        expect((await run(test, organizationId, scopeRef, true)).found.memories).toBe(1);
        expect(vectors.points.size).toBe(0);
        remove.mockRestore();
      });
    }, 30_000);

    // Runs `during` once, right before the first statement that contains `text`.
    function poolThatPausesAt(pool: PgPool, text: string, during: () => Promise<unknown>): PgPool {
      let done = false;
      return observeQueries(pool, async (sql) => {
        if (done || !sql.includes(text)) return;
        done = true;
        await during();
      });
    }

    async function archivedCopy(test: ReturnType<typeof fixture>, organizationId: string, text: string) {
      await writeCanonicalMemory({ ...test.a, memory: memoryInput(organizationId, text) });
      await writeCanonicalMemory({ ...test.a, memory: memoryInput(organizationId, text) });
      await applyCompaction({
        records: await test.a.repository.listMemory(scopeRef, { organizationId }),
        scope: "project", scopeLabel: scopeRef.scopeId, organizationId, actor: "integration-test", dryRun: false,
      }, { ...test.a, logger: rootLogger, applyRateLimit: { windowMs: 0, maxRuns: 1 }, now: () => new Date(Date.now() + 60_000) });
      const { rows } = await test.observer.query<{ id: string; source_record_id: string }>(
        "SELECT id, source_record_id FROM memory_archive WHERE organization_id = $1", [organizationId]);
      expect(rows).toHaveLength(1);
      return { archiveId: Number(rows[0]!.id), sourceId: Number(rows[0]!.source_record_id) };
    }

    it.each([["before", "SET unarchived_at"], ["after", "COMMIT"]])(
      "does not lose track of a copy that is restored meanwhile: erased %s the restore marks it",
      async (moment, statement) => {
        await withFixture(databaseUrl, async (test) => {
          const { organizationId, observer } = test;
          const { archiveId, sourceId } = await archivedCopy(test, organizationId, "leaked text");
          let erase: Promise<Awaited<ReturnType<typeof run>>> | undefined;
          const restorer = test.actor(poolThatPausesAt(test.poolA, statement, async () => {
            erase = test.track(run(test, organizationId, { memoryId: sourceId }, true));
            // After the restore marked its row, the erase waits for that lock and cannot end here.
            await (moment === "before" ? erase : Promise.race([delay(500), erase]));
          }));
          const archive = (await restorer.archiveRepository.findArchiveByIds([archiveId], organizationId))[0]!;
          const restored = await restorer.writes.restore(archive, organizationId, async (_scope, record) => record.id).catch(() => null);
          const result = await erase!;

          const texts = await observer.query<{ id: string }>("SELECT id FROM memory_records WHERE organization_id = $1", [organizationId]);
          expect(restored === null).toBe(moment === "before");
          expect(result.sameTextMemoryIds).toEqual(texts.rows.map((row) => Number(row.id)).sort((a, b) => a - b));
          await run(test, organizationId, "organization", true);
        });
      },
      30_000,
    );

    it.each(["UPDATE memory_records", "SET unarchived_at"])("leaves no text behind when an edit is undone meanwhile, at %s", async (statement) => {
      await withFixture(databaseUrl, async (test) => {
        const { a, organizationId, observer } = test;
        const { id } = await writeCanonicalMemory({ ...a, memory: memoryInput(organizationId, "leaked text") });
        let archiveId: number | undefined;
        await a.repository.updateMemoryRecord({ id, organizationId, content: "harmless text" }, async (_record, previous) => { archiveId = previous; });
        let erase: Promise<unknown> | undefined;
        const undoing = test.actor(poolThatPausesAt(test.poolA, statement, async () => {
          erase = test.track(run(test, organizationId, { memoryId: id }, true));
          await Promise.race([delay(500), erase]);
        }));

        await unarchiveCompaction({ organizationId, archiveIds: [archiveId!], actor: "integration-test" }, { ...undoing, logger: rootLogger });
        await erase!;
        expect(await storedText(observer, organizationId)).not.toMatch(/leaked text|harmless text/);
      });
    }, 30_000);

    it.each([true, false])("waits for a goal iteration that links a memory (already linked: %s)", async (linked) => {
      await withFixture(databaseUrl, async (test) => {
        const { organizationId, observer } = test;
        const memory = await writeCanonicalMemory({ ...test.a, memory: { ...memoryInput(organizationId), scopeType: "user", scopeId: "alice" } });
        const goal = await test.a.goalRuns.start({ ...scopeRef, organizationId, goal: "unwanted goal" });
        const iteration = { organizationId, goalRunId: goal.id, attempt: "try", outcome: "success" as const, memoryIds: [memory.id] };
        if (linked) await test.a.goalRuns.recordIteration(iteration);
        let erase: Promise<unknown> | undefined;
        const agent = createGoalRunRepository(poolThatPausesAt(test.poolA, "SET goal_run_id = $1", async () => {
          erase = test.track(run(test, organizationId, scopeRef, true));
          await Promise.race([delay(500), erase]);
        }));

        await agent.recordIteration(iteration);
        await erase;
        expect((await observer.query("SELECT 1 FROM goal_runs WHERE organization_id = $1", [organizationId])).rows).toEqual([]);
        expect(await test.a.repository.getMemoryRecordById(memory.id, organizationId)).not.toBeNull();
      });
    }, 30_000);

    it("does not store a context pack of a memory that was erased while the pack was built", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { organizationId, observer } = test;
        const memory = await writeCanonicalMemory({ ...test.a, memory: memoryInput(organizationId, "unwanted text") });
        const pack = { organizationId, projectKey: "another-project", task: "t", selectedMemoryIds: [packId(memory)], packMarkdown: "unwanted text" };
        await run(test, organizationId, { memoryId: memory.id }, true);
        await test.a.chunkRepository.createContextPackRun(pack);
        await test.a.chunkRepository.createContextPackRun({ ...pack, selectedMemoryIds: [], packMarkdown: "empty" });
        const { rows } = await observer.query("SELECT pack_markdown FROM context_pack_runs WHERE organization_id = $1", [organizationId]);
        expect(rows).toEqual([{ pack_markdown: "empty" }]);
      });
    }, 30_000);

    it("leaves no compaction run that names an erased person", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { organizationId } = test;
        await seed(test, organizationId, { scopeType: "user", scopeId: "alice@example.com" }, "unwanted");
        await seed(test, organizationId, { scopeType: "user", scopeId: "bob@example.com" }, "bystander");
        await run(test, organizationId, { scopeType: "user", scopeId: "alice@example.com" }, true);
        const left = await storedText(test.observer, organizationId);
        expect(left).not.toMatch(/alice@example/);
        expect(left).toMatch(/bob@example/);
        await run(test, organizationId, "organization", true);
      });
    }, 30_000);

    it("keeps a source and an entity that a running write starts to use", async () => {
      await withFixture(databaseUrl, async (test) => {
        const { organizationId, observer } = test;
        const first = memoryInput(organizationId, "see src/shared/file.ts");
        const old = await writeCanonicalMemory({ ...test.a, memory: first });
        const held = test.gate();
        const written = test.gate();
        const second = { ...first, content: "also src/shared/file.ts" };
        const writer = test.track(test.a.repository.addMemory(second, async () => { written.open(); await held.promise; }));
        await beforeTaskEnds(written.promise, writer);
        const erase = test.track(run(test, organizationId, { memoryId: old.id }, true));
        await Promise.race([delay(500), erase]);
        held.open();
        const [created] = await Promise.all([writer, erase]);

        expect((await test.a.repository.getMemoryRecordById(created.id, organizationId))?.content).toBe("also src/shared/file.ts");
        const mentions = await observer.query("SELECT 1 FROM memory_entity_mentions WHERE memory_record_id = $1", [created.id]);
        expect(mentions.rows).toHaveLength(1);
      });
    }, 30_000);
  });

  it.skipIf(!HAS_PGVECTOR_URL)("uses the reserved max:1 connection for pgvector indexing and cleanup", async () => {
    await withFixture(databaseUrl, async (test) => {
      await test.observer.query("CREATE EXTENSION IF NOT EXISTS vector");
      const actor = test.actor(test.poolA, (pool) => createPgVectorIndex(pool, { tableName: "write_test_vectors" }));
      await actor.vectorIndex.ensureCollection(embedding.dimensions);

      const record = await writeCanonicalMemory({ ...actor, memory: memoryInput(test.organizationId) });
      await actor.writes.record(test.organizationId, [record.id], (scope) => updateAndRefresh(scope, record.id, test.organizationId));
      const hits = await actor.vectorIndex.query([1, 0, 0], { organizationId: test.organizationId, scopes: [scopeRef] }, 5);

      expect(hits).toHaveLength(1);
      expect(hits[0]!.payload.memory_record_id).toBe(record.id);
      await actor.writes.record(test.organizationId, [record.id], (scope) => archiveAndClean(scope, record.id, test.organizationId));
      expect(await actor.vectorIndex.query([1, 0, 0], { organizationId: test.organizationId, scopes: [scopeRef] }, 5)).toEqual([]);
    });
  }, 15_000);
});
