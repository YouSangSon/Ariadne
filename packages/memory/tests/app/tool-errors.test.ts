import type { AddressInfo } from "node:net";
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
    ["invalid", 400],
    ["forbidden", 403],
    ["not_found", 404],
    ["conflict", 409],
    ["rate_limited", 429],
    ["busy", 503],
  ] as const)("answers a call that is %s with %i and its message", async (reason, status) => {
    await start({
      list_memory: async () => { throw new CallerError("what to change", reason); },
    } as unknown as ToolRegistry);

    const rest = await post("/v1/memory/list", { projectKey: "p" });
    expect({ status: rest.status, body: await rest.json() }).toEqual({
      status,
      body: { success: false, error: { message: "what to change" } },
    });
    const mcp = await rpc("tools/call", { name: "list_memory", arguments: { projectKey: "p" } });
    expect(await mcp.text()).toContain("what to change");
  });

  it("names the missing organization", () => {
    expect(() => assertOrganizationId(undefined, false, "listMemory")).toThrow(CallerError);
  });
});
