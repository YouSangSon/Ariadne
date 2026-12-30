import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalServices } from "../../src/application/contracts/tools.js";
import type { AuditLogEntry } from "../../src/application/ports/audit-log.js";
import { createToolRegistry } from "../../src/composition/runtime/tool-registry.js";
import type { Logger } from "../../src/infrastructure/observability/logger.js";
import { loadBearerTokens } from "../../src/interfaces/http/middleware/bearer-auth.js";
import { TOOL_ROUTES } from "../../src/interfaces/mcp/tool-schemas.js";
import { createMetricsRegistry } from "../../src/interfaces/http/metrics.js";
import { closeOperatorServer, createOperatorServer } from "../../src/interfaces/http/server.js";

const warnings: Array<Record<string, unknown>> = [];
const logged: unknown[] = [];
const logger = {
  info: (fields: unknown) => void logged.push(fields),
  warn: (fields: Record<string, unknown>) => void warnings.push(fields),
  error: (fields: { err?: unknown }) => void logged.push(fields, String(fields.err)),
  child: (fields: unknown) => {
    logged.push(fields);
    return logger;
  },
} as unknown as Logger;

const fingerprint = `token:${createHash("sha256").update("team-token").digest("hex").slice(0, 12)}`;
const awsKey = ["AKIA", "Z3MGQ7RT5WXN2KPL"].join("");
let server: ReturnType<typeof createOperatorServer> | undefined;
let origin = "";
let rows: AuditLogEntry[];
let store: (entry: AuditLogEntry) => Promise<void>;

beforeEach(async () => {
  rows = [];
  warnings.length = 0;
  logged.length = 0;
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
    bearerTokens: [{ token: "team-token", organizationId: "team" }, { token: "open-token" }, ...loadBearerTokens({ MEMORY_API_TOKENS: "reader:team:read,writer:team:write,boss:team:admin" })],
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

  it.each([
    ["a tag", "memory/tag", { memoryId: 7, tags: [awsKey] }],
    ["a project key", "memory/list", { projectKey: awsKey }],
    ["a search", "memory/search", { projectKey: "p", query: `why does ${awsKey} fail` }],
    ["an organization", "memory/list", { projectKey: "p", organizationId: awsKey }, "open-token"],
  ])("refuses a secret in %s and stores or logs it nowhere", async (_name, route, body, token = "team-token") => {
    const response = await rest(route, body, token);

    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/secret-shaped/);
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    expect(rows[0]).toMatchObject({ outcome: "error", errorMessage: expect.stringContaining("secret-shaped") });
    expect(JSON.stringify([rows, logged])).not.toContain(awsKey);
  });

  it.each([
    ["a secret", () => awsKey],
    ["a NUL character", () => "other\0"],
    ["a cut that splits a character", () => `${"o".repeat(199)}\u{1f600}`],
    ["a secret as a field name", () => "other", () => ({ [awsKey]: 1 })],
    ["text for a flag", () => "other", () => ({ dryRun: "x".repeat(5_000) })],
  ])("records a denied call with %s, without that text", async (_name, organization, extra = () => ({})) => {
    const body = { organizationId: organization(), memoryId: 7, content: "c", ...extra() };
    expect((await rest("memory/update", body)).status).toBe(403);
    await mcp("update_memory", body);

    await vi.waitFor(() => expect(rows).toHaveLength(2));
    for (const row of rows) expect(row).toMatchObject({ organizationId: "team", metadata: { denied: true } });
    expect(JSON.stringify([rows, logged])).not.toMatch(new RegExp(`${awsKey}|u0000|ud83d|x{100}`));
  });

  it.each([
    ["an object", { memoryId: { toString: 0 } }],
    ["a nested list", { memoryIds: [[{ toString: 0 }], 7] }],
  ])("records a denied call whose ID is %s", async (_name, body) => {
    expect((await rest("memory/delete", body, "reader")).status).toBe(403);
    expect((await rest("memory/list", { ...body, organizationId: "other" })).status).toBe(403);
    await vi.waitFor(() => expect(rows).toHaveLength(2));
    for (const row of rows) expect(row.metadata).toMatchObject({ denied: true });
  });

  it("stores a bounded part of the IDs that a denied call names", async () => {
    const memoryIds = Array.from({ length: 50_000 }, (_, index) => index + 1);
    expect((await rest("memory/delete", { memoryIds }, "reader")).status).toBe(403);
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    expect(rows[0]?.metadata).toMatchObject({ memoryIds: memoryIds.slice(0, 100), memoryIdsCount: 50_000 });
  });

  it("names the organization that only the header asked for", async () => {
    const response = await fetch(`${origin}/v1/memory/list`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer team-token", "x-organization-id": "other" },
      body: JSON.stringify({ projectKey: "p", organizationId: "team" }),
    });
    expect(response.status).toBe(403);
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    expect(rows[0]?.metadata).toMatchObject({ denied: true, requestedOrganizationId: "other" });
  });

  it.each(["a\0b", "half of a pair \ud83d"])("answers 400 to text that Postgres cannot store: %j", async (projectKey) => {
    expect((await rest("memory/list", { projectKey })).status).toBe(400);
  });

  it("limits a static token to the tools of its role on /v1 and /mcp", async () => {
    const readTools = ["search_memory", "build_context_pack", "compact_memory", "list_memory", "inspect_memory_graph",
      "inspect_memory_impact", "get_goal_run", "list_goal_runs", "build_goal_context", "check_repeat_attempt"];
    const writeTools = [...readTools, "add_memory", "start_goal_run", "record_iteration", "complete_goal_run", "abandon_goal_run"];
    const allTools = TOOL_ROUTES.map(({ name }) => name as string).sort();

    const input = {
      organizationId: "team", projectKey: "p", memoryId: 7, content: "c", title: "t", query: "q", task: "t", goal: "g", goalRunId: 1, attempt: "a", scope: "project",
      outcome: "success", tags: ["t"], archiveIds: [1], changedMemoryIds: [7], kind: "decision", memoryType: "semantic",
    };
    // Fields that mean something else in these two tools.
    const own: Record<string, object> = { inspect_memory_graph: { kind: "path" }, list_audit_log: { outcome: "ok" } };
    for (const [token, tools] of [["reader", readTools], ["writer", writeTools], ["boss", allTools], ["team-token", allTools]] as const) {
      const allowed: string[] = [];
      for (const { path, name } of TOOL_ROUTES) {
        const denied = (await send(path, {}, token)).status === 403;
        const answer = await (await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...input, ...own[name] } } }, token)).text();
        expect(answer).not.toMatch(/Invalid arguments/);
        expect([name, answer.includes("insufficient_scope")]).toEqual([name, denied]);
        if (!denied) allowed.push(name);
      }
      expect(allowed.sort()).toEqual([...tools].sort());
    }
    expect((await rest("memory/compact", { projectKey: "p", dryRun: false }, "writer")).status).toBe(403);
  });

  it("refuses a batch of over 100 messages before it records one denied call", async () => {
    const batch = (size: number) => send("/mcp", Array.from({ length: size }, (_, id) => (
      { jsonrpc: "2.0", id, method: "tools/call", params: { name: "delete_memory", arguments: { memoryId: 1 } } })), "reader");
    const refused = await batch(5_000);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: -32600 } });
    expect((await batch(1)).status).toBe(403);
    await vi.waitFor(() => expect(rows).toHaveLength(1));
  });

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
