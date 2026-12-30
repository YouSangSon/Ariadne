import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/interfaces/cli/cli.js";
import { bootstrapCanonicalServices } from "../src/composition/runtime/canonical-services.js";
import type { ToolRegistry } from "../src/application/contracts/tools.js";

const mocks = vi.hoisted(() => ({
  query: vi.fn(), end: vi.fn(), createPool: vi.fn(), migrate: vi.fn(),
  ensureCollection: vi.fn(), embedding: vi.fn(), audit: vi.fn(),
}));
vi.mock("../src/infrastructure/postgres/connection.js", async (original) => ({
  ...await original<typeof import("../src/infrastructure/postgres/connection.js")>(),
  createPgPool: mocks.createPool,
}));
vi.mock("../src/infrastructure/postgres/migrate.js", () => ({ runMigrations: mocks.migrate }));
// The real constructor starts an asynchronous compatibility request before the
// mocked vector adapter is used; keep unit cleanup tests free of that stray I/O.
vi.mock("../src/infrastructure/vector/client.js", () => ({ createQdrantClient: () => ({}) }));
vi.mock("../src/infrastructure/vector/qdrant-index.js", () => ({
  createQdrantVectorIndex: () => ({ ensureCollection: mocks.ensureCollection }),
}));
vi.mock("../src/infrastructure/vector/pgvector-index.js", () => ({
  createPgVectorIndex: () => ({ ensureCollection: mocks.ensureCollection }),
}));
vi.mock("../src/composition/runtime/embedding-factory.js", () => ({
  createEmbeddingProvider: mocks.embedding,
}));
vi.mock("../src/infrastructure/postgres/audit-log-repository.js", () => ({
  createAuditLogRepository: () => ({ record: mocks.audit }),
}));

const command = ["reindex", "--project", "cli-test", "--user", "alice", "--organization-id", "org-cli"];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/unused");
  vi.stubEnv("QDRANT_URL", "http://127.0.0.1:6333");
  vi.stubEnv("QDRANT_API_KEY", "test-only");
  vi.stubEnv("VECTOR_BACKEND", "qdrant");
  vi.stubEnv("EMBEDDING_PROVIDER", "local");
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.end.mockResolvedValue(undefined);
  mocks.createPool.mockImplementation(() => ({ query: mocks.query, end: vi.fn(() => mocks.end()), connect: vi.fn() }));
  mocks.migrate.mockResolvedValue(undefined);
  mocks.ensureCollection.mockResolvedValue(undefined);
  mocks.embedding.mockReturnValue({});
  mocks.audit.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

// One pool serves requests, the other one migrations and reindex.
function expectEveryPoolClosedOnce() {
  expect(mocks.createPool).toHaveBeenCalledTimes(2);
  for (const { value: pool } of mocks.createPool.mock.results) expect(pool.end).toHaveBeenCalledTimes(1);
}

describe("CLI service ownership", () => {
  it.each([false, true])("drains delayed audit before closing (command fails: %s)", async (fails) => {
    const auditStarted = deferred();
    const auditFinished = deferred();
    const error = new Error("query failed");
    if (fails) mocks.query.mockRejectedValue(error);
    mocks.audit.mockImplementation(() => {
      auditStarted.resolve();
      return auditFinished.promise;
    });
    let settled = false;
    const result = runCli(command).then(
      (output) => { settled = true; return output; },
      (failure: unknown) => { settled = true; return failure; },
    );
    await auditStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      expect(settled).toBe(false);
      expect(mocks.end).not.toHaveBeenCalled();
    } finally {
      auditFinished.resolve();
    }
    const output = await result;
    if (fails) expect(output).toBe(error);
    else expect(JSON.parse(output as string)).toMatchObject({ ok: true, chunkCount: 0 });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: "org-cli", tool: "reindex_memory", outcome: fails ? "error" : "ok",
    }));
    expectEveryPoolClosedOnce();
  });

  it("keeps audit failure best-effort and still closes", async () => {
    mocks.audit.mockRejectedValue(new Error("audit unavailable"));
    expect(JSON.parse(await runCli(command))).toMatchObject({ ok: true });
    expectEveryPoolClosedOnce();
  });

  it("reports cleanup failure after a successful command", async () => {
    const error = new Error("close failed");
    mocks.end.mockRejectedValue(error);
    await expect(runCli(command)).rejects.toMatchObject({
      message: "CLI command completed, but service cleanup failed", cause: error,
    });
  });

  it("preserves command and cleanup failures", async () => {
    const commandError = new Error("query failed");
    const closeError = new Error("close failed");
    mocks.query.mockRejectedValue(commandError);
    mocks.end.mockRejectedValue(closeError);
    await expect(runCli(command)).rejects.toMatchObject({ errors: [commandError, closeError] });
  });

  it("does not take ownership of an injected registry", async () => {
    const close = vi.fn();
    const registry = { reindex_memory: vi.fn().mockResolvedValue({ ok: true }), close };
    await runCli(command, { registry: registry as unknown as ToolRegistry });
    expect(close).not.toHaveBeenCalled();
    expect(mocks.createPool).not.toHaveBeenCalled();
  });

  it("does not bootstrap for filesystem commands or unreadable remember input", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "akasha-cli-lifecycle-"));
    try {
      for (const argv of [["backup-verify"], ["restore-smoke"], ["init", "--project", "cli-test"]]) {
        await runCli(argv, { cwd });
      }
      const remember = ["remember", "--project", "cli-test", "--kind", "decision", "--content-file"];
      await expect(runCli([...remember, "missing.txt"], { cwd })).rejects.toThrow("ENOENT");
      await writeFile(path.join(cwd, "empty.txt"), "");
      await expect(runCli([...remember, "empty.txt"], { cwd })).rejects.toThrow("Content file is empty");
      expect(mocks.createPool).not.toHaveBeenCalled();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("retains the bootstrap error and closes its pool once", async () => {
    const error = new Error("collection unavailable");
    vi.stubEnv("VECTOR_BACKEND", "pgvector");
    mocks.ensureCollection.mockRejectedValue(error);
    await expect(runCli(command)).rejects.toBe(error);
    expectEveryPoolClosedOnce();
  });
});

describe("canonical bootstrap cleanup", () => {
  it.each(["migration", "pgvector", "embedding"])("closes after %s initialization fails", async (stage) => {
    const error = new Error(`${stage} failed`);
    if (stage === "migration") mocks.migrate.mockRejectedValue(error);
    else if (stage === "embedding") mocks.embedding.mockImplementation(() => { throw error; });
    else {
      vi.stubEnv("VECTOR_BACKEND", stage);
      mocks.ensureCollection.mockRejectedValue(error);
    }
    // A secondary cleanup failure must not replace the startup cause.
    mocks.end.mockRejectedValue(new Error("cleanup failed"));
    await expect(bootstrapCanonicalServices()).rejects.toBe(error);
    expectEveryPoolClosedOnce();
  });

  it("starts without Qdrant and keeps its pools open", async () => {
    mocks.ensureCollection.mockRejectedValue(new Error("qdrant is down"));
    const services = await bootstrapCanonicalServices();
    expect(mocks.end).not.toHaveBeenCalled();
    await services.close?.();
    expectEveryPoolClosedOnce();
  });
});
