import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalServices } from "../../src/application/contracts/tools.js";
import type { AuditLogEntry } from "../../src/application/ports/audit-log.js";
import { createToolRegistry } from "../../src/composition/runtime/tool-registry.js";
import type { Logger } from "../../src/infrastructure/observability/logger.js";
import { createMetricsRegistry } from "../../src/interfaces/http/metrics.js";
import { closeOperatorServer, createOperatorServer } from "../../src/interfaces/http/server.js";

const warnings: Array<Record<string, unknown>> = [];
const logger = {
  info() {},
  warn: (fields: Record<string, unknown>) => void warnings.push(fields),
  error() {},
  child: () => logger,
} as unknown as Logger;

const fingerprint = `token:${createHash("sha256").update("team-token").digest("hex").slice(0, 12)}`;
let server: ReturnType<typeof createOperatorServer> | undefined;
let origin = "";
let rows: AuditLogEntry[];
let store: (entry: AuditLogEntry) => Promise<void>;

beforeEach(async () => {
  rows = [];
  warnings.length = 0;
  store = async (entry) => void rows.push(entry);
  const auditLog = { record: (entry: AuditLogEntry) => store(entry), listByOrganization: async () => [] };
  const record = { id: 7, scopeType: "project", scopeId: "p", content: "text" };
  const services = {
    config: { embedding: {} },
    repository: {
      listMemory: vi.fn(async () => [record, { ...record, id: 9 }]),
      listMemoryForGovernance: vi.fn(async () => [record, { ...record, id: 9 }]),
      getMemoryRecordById: vi.fn(async () => null),
      updateMemoryRecord: vi.fn(async () => null),
    },
  };
  const metrics = createMetricsRegistry();
  const registry = createToolRegistry({
    logger,
    auditLog,
    metrics,
    withCanonicalServices: (async (run: (value: CanonicalServices) => Promise<unknown>) =>
      run(services as unknown as CanonicalServices)) as never,
  });
  server = createOperatorServer({
    logger,
    registry,
    auditLog,
    metrics,
    bearerTokens: [{ token: "team-token", organizationId: "team" }],
    oauthProtectedResource: null,
    oauthTokenVerifier: {
      verify: async (token) =>
        token === "alice-token"
          ? {
              token, authType: "oauth", issuer: "https://issuer.example", subject: "alice",
              organizationId: "team", scopes: ["akasha:read"],
            }
          : null,
    },
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) await closeOperatorServer(server);
});

function send(path: string, body: unknown, token: string) {
  return fetch(origin + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-request-id": "chosen-by-the-client",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

const rest = (route: string, body: unknown, token = "team-token") => send(`/v1/${route}`, body, token);
const mcp = async (name: string, args: unknown, token = "team-token") => {
  const response = await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
  await response.text();
  return response;
};

describe("audit trail of the HTTP server", () => {
  it("names the caller, the memories and the request of a call", async () => {
    const response = await rest("memory/list", { projectKey: "p" });

    expect(response.status).toBe(200);
    expect(rows).toEqual([
      expect.objectContaining({
        organizationId: "team",
        actor: fingerprint,
        tool: "list_memory",
        outcome: "ok",
        requestId: response.headers.get("x-request-id"),
        metadata: { memoryIds: [7, 9], via: "http", address: "127.0.0.1" },
      }),
    ]);
    expect(rows[0]?.requestId).not.toBe("chosen-by-the-client");
  });

  it("names the person and the issuer of an OAuth token on /mcp", async () => {
    await mcp("list_memory", { projectKey: "p" }, "alice-token");

    expect(rows).toEqual([
      expect.objectContaining({
        actor: "oauth:alice",
        metadata: expect.objectContaining({ via: "mcp", issuer: "https://issuer.example" }),
      }),
    ]);
  });

  it("names the changed fields and the target of a failed update, without the text", async () => {
    await rest("memory/update", { memoryId: 7, content: "new private text", tags: ["private-tag"] });

    await vi.waitFor(() => expect(rows).toHaveLength(1));
    expect(rows[0]?.metadata).toMatchObject({ memoryIds: [7], changedFields: ["content", "tags"] });
    expect(JSON.stringify(rows)).not.toMatch(/private/);
  });

  it.each([["REST", () => rest("memory/list", { projectKey: "p", organizationId: "other" })],
    ["MCP", () => mcp("list_memory", { projectKey: "p", organizationId: "other" })]])(
    "records a call for another organization in the log of the caller: %s",
    async (_name, call) => {
      await call();

      await vi.waitFor(() => expect(rows).toHaveLength(1));
      expect(rows[0]).toMatchObject({
        organizationId: "team",
        actor: fingerprint,
        outcome: "error",
        metadata: { denied: true, requestedOrganizationId: "other" },
      });
    },
  );

  it.each([["REST", () => rest("audit/list", {}, "alice-token")], ["MCP", () => mcp("list_audit_log", {}, "alice-token")]])(
    "records a call beyond the scope of the token: %s",
    async (_name, call) => {
      await call();

      await vi.waitFor(() => expect(rows).toHaveLength(1));
      expect(rows[0]).toMatchObject({ actor: "oauth:alice", tool: "list_audit_log", errorMessage: "insufficient_scope" });
      expect(await (await fetch(`${origin}/metrics`)).text()).toContain(
        'akasha_tool_calls_total{tool="list_audit_log",outcome="denied"} 1',
      );
    },
  );

  it("logs wrong tokens without the token and without a flood", async () => {
    for (let i = 0; i < 15; i += 1) expect((await rest("memory/list", {}, "wrong-token")).status).toBe(401);

    const rejected = warnings.filter(({ event }) => event === "auth.rejected");
    expect(rejected).toHaveLength(10);
    expect(rejected[0]).toMatchObject({ address: "127.0.0.1", path: "/v1/memory/list" });
    expect(JSON.stringify(warnings)).not.toContain("wrong-token");
    expect(rows).toEqual([]);
  });

  it("answers after the row is stored, and still answers when it cannot be stored", async () => {
    let stored = false;
    store = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      stored = true;
    };
    await rest("memory/list", { projectKey: "p" });
    expect(stored).toBe(true);

    store = async () => { throw new Error("audit database down"); };
    expect((await rest("memory/list", { projectKey: "p" })).status).toBe(200);
    expect(await (await fetch(`${origin}/metrics`)).text()).toContain("akasha_audit_write_failures_total 1");
  });
});
