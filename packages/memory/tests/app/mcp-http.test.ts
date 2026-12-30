import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveServiceConfig, type ServiceConfig } from "../../src/infrastructure/configuration/config.js";
import { goalRunRegistryStubs } from "../fixtures/goal-run-stubs.js";
import { IdentityProviderUnavailableError, type BearerToken } from "../../src/interfaces/http/middleware/bearer-auth.js";
import type { OAuthTokenVerifier } from "../../src/interfaces/http/middleware/bearer-auth.js";
import {
  createTokenBucketLimiter,
  type RateLimiter,
} from "../../src/interfaces/http/middleware/rate-limit.js";
import type { OAuthProtectedResourceConfig } from "../../src/interfaces/http/oauth-protected-resource.js";
import { createOperatorServer } from "../../src/interfaces/http/server.js";
import type { ToolRegistry } from "../../src/application/contracts/tools.js";

type ServerHandle = { baseUrl: string; close: () => Promise<void> };
type RawHttpResponse = { status: number; body: string };

const oauthProtectedResource: OAuthProtectedResourceConfig = {
  metadataUrl:
    "https://akasha.example.com/.well-known/oauth-protected-resource/mcp",
  metadata: {
    resource: "https://akasha.example.com/mcp",
    authorization_servers: ["https://auth.example.com/"],
    bearer_methods_supported: ["header"],
    scopes_supported: ["akasha:memory"],
  },
};

function buildRegistry(): ToolRegistry {
  return {
    ...goalRunRegistryStubs(),
    add_memory: vi.fn().mockResolvedValue({
      ok: true,
      memoryId: "1",
      summary: "added",
    }),
    search_memory: vi.fn().mockResolvedValue({
      ok: true,
      projectKey: "p",
      query: "q",
      results: [],
    }),
    build_context_pack: vi.fn().mockResolvedValue({
      ok: true,
      projectKey: "p",
      packMarkdown: "# Context Pack",
      selectedMemoryIds: [],
      selectionRationale: [],
      sections: {
        project_summary: [],
        recent_decisions: [],
        constraints: [],
        open_questions: [],
        relevant_notes: [],
      },
    }),
    reindex_memory: vi.fn().mockResolvedValue({
      ok: true,
      projectKey: "p",
      scopes: [],
      chunkCount: 0,
    }),
    compact_memory: vi.fn().mockResolvedValue({
      ok: true,
      projectKey: "p",
      dryRun: true,
      archivedIds: [],
      mergedIds: [],
      duplicateGroups: [],
      decayCandidates: [],
      promotionCandidates: [],
      summary: "noop",
    }),
    list_memory: vi.fn().mockResolvedValue({
      ok: true,
      scopeType: "project",
      scopeId: "p",
      memories: [],
      suspiciousMemoryIds: [],
    }),
    inspect_memory_impact: vi.fn(),
    inspect_memory_graph: vi.fn().mockResolvedValue({
      ok: true,
      scopeType: "project",
      scopeId: "p",
      entities: [],
      relationships: [],
    }),
    update_memory: vi.fn().mockResolvedValue({
      ok: true,
      updated: true,
      memory: undefined,
    }),
    delete_memory: vi.fn().mockResolvedValue({
      ok: true,
      archived: true,
      qdrantPointsDeleted: 0,
      qdrantPointsPending: 0,
    }),
    tag_memory: vi.fn().mockResolvedValue({
      ok: true,
      updated: true,
      memory: undefined,
    }),
    list_audit_log: vi.fn().mockResolvedValue({
      ok: true,
      organizationId: "org-a",
      entries: [],
    }),
    unarchive_memory: vi.fn().mockResolvedValue({
      ok: true,
      outcomes: [],
      restoredCount: 0,
      skippedCount: 0,
      failedCount: 0,
    }),
  };
}

async function startServer(
  tokens: ReadonlyArray<string | BearerToken>,
  registry = buildRegistry(),
  oauthProtectedResource: OAuthProtectedResourceConfig | null = null,
  rateLimiter?: RateLimiter,
  oauthTokenVerifier?: OAuthTokenVerifier | null,
  config?: ServiceConfig,
): Promise<ServerHandle & { registry: ToolRegistry }> {
  const server = createOperatorServer({
    config,
    registry,
    bearerTokens: tokens,
    oauthProtectedResource,
    rateLimiter,
    ...(oauthTokenVerifier !== undefined ? { oauthTokenVerifier } : {}),
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address() as AddressInfo;
  return {
    registry,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function buildTestConfig(host: string): ServiceConfig {
  return resolveServiceConfig({
    env: {
      HOST: host,
      PORT: "1",
      DATABASE_URL: "postgres://memory:memory@127.0.0.1:5432/memory_os",
      VECTOR_BACKEND: "pgvector",
      EMBEDDING_PROVIDER: "local",
    },
  });
}

function postMcpRaw(input: {
  baseUrl: string;
  hostHeader?: string;
  token?: string;
  body?: unknown;
}): Promise<RawHttpResponse> {
  const url = new URL(input.baseUrl);
  const body = JSON.stringify(
    input.body ?? {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "host-test", version: "1.0.0" },
      },
    },
  );

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "content-length": Buffer.byteLength(body).toString(),
  };
  if (input.hostHeader !== undefined) {
    headers.host = input.hostHeader;
  }
  if (input.token) {
    headers.authorization = `Bearer ${input.token}`;
  }

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: "/mcp",
        method: "POST",
        setHost:
          input.hostHeader === undefined || input.hostHeader === ""
            ? false
            : undefined,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function connectMcp(baseUrl: string, token?: string): Promise<Client> {
  const client = new Client({ name: "akasha-http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${baseUrl}/mcp`),
    {
      requestInit: token
        ? { headers: { authorization: `Bearer ${token}` } }
        : undefined,
    },
  );
  await client.connect(transport);
  return client;
}

describe("Streamable HTTP /mcp", () => {
  let handle: (ServerHandle & { registry: ToolRegistry }) | undefined;

  afterEach(async () => {
    await handle?.close();
  });

  it("requires bearer auth when tokens are configured", async () => {
    handle = await startServer(["token-a"]);
    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer realm="akasha"');
  });

  it("adds OAuth protected-resource discovery to /mcp 401 JSON-RPC responses", async () => {
    handle = await startServer(["token-a"], buildRegistry(), oauthProtectedResource);

    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://akasha.example.com/.well-known/oauth-protected-resource/mcp", scope="akasha:memory"',
    );
    const body = (await res.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
      id: null;
    };
    expect(body.error).toEqual({ code: -32001, message: "Unauthorized" });
  });

  it("keeps rate limiting active for /mcp requests when OAuth discovery is configured", async () => {
    const rateLimiter = createTokenBucketLimiter({
      capacity: 1,
      windowMs: 60_000,
      now: () => 0,
    });
    handle = await startServer(
      ["token-a"],
      buildRegistry(),
      oauthProtectedResource,
      rateLimiter,
    );

    const first = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{",
    });
    expect(first.status).toBe(400);

    const second = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{",
    });

    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    const body = (await second.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
      id: null;
    };
    expect(body.error).toEqual({ code: -32002, message: "Rate limit exceeded" });
  });

  it("serves MCP tools over Streamable HTTP with structuredContent", async () => {
    handle = await startServer(["token-a"]);
    const client = await connectMcp(handle.baseUrl, "token-a");

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("search_memory");

    const result = await client.callTool({
      name: "search_memory",
      arguments: { organizationId: "org-a", projectKey: "p", query: "q" },
    });
    expect(result.structuredContent).toEqual({
      ok: true,
      projectKey: "p",
      query: "q",
      results: [],
    });

    await client.close();
  });

  it("serves MCP resources and prompts over Streamable HTTP", async () => {
    handle = await startServer(["token-a"]);
    const client = await connectMcp(handle.baseUrl, "token-a");

    const resources = await client.listResourceTemplates();
    expect(resources.resourceTemplates.map((resource) => resource.name)).toEqual(
      expect.arrayContaining(["recent-project-memory", "context-pack"]),
    );

    const resource = await client.readResource({
      uri: "akasha://memory/recent/p?query=q",
    });
    expect(resource.contents[0]).toEqual(
      expect.objectContaining({
        uri: "akasha://memory/recent/p?query=q",
        mimeType: "application/json",
      }),
    );

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((prompt) => prompt.name)).toEqual(
      expect.arrayContaining(["akasha_session_start", "akasha_store_memory"]),
    );

    const prompt = await client.getPrompt({
      name: "akasha_store_memory",
      arguments: {
        projectKey: "p",
        kind: "decision",
        content: "Decision: keep MCP resources read-only.",
      },
    });
    expect(prompt.messages[0]?.content).toEqual(
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("keep MCP resources read-only"),
      }),
    );

    await client.close();
  });

  it("rejects non-loopback browser origins", async () => {
    handle = await startServer(["token-a"]);
    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        origin: "https://evil.example",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });

    expect(res.status).toBe(403);
  });

  it("rejects invalid Host before auth, rate limiting, or registry work when loopback validation is enabled", async () => {
    const registry = buildRegistry();
    const oauthVerifier: OAuthTokenVerifier = {
      verify: vi.fn().mockResolvedValue({
        token: "oauth-read",
        authType: "oauth",
        scopes: ["akasha:memory"],
      }),
    };
    const rateLimiter: RateLimiter = {
      check: vi.fn().mockReturnValue({
        allowed: true,
        remaining: 1,
        retryAfterMs: 0,
      }),
    };
    handle = await startServer(
      [],
      registry,
      null,
      rateLimiter,
      oauthVerifier,
      buildTestConfig("127.0.0.1"),
    );

    const res = await postMcpRaw({
      baseUrl: handle.baseUrl,
      hostHeader: "evil.example",
      token: "oauth-read",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search_memory",
          arguments: { organizationId: "org-a", projectKey: "p", query: "q" },
        },
      },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Invalid Host: evil.example" },
      id: null,
    });
    expect(oauthVerifier.verify).not.toHaveBeenCalled();
    expect(rateLimiter.check).not.toHaveBeenCalled();
    expect(registry.search_memory).not.toHaveBeenCalled();
  });

  it("rejects empty Host when loopback validation is enabled", async () => {
    handle = await startServer(
      ["token-a"],
      buildRegistry(),
      null,
      undefined,
      null,
      buildTestConfig("127.0.0.1"),
    );

    const res = await postMcpRaw({
      baseUrl: handle.baseUrl,
      hostHeader: "",
      token: "token-a",
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Missing Host header" },
      id: null,
    });
  });

  it("accepts valid loopback Host values when loopback validation is enabled", async () => {
    handle = await startServer(
      ["token-a"],
      buildRegistry(),
      null,
      undefined,
      null,
      buildTestConfig("127.0.0.1"),
    );
    const port = new URL(handle.baseUrl).port;

    const res = await postMcpRaw({
      baseUrl: handle.baseUrl,
      hostHeader: `localhost:${port}`,
      token: "token-a",
    });

    expect(res.status).toBe(200);
  });

  it("does not reject non-loopback deployments by Host when validation is disabled", async () => {
    handle = await startServer(
      ["token-a"],
      buildRegistry(),
      null,
      undefined,
      null,
      buildTestConfig("0.0.0.0"),
    );

    const res = await postMcpRaw({
      baseUrl: handle.baseUrl,
      hostHeader: "evil.example",
    });

    expect(res.status).toBe(401);
  });

  it("returns a failed MCP tool result when a bound token org disagrees with the call", async () => {
    handle = await startServer([
      { token: "bound-token", organizationId: "org-a" },
    ]);
    const client = await connectMcp(handle.baseUrl, "bound-token");

    const result = await client.callTool({
      name: "search_memory",
      arguments: {
        organizationId: "org-b",
        projectKey: "p",
        query: "q",
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "organizationId mismatch: token is bound to a different organization",
      },
    ]);
    expect(handle.registry.search_memory).not.toHaveBeenCalled();

    await client.close();
  });

  it("accepts MCP tool calls when a bound token org matches after trimming", async () => {
    handle = await startServer([
      { token: "bound-token", organizationId: "org-a" },
    ]);
    const client = await connectMcp(handle.baseUrl, "bound-token");

    const result = await client.callTool({
      name: "search_memory",
      arguments: {
        organizationId: " org-a ",
        projectKey: "p",
        query: "q",
      },
    });
    await client.close();

    expect(result.isError).not.toBe(true);
    expect(handle.registry.search_memory).toHaveBeenCalledWith({
      organizationId: "org-a",
      projectKey: "p",
      query: "q",
    });
  });

  it("injects the bound token org into MCP tool calls that omit organizationId", async () => {
    handle = await startServer([
      { token: "bound-token", organizationId: "org-a" },
    ]);
    const client = await connectMcp(handle.baseUrl, "bound-token");

    const result = await client.callTool({
      name: "search_memory",
      arguments: {
        projectKey: "p",
        query: "q",
      },
    });

    expect(result.isError).not.toBe(true);
    expect(handle.registry.search_memory).toHaveBeenCalledWith({
      organizationId: "org-a",
      projectKey: "p",
      query: "q",
    });

    await client.close();
  });

  describe("x-organization-id", () => {
    const call = async (headers: Record<string, string>, args: Record<string, unknown> = {}, name = "search_memory") => {
      const res = await fetch(`${handle!.baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { projectKey: "p", query: "q", ...args } } }),
      });
      return { status: res.status, text: await res.text() };
    };

    it("names the organization of a call without one, with or without a token", async () => {
      for (const [tokens, authorization] of [[[], {}], [["free-token"], { authorization: "Bearer free-token" }]] as const) {
        handle = await startServer(tokens);
        await call({ ...authorization, "x-organization-id": " org-a " });
        expect(handle.registry.search_memory).toHaveBeenCalledWith({ organizationId: "org-a", projectKey: "p", query: "q" });
        await handle.close();
      }
      handle = undefined;
    });

    it("wins over the argument, as on the REST routes", async () => {
      handle = await startServer(["free-token"]);
      await call({ authorization: "Bearer free-token", "x-organization-id": "org-a" }, { organizationId: "org-b" });
      expect(handle.registry.search_memory).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-a" }));
    });

    it("is refused when the token is bound to another organization", async () => {
      handle = await startServer([{ token: "bound-token", organizationId: "org-a" }]);
      for (const name of ["search_memory", "list_workspace_roots"]) {
        const { text } = await call({ authorization: "Bearer bound-token", "x-organization-id": "org-b" }, {}, name);
        expect(text).toContain("organizationId mismatch");
      }
      expect(handle.registry.search_memory).not.toHaveBeenCalled();
    });

    it("must not be blank", async () => {
      handle = await startServer(["free-token"]);
      const { status, text } = await call({ authorization: "Bearer free-token", "x-organization-id": " " });
      expect(status).toBe(400);
      expect(text).toContain("x-organization-id must contain non-whitespace text");
      expect(handle.registry.search_memory).not.toHaveBeenCalled();
    });
  });

  it("answers 503, not 401, on every route while the authorization server is unavailable", async () => {
    handle = await startServer([], buildRegistry(), oauthProtectedResource, undefined, {
      verify: () => Promise.reject(new IdentityProviderUnavailableError("cannot load the keys")),
    });
    for (const path of ["/mcp", "/v1/memory/search"]) {
      const res = await fetch(`${handle.baseUrl}${path}`, {
        method: "POST",
        headers: { authorization: "Bearer jwt", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: "{}",
      });
      expect(res.status, path).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.text()).not.toContain("cannot load the keys");
    }
  });

  it("counts every message of a batch against the rate limit", async () => {
    handle = await startServer(["token-a"], buildRegistry(), null,
      createTokenBucketLimiter({ capacity: 5, windowMs: 60_000, now: () => 0 }));
    const batch = async (size: number) => {
      const res = await fetch(`${handle!.baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer token-a", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(Array.from({ length: size }, (_, id) => ({
          jsonrpc: "2.0", id, method: "tools/call", params: { name: "search_memory", arguments: { projectKey: "p", query: "q" } },
        }))),
      });
      await res.text();
      return res;
    };

    expect((await batch(3)).status).toBe(200);
    const refused = await batch(3);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("12");
    expect(handle.registry.search_memory).toHaveBeenCalledTimes(3);
  });

  it("accepts OAuth tokens for MCP tool calls and enforces scopes", async () => {
    const oauthVerifier: OAuthTokenVerifier = {
      verify: vi.fn().mockResolvedValue({
        token: "oauth-read",
        authType: "oauth",
        scopes: ["akasha:read"],
        organizationId: "org-oauth",
      }),
    };
    handle = await startServer(
      [],
      buildRegistry(),
      oauthProtectedResource,
      undefined,
      oauthVerifier,
    );
    const client = await connectMcp(handle.baseUrl, "oauth-read");

    const search = await client.callTool({
      name: "search_memory",
      arguments: { projectKey: "p", query: "q" },
    });
    expect(search.isError).not.toBe(true);
    expect(handle.registry.search_memory).toHaveBeenCalledWith({
      organizationId: "org-oauth",
      projectKey: "p",
      query: "q",
    });

    const list = await client.callTool({
      name: "list_memory",
      arguments: { projectKey: "p" },
    });
    expect(list.isError).not.toBe(true);
    expect(handle.registry.list_memory).toHaveBeenCalledWith({
      organizationId: "org-oauth",
      projectKey: "p",
    });

    const graph = await client.callTool({
      name: "inspect_memory_graph",
      arguments: { projectKey: "p", kind: "code_symbol" },
    });
    expect(graph.isError).not.toBe(true);
    expect(handle.registry.inspect_memory_graph).toHaveBeenCalledWith({
      organizationId: "org-oauth",
      projectKey: "p",
      kind: "code_symbol",
    });

    await expect(client.callTool({
      name: "add_memory",
      arguments: {
        projectKey: "p",
        kind: "decision",
        content: "write attempt",
      },
    })).rejects.toThrow("insufficient_scope");
    expect(handle.registry.add_memory).not.toHaveBeenCalled();

    await expect(client.callTool({
      name: "update_memory",
      arguments: {
        memoryId: 42,
        title: "New title",
      },
    })).rejects.toThrow("insufficient_scope");
    expect(handle.registry.update_memory).not.toHaveBeenCalled();

    await client.close();
  });

  describe("a tool call beyond the scope of the token", () => {
    const call = (name: string, args: object = {}) => ({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    const search = call("search_memory", { projectKey: "p", query: "q" });
    const add = call("add_memory", { projectKey: "p", kind: "decision", content: "c" });
    const send = async (body: unknown, scopes: OAuthProtectedResourceConfig | null) => {
      handle = await startServer([{ token: "reader", organizationId: "org-a", scopes: ["akasha:read"] }], buildRegistry(), scopes);
      return fetch(`${handle.baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer reader", "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
      });
    };
    const exactScopes = {
      ...oauthProtectedResource,
      metadata: { ...oauthProtectedResource.metadata, scopes_supported: ["akasha:read", "akasha:write", "akasha:admin"] },
    };

    it.each([
      ["a write", add, "akasha:write"],
      ["an applied compaction", call("compact_memory", { projectKey: "p", dryRun: false }), "akasha:admin"],
      ["a batch", [search, add, call("delete_memory", { memoryId: 1 })], "akasha:write akasha:admin"],
    ])("answers 403 and names the missing scope: %s", async (_name, body, scope) => {
      const res = await send(body, exactScopes);

      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer error="insufficient_scope", resource_metadata="${oauthProtectedResource.metadataUrl}", scope="${scope}"`,
      );
      expect(await res.json()).toEqual({ jsonrpc: "2.0", error: { code: -32003, message: "insufficient_scope" }, id: null });
      expect(handle!.registry.search_memory).not.toHaveBeenCalled();
      expect(handle!.registry.add_memory).not.toHaveBeenCalled();
    });

    it("answers a token with a role the same way when OAuth is off", async () => {
      const res = await send(add, null);
      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe('Bearer error="insufficient_scope", realm="akasha", scope="akasha:write"');
    });

    it.each([
      ["an allowed call", search],
      ["an unknown tool", call("no_such_tool")],
      ["a tool named like a built-in property", call("constructor")],
      ["a call without parameters", { jsonrpc: "2.0", id: 1, method: "tools/call" }],
    ])("leaves %s to the MCP server", async (_name, body) => {
      expect((await send(body, exactScopes)).status).toBe(200);
    });
  });

  it("reports the package version", async () => {
    handle = await startServer(["token-a"]);
    const client = await connectMcp(handle.baseUrl, "token-a");
    expect(client.getServerVersion()).toEqual({
      name: "developer-memory-os",
      version: JSON.parse(readFileSync("package.json", "utf8")).version,
    });
    await client.close();
  });

  it("enforces OAuth scopes for MCP-only context tools", async () => {
    const oauthVerifier: OAuthTokenVerifier = {
      verify: vi.fn().mockResolvedValue({
        token: "oauth-read",
        authType: "oauth",
        scopes: ["akasha:read"],
        organizationId: "org-oauth",
      }),
    };
    handle = await startServer(
      [],
      buildRegistry(),
      oauthProtectedResource,
      undefined,
      oauthVerifier,
    );
    const client = await connectMcp(handle.baseUrl, "oauth-read");

    const roots = await client.callTool({
      name: "list_workspace_roots",
      arguments: { organizationId: " org-oauth " },
    });
    expect(roots.isError).not.toBe(true);

    await expect(client.callTool({
      name: "add_memory_interactive",
      arguments: { projectKey: "p", kind: "fact" },
    })).rejects.toThrow("insufficient_scope");
    expect(handle.registry.add_memory).not.toHaveBeenCalled();

    await client.close();
  });

  it("accepts IPv6 loopback origins", async () => {
    handle = await startServer(["token-a"]);
    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        origin: "http://[::1]:4317",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "ipv6-test", version: "1.0.0" },
        },
      }),
    });

    expect(res.status).not.toBe(403);
  });

  it("answers in every MCP version that the README lists, and lets a newer client fall back", async () => {
    handle = await startServer(["token-a"]);
    const send = (method: string, params: object, version?: string) => fetch(`${handle!.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(version && { "mcp-protocol-version": version }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const negotiated = async (protocolVersion: string) => {
      const res = await send("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } });
      return /"protocolVersion":"([^"]+)"/.exec(await res.text())?.[1];
    };
    const listed = /MCP versions (.+?)\./s.exec(readFileSync("README.md", "utf8"))![1]!.match(/\d{4}-\d\d-\d\d/g)!;
    expect(listed.length).toBeGreaterThan(3);
    for (const version of listed) {
      expect(await negotiated(version)).toBe(version);
      expect((await send("tools/list", {}, version)).status).toBe(200);
    }

    // A client of 2026-07-28 sends no initialize at first. It falls back to one when the error is not from its version.
    const modern = await send("tools/list", {}, "2026-07-28");
    expect(modern.status).toBe(400);
    expect((await modern.json() as { error: { code: number } }).error.code).toBe(-32000);
    expect(await negotiated("2026-07-28")).toBe(listed[0]);
  });

  it("rejects oversized POST bodies", async () => {
    handle = await startServer(["token-a"]);
    const oversizedBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        payload: "x".repeat(1_000_100),
      },
    });

    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: oversizedBody,
    });

    expect(res.status).toBe(413);
  });

  it("closes the per-request MCP server and transport when POST JSON is invalid", async () => {
    const serverCloseSpy = vi.spyOn(McpServer.prototype, "close");
    const transportCloseSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, "close");
    handle = await startServer(["token-a"]);

    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{",
    });

    expect(res.status).toBe(400);
    expect(serverCloseSpy).toHaveBeenCalled();
    expect(transportCloseSpy).toHaveBeenCalled();
  });

  it("closes the per-request MCP server when transport cleanup throws synchronously", async () => {
    const serverCloseSpy = vi.spyOn(McpServer.prototype, "close");
    const transportCloseSpy = vi
      .spyOn(StreamableHTTPServerTransport.prototype, "close")
      .mockImplementationOnce(() => {
        throw new Error("transport close boom");
      });

    try {
      handle = await startServer(["token-a"]);

      const res = await fetch(`${handle.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer token-a",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{",
      });

      expect(res.status).toBe(400);
      expect(transportCloseSpy).toHaveBeenCalled();
      expect(serverCloseSpy).toHaveBeenCalled();
    } finally {
      transportCloseSpy.mockRestore();
      serverCloseSpy.mockRestore();
    }
  });

  it("closes the per-request MCP server and transport when POST body exceeds the size cap", async () => {
    const serverCloseSpy = vi.spyOn(McpServer.prototype, "close");
    const transportCloseSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, "close");
    handle = await startServer(["token-a"]);
    const oversizedBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        payload: "x".repeat(1_000_100),
      },
    });

    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: oversizedBody,
    });

    expect(res.status).toBe(413);
    expect(serverCloseSpy).toHaveBeenCalled();
    expect(transportCloseSpy).toHaveBeenCalled();
  });

  it("closes the per-request MCP server and transport when request handling throws", async () => {
    const serverCloseSpy = vi.spyOn(McpServer.prototype, "close");
    const transportCloseSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, "close");
    const handleRequestSpy = vi
      .spyOn(StreamableHTTPServerTransport.prototype, "handleRequest")
      .mockRejectedValueOnce(new Error("boom"));
    handle = await startServer(["token-a"]);

    const res = await fetch(`${handle.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer token-a",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });

    expect(res.status).toBe(500);
    expect(handleRequestSpy).toHaveBeenCalled();
    expect(serverCloseSpy).toHaveBeenCalled();
    expect(transportCloseSpy).toHaveBeenCalled();
  });
});
