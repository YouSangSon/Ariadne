import { once } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolRegistry } from "../../src/application/contracts/tools.js";
import { createToolRegistry } from "../../src/composition/runtime/tool-registry.js";
import { CallerError } from "../../src/domain/errors.js";
import { assertOrganizationId } from "../../src/domain/policies/assert-organization-id.js";
import type { DependencyProbes } from "../../src/infrastructure/health/check-dependencies.js";
import type { Logger } from "../../src/infrastructure/observability/logger.js";
import {
  closeOperatorServer,
  createOperatorServer,
} from "../../src/interfaces/http/server.js";

const DRIVER_ERROR = 'password authentication failed for user "svc_memory" at 10.0.0.5:5432';

const warn = vi.fn();
const logger = { info() {}, warn, error() {}, child: () => logger } as unknown as Logger;
let server: ReturnType<typeof createOperatorServer> | undefined;
let origin = "";

async function start(
  registry: ToolRegistry,
  dependencyProbes?: DependencyProbes,
): Promise<void> {
  server = createOperatorServer({
    logger,
    registry,
    dependencyProbes,
    bearerTokens: ["token-a"],
    oauthProtectedResource: null,
    oauthTokenVerifier: null,
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function post(route: string, body: unknown): Promise<Response> {
  return fetch(origin + route, {
    method: "POST",
    headers: {
      authorization: "Bearer token-a",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
}

function rpc(method: string, params: unknown): Promise<Response> {
  return post("/mcp", { jsonrpc: "2.0", id: 1, method, params });
}

afterEach(async () => {
  if (server) await closeOperatorServer(server);
  server = undefined;
  warn.mockClear();
});

describe("a failure that the caller cannot correct", () => {
  const failing = {
    list_memory: async () => { throw new Error(DRIVER_ERROR); },
    search_memory: async () => { throw new Error(DRIVER_ERROR); },
  } as unknown as ToolRegistry;

  it.each([
    ["an MCP tool", "tools/call", { name: "list_memory", arguments: { projectKey: "p" } }],
    ["an MCP resource", "resources/read", { uri: "akasha://memory/recent/p" }],
  ])("reaches the client of %s without the driver text", async (_label, method, params) => {
    await start(failing);

    const text = await (await rpc(method, params)).text();

    expect(text).toContain("internal server error");
    expect(text).not.toMatch(/svc_memory|10\.0\.0\.5/);
  });

  it("answers /readyz with the failed check only and logs the reason", async () => {
    await start(failing, {
      postgres: async () => { throw new Error(DRIVER_ERROR); },
      qdrant: async () => {},
    });

    const res = await fetch(`${origin}/readyz`);
    const text = await res.text();

    expect(res.status).toBe(503);
    expect(JSON.parse(text)).toEqual({
      success: false,
      data: {
        status: "fail",
        checks: [
          { name: "postgres", status: "fail", durationMs: expect.any(Number) },
          { name: "qdrant", status: "ok", durationMs: expect.any(Number) },
        ],
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "readyz.failed", check: "postgres", reason: DRIVER_ERROR }),
      expect.any(String),
    );
  });

  it("logs a lasting outage once, not once for every probe", async () => {
    let up = false;
    await start(failing, {
      postgres: async () => { if (!up) throw new Error(DRIVER_ERROR); },
    });
    const probe = async (): Promise<number> => (await fetch(`${origin}/readyz`)).status;

    expect([await probe(), await probe(), await probe()]).toEqual([503, 503, 503]);
    expect(warn).toHaveBeenCalledTimes(1);

    up = true;
    expect(await probe()).toBe(200);
    up = false;
    expect(await probe()).toBe(503);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("an overloaded server", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("refuses tool calls above the limit at once and still answers the probes", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_IN_PROGRESS", "1");
    let finish!: () => void;
    let first!: Promise<Response>;
    await new Promise<void>((started) => {
      void start({
        list_memory: () => new Promise((resolve) => { finish = () => resolve({ ok: true }); started(); }),
      } as unknown as ToolRegistry).then(() => { first = post("/v1/memory/list", { projectKey: "p" }); });
    });

    const refused = await post("/v1/memory/list", { projectKey: "p" });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toMatchObject({ error: { code: "busy" } });
    expect(await (await rpc("tools/call", { name: "list_memory", arguments: { projectKey: "p" } })).text())
      .toContain("the server is handling too many requests; try again");
    expect((await fetch(`${origin}/healthz`)).status).toBe(200);
    expect((await fetch(`${origin}/readyz`)).status).toBe(200);
    const metrics = await (await fetch(`${origin}/metrics`)).text();
    expect(metrics).toContain("\nakasha_tool_calls_in_progress 1\n");
    expect(metrics).toContain('\nakasha_tool_calls_total{tool="list_memory",outcome="busy"} 2\n');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "tool.overloaded", tool: "list_memory" }), expect.any(String));

    finish();
    expect((await first).status).toBe(200);
    expect(await (await fetch(`${origin}/metrics`)).text()).toContain("\nakasha_tool_calls_in_progress 0\n");
  });

  it("keeps the place of a tool that still runs after its client left", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_IN_PROGRESS", "1");
    let finish!: () => void;
    const leave = new AbortController();
    await new Promise<void>((started) => {
      void start({
        list_memory: () => new Promise((resolve) => { finish = () => resolve({ ok: true }); started(); }),
      } as unknown as ToolRegistry).then(() => fetch(`${origin}/v1/memory/list`, {
        method: "POST", headers: { authorization: "Bearer token-a" }, body: '{"projectKey":"p"}', signal: leave.signal,
      }).catch(() => undefined));
    });
    leave.abort();
    expect((await post("/v1/memory/list", { projectKey: "p" })).status).toBe(503);
    finish();
  });

  it("is not reached by callers without a token or with an unfinished body", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_IN_PROGRESS", "1");
    await start({ list_memory: async () => ({ ok: true }) } as unknown as ToolRegistry);
    const port = (server!.address() as AddressInfo).port;
    const send = async (text: string): Promise<Socket> => {
      const socket = connect(port, "127.0.0.1");
      await once(socket, "connect");
      socket.pause().write(text);
      return socket;
    };
    const request = (route: string, authorization: string) =>
      `POST ${route} HTTP/1.1\r\nHost: 127.0.0.1\r\n${authorization}Content-Length: 20\r\n\r\n{`;
    const sockets = await Promise.all([
      send("GET /admin/memory HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".repeat(200)), // its answers stay unread
      send(request("/v1/memory/list", "")),
      send(request("/v1/memory/list", "Authorization: Bearer token-a\r\n")),
      send(request("/mcp", "Authorization: Bearer token-a\r\n")),
    ]);
    try {
      await vi.waitFor(async () => expect(await (await fetch(`${origin}/metrics`)).text()).toMatch(/route="\/admin\/memory"/));
      expect((await post("/v1/memory/list", { projectKey: "p" })).status).toBe(200);
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  });

  it("answers 413 to a client that sends its whole body before it reads", async () => {
    await start({} as ToolRegistry);
    const answers = await Promise.all(Array.from({ length: 12 }, async (_, index) =>
      (await post(index % 2 ? "/v1/memory/list" : "/mcp", { text: "x".repeat(3_000_000) })).status));
    expect(answers).toEqual(answers.map(() => 413));
  });

  it("rejects a limit that is not a positive integer", () => {
    vi.stubEnv("MAX_TOOL_CALLS_IN_PROGRESS", "none");
    expect(() => createOperatorServer({ logger, registry: {} as ToolRegistry, bearerTokens: ["a"], oauthProtectedResource: null }))
      .toThrow("MAX_TOOL_CALLS_IN_PROGRESS must be a positive integer");
  });

  it("answers busy, not an internal error, when no database connection becomes free", async () => {
    const waitedTooLong = async () => { throw new Error("timeout exceeded when trying to connect"); }; // the text of pg-pool
    await start({ list_memory: waitedTooLong } as unknown as ToolRegistry);

    const res = await post("/v1/memory/list", { projectKey: "p" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(await res.json()).toEqual({ success: false, error: { code: "busy", message: "the server is busy; try again" } });
    expect(await (await rpc("tools/call", { name: "list_memory", arguments: { projectKey: "p" } })).text())
      .toContain("the server is busy; try again");
  });
});

describe("a database that this build does not open", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("keeps /readyz at 503 with a schema check", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://memory:memory@127.0.0.1:1/none");
    server = createOperatorServer({
      logger, dependencyProbes: { postgres: async () => {} }, bearerTokens: ["token-a"], oauthProtectedResource: null,
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));

    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      data: { status: "fail", checks: [{ name: "postgres", status: "ok" }, { name: "schema", status: "fail" }] },
    });
  });
});

describe("the code of an error", () => {
  it("names an internal error, a wrong token and an unknown route", async () => {
    await start({ list_memory: async () => { throw new Error("no"); } } as unknown as ToolRegistry);
    expect(await (await post("/v1/memory/list", { projectKey: "p" })).json()).toMatchObject({ error: { code: "internal_error" } });
    expect(await (await post("/v1/nowhere", {})).json()).toMatchObject({ error: { code: "not_found" } });
    expect(await (await fetch(`${origin}/v1/memory/list`, { method: "POST" })).json()).toMatchObject({ error: { code: "unauthorized" } });
  });
});

describe("a call that the caller can correct", () => {
  const registry = createToolRegistry({
    logger,
    auditLog: { record: async () => {}, listByOrganization: async () => [] },
    withCanonicalServices: async () => { throw new Error("must not be reached"); },
  });

  it.each([
    ["add_memory", "/v1/memory", { kind: "fact", content: "x" }, "projectKey is required"],
    ["list_memory", "/v1/memory/list", {}, "projectKey is required"],
    ["reindex_memory", "/v1/memory/reindex", { projectKey: "p" }, "organizationId"],
    ["inspect_memory_impact", "/v1/memory/impact", { scope: "project", projectKey: "p" }, "changedMemoryIds or changedSourceRefs"],
    ["update_memory", "/v1/memory/update", { memoryId: 7, revalidation: null }, "expectedRecordDigest"],
  ])("tells the caller of %s what is wrong on both interfaces", async (tool, route, input, message) => {
    await start(registry);

    const rest = await post(route, input);
    expect({ status: rest.status, text: await rest.text() }).toEqual({
      status: 400,
      text: expect.stringContaining(message),
    });
    const mcp = await (await rpc("tools/call", { name: tool, arguments: input })).text();
    expect(mcp).toContain(message);
    expect(mcp).not.toContain("internal server error");
  });

  it.each([
    ["invalid", 400, "invalid_request"],
    ["forbidden", 403, "forbidden"],
    ["not_found", 404, "not_found"],
    ["conflict", 409, "conflict"],
    ["rate_limited", 429, "rate_limited"],
    ["busy", 503, "busy"],
  ] as const)("answers a call that is %s with %i, the code %s and its message", async (reason, status, code) => {
    await start({
      list_memory: async () => { throw new CallerError("what to change", reason); },
    } as unknown as ToolRegistry);

    const rest = await post("/v1/memory/list", { projectKey: "p" });
    expect({ status: rest.status, body: await rest.json() }).toEqual({
      status,
      body: { success: false, error: { code, message: "what to change" } },
    });
    const mcp = await rpc("tools/call", { name: "list_memory", arguments: { projectKey: "p" } });
    expect(await mcp.text()).toContain("what to change");
  });

  it("names the missing organization", () => {
    expect(() => assertOrganizationId(undefined, false, "listMemory")).toThrow(CallerError);
  });
});
