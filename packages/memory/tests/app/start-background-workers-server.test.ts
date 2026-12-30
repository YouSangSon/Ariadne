import { once } from "node:events";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeOperatorServer,
  startOperatorServer,
} from "../../src/interfaces/http/server.js";
import type { ServiceConfig } from "../../src/infrastructure/configuration/config.js";
import type { BackgroundWorkersHandle } from "../../src/composition/runtime/background-workers.js";
import type { PgPool } from "../../src/infrastructure/postgres/connection.js";
import type { Logger } from "../../src/infrastructure/observability/logger.js";
import type { ToolRegistry } from "../../src/application/contracts/tools.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

describe("startOperatorServer token warnings", () => {
  const strong = "s".repeat(32);

  it.each([
    ["short and unbound", "0.0.0.0", ["short"], { unbound: 1, short: 1 }],
    ["unbound", "0.0.0.0", [strong, { token: strong, organizationId: "team" }], { unbound: 1, short: 0 }],
    ["strong and bound", "0.0.0.0", [{ token: strong, organizationId: "team" }], null],
    ["on this machine only", "127.0.0.1", ["short"], null],
  ])("tokens that are %s", async (_name, host, bearerTokens, expected) => {
    const logger = buildLogger();
    const server = startOperatorServer({
      config: { ...buildTestConfig(), host },
      registry: {} as ToolRegistry,
      logger,
      bearerTokens,
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: vi.fn().mockResolvedValue({ startedWorkers: [], stop: async () => {} }),
      probePool: buildProbePool(),
    });
    servers.push(server);
    if (!server.address()) await once(server, "listening");

    const warned = vi.mocked(logger.warn).mock.calls.filter(([fields]) => (fields as { event?: string }).event === "auth.weak_tokens");
    expect(warned.map(([fields]) => fields)).toEqual(expected ? [{ event: "auth.weak_tokens", ...expected }] : []);
    expect(JSON.stringify(warned)).not.toContain("sss");
  });
});

describe("startOperatorServer background worker startup", () => {
  it("logs worker startup failures and still serves HTTP", async () => {
    const startBackgroundWorkers = vi
      .fn()
      .mockRejectedValue(new Error("worker boom"));

    const logger = buildLogger();
    const server = startOperatorServer({
      config: buildTestConfig(),
      registry: {} as ToolRegistry,
      logger,
      bearerTokens: [],
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: startBackgroundWorkers,
      probePool: buildProbePool(),
    });
    servers.push(server);

    if (!server.address()) {
      await once(server, "listening");
    }

    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: "background_workers.start_failed" }),
        "failed to start background workers; continuing without them",
      ),
    );

    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    expect(response.status).toBe(200);
    expect(startBackgroundWorkers).toHaveBeenCalledOnce();
  });

  it("awaits in-flight worker startup and cleanup during operator shutdown", async () => {
    let resolveWorkerStartup!: (handle: BackgroundWorkersHandle) => void;
    let resolveWorkerStop!: () => void;
    let resolveProbeEnd!: () => void;
    const stopWorkers = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWorkerStop = resolve;
        }),
    );
    const probeEnd = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveProbeEnd = resolve;
        }),
    );
    const startBackgroundWorkers = vi.fn(
      () =>
        new Promise<BackgroundWorkersHandle>((resolve) => {
          resolveWorkerStartup = resolve;
        }),
    );

    const server = startOperatorServer({
      config: buildTestConfig(),
      registry: {} as ToolRegistry,
      logger: buildLogger(),
      bearerTokens: [],
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: startBackgroundWorkers,
      probePool: buildProbePool(probeEnd),
    });
    servers.push(server);

    if (!server.address()) {
      await once(server, "listening");
    }
    expect(startBackgroundWorkers).toHaveBeenCalledOnce();

    let shutdownResolved = false;
    const shutdown = closeOperatorServer(server).then(() => {
      shutdownResolved = true;
    });
    await flushTasks();

    expect(probeEnd).toHaveBeenCalledOnce();
    expect(stopWorkers).not.toHaveBeenCalled();
    expect(shutdownResolved).toBe(false);

    resolveWorkerStartup({
      startedWorkers: ["compaction"],
      stop: stopWorkers,
    });
    await vi.waitFor(() => expect(stopWorkers).toHaveBeenCalledOnce());
    expect(shutdownResolved).toBe(false);

    resolveWorkerStop();
    resolveProbeEnd();
    await shutdown;
    expect(shutdownResolved).toBe(true);

    await closeOperatorServer(server);
    expect(probeEnd).toHaveBeenCalledOnce();
    expect(stopWorkers).toHaveBeenCalledOnce();
    servers.pop();
  });

  it("shuts down while an MCP client keeps its event stream open", async () => {
    const probeEnd = vi.fn().mockResolvedValue(undefined);
    const server = startOperatorServer({
      config: buildTestConfig(),
      registry: {} as ToolRegistry,
      logger: buildLogger(),
      bearerTokens: [],
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: vi.fn().mockResolvedValue({ startedWorkers: [], stop: async () => {} }),
      probePool: buildProbePool(probeEnd),
    });
    servers.push(server);
    if (!server.address()) await once(server, "listening");

    const request = http.get({
      port: (server.address() as AddressInfo).port,
      host: "127.0.0.1",
      path: "/mcp",
      headers: { accept: "text/event-stream" },
    });
    request.on("error", () => {});
    const [response] = await once(request, "response");
    response.on("error", () => {});
    expect(response.statusCode).toBe(200);

    await closeOperatorServer(server);
    expect(probeEnd).toHaveBeenCalledOnce();
    servers.pop();
  }, 20_000);

  it("finishes an accepted request before it shuts down", async () => {
    let started!: () => void;
    let finish!: (value: unknown) => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const server = startOperatorServer({
      config: buildTestConfig(),
      registry: {
        add_memory: () => new Promise((resolve) => { finish = resolve; started(); }),
      } as unknown as ToolRegistry,
      logger: buildLogger(),
      bearerTokens: [],
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: vi.fn().mockResolvedValue({ startedWorkers: [], stop: async () => {} }),
      probePool: buildProbePool(),
    });
    if (!server.address()) await once(server, "listening");
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const send = (method: string, path: string, body?: object) => new Promise<number | undefined>((resolve, reject) => {
      const request = http.request({
        agent, method, path, host: "127.0.0.1", port: (server.address() as AddressInfo).port,
        headers: { "content-type": "application/json", accept: "text/event-stream" },
      }, (response) => { response.resume().on("end", () => resolve(response.statusCode)); });
      request.on("error", reject).end(body && JSON.stringify(body));
    });
    const saved = send("POST", "/v1/memory", { projectKey: "p", kind: "decision", content: "c" });
    await running;
    const stream = send("GET", "/mcp"); // waits for the only connection, so it arrives during the shutdown

    const closed = closeOperatorServer(server);
    setTimeout(() => finish({ ok: true }), 500);
    expect(await saved).toBe(200);
    expect(await stream).toBe(503);
    await closed;
    agent.destroy();
  }, 15_000);

  it("stops workers when probe pool cleanup throws synchronously", async () => {
    const stopWorkers = vi.fn().mockResolvedValue(undefined);
    const probeEnd = vi.fn(() => {
      throw new Error("probe cleanup boom");
    });
    const startBackgroundWorkers = vi.fn().mockResolvedValue({
      startedWorkers: ["compaction"],
      stop: stopWorkers,
    });

    const server = startOperatorServer({
      config: buildTestConfig(),
      registry: {} as ToolRegistry,
      logger: buildLogger(),
      bearerTokens: [],
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: startBackgroundWorkers,
      probePool: buildProbePool(probeEnd),
    });
    servers.push(server);

    if (!server.address()) {
      await once(server, "listening");
    }
    await vi.waitFor(() => expect(startBackgroundWorkers).toHaveBeenCalledOnce());

    await expect(closeOperatorServer(server)).rejects.toThrow(
      "probe cleanup boom",
    );

    expect(probeEnd).toHaveBeenCalledOnce();
    expect(stopWorkers).toHaveBeenCalledOnce();
    servers.pop();
  });

  it("cleans probe pool without starting workers when HTTP bind fails", async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) =>
      blocker.listen(0, "127.0.0.1", () => resolve()),
    );
    servers.push(blocker);
    const blockerAddress = blocker.address() as AddressInfo;

    const probeEnd = vi.fn().mockResolvedValue(undefined);
    const startBackgroundWorkers = vi.fn();

    const logger = buildLogger();
    const server = startOperatorServer({
      config: {
        ...buildTestConfig(),
        port: blockerAddress.port,
      },
      registry: {} as ToolRegistry,
      logger,
      bearerTokens: [],
      dependencyProbes: {},
      backgroundQueueMetrics: null,
      oauthProtectedResource: null,
      oauthTokenVerifier: null,
      backgroundWorkerStarter: startBackgroundWorkers,
      probePool: buildProbePool(probeEnd),
    });

    await once(server, "error");
    await vi.waitFor(() => expect(probeEnd).toHaveBeenCalledOnce());

    expect(startBackgroundWorkers).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "http.listen_failed" }),
      "HTTP server failed; cleaning up resources",
    );

    await closeOperatorServer(server);
    expect(probeEnd).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    servers.splice(servers.indexOf(blocker), 1);
  });
});

function buildTestConfig(): ServiceConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    databaseUrl: "postgres://memory:memory@127.0.0.1:5432/memory_os",
    postgres: {
      pool: {
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      },
    },
    remoteCallTimeoutMs: 10_000,
    vectorBackend: "pgvector",
    qdrant: {
      url: "",
      apiKey: "",
      collectionName: "memory_chunks_v1",
    },
    openai: {
      apiKey: "",
    },
    embedding: {
      provider: "local",
      model: "local-deterministic-v1",
      dimensions: 384,
      version: "v1",
      chunkTargetTokens: 800,
      chunkOverlapTokens: 120,
    },
    backups: {
      directory: "/tmp/akasha-test-backups",
    },
  };
}

function buildLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(() => buildLogger()),
  } as unknown as Logger;
}

function buildProbePool(
  end: PgPool["end"] = vi.fn().mockResolvedValue(undefined) as PgPool["end"],
): PgPool {
  return {
    query: vi.fn(),
    connect: vi.fn(),
    end,
  } as unknown as PgPool;
}

function flushTasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
