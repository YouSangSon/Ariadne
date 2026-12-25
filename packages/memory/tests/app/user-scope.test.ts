import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalServices } from "../../src/application/contracts/tools.js";
import { createToolRegistry } from "../../src/composition/runtime/tool-registry.js";
import type { Logger } from "../../src/infrastructure/observability/logger.js";
import {
  closeOperatorServer,
  createOperatorServer,
} from "../../src/interfaces/http/server.js";
import { goalRunServicesStub } from "../fixtures/goal-run-stubs.js";

// The formula in docs/configuration.md: printf '%s\n%s' https://issuer.example alice | shasum -a 256 | cut -c1-32
const ALICE = "oauth-6d17d965682556721e5ff258ff9b7630";
const people: Record<string, { subject: string; scopes: string[] }> = {
  "alice-token": { subject: "alice", scopes: ["akasha:memory"] },
  "bob-token": { subject: "bob", scopes: ["akasha:memory"] },
  "admin-token": { subject: "root", scopes: ["akasha:admin"] },
};

const logger = { info() {}, warn() {}, error() {}, child: () => logger } as unknown as Logger;
let server: ReturnType<typeof createOperatorServer> | undefined;
let origin = "";
let services: ReturnType<typeof stubServices>;
let bin = "";
let gitCalls = "";

function stubServices() {
  const record = { id: 7, scopeType: "user", scopeId: "", content: "alice's note" };
  return {
    record,
    config: { embedding: {} },
    goalRuns: goalRunServicesStub(),
    archiveRepository: { findArchiveByIds: vi.fn(async (): Promise<unknown[]> => []) },
    repository: {
      listMemoryForGovernance: vi.fn(async () => []),
      getMemoryRecordById: vi.fn(async () => record),
      updateMemoryRecord: vi.fn(async () => record),
      archiveMemoryRecord: vi.fn(async () => ({ archived: true, qdrantPointIds: [] })),
      listMemory: vi.fn(async () => []),
    },
  };
}

type Store = {
  addMemory: ReturnType<typeof vi.fn>;
  searches: Array<{ projectKey: string; userScopeId?: string }>;
};
let store: Store;

async function start(auth: "token" | "oauth" | "none"): Promise<void> {
  services = stubServices();
  store = { addMemory: vi.fn(() => ({ id: 1 })), searches: [] };
  const audited = { record: async () => {}, listByOrganization: async () => [] };
  const canonical = createToolRegistry({
    logger,
    auditLog: audited as never,
    withCanonicalServices: (async (run: (value: CanonicalServices) => Promise<unknown>) =>
      run(services as unknown as CanonicalServices)) as never,
  });
  const repository = { addMemory: store.addMemory } as never;
  const saving = createToolRegistry({
    logger,
    auditLog: audited as never,
    projectRepository: repository,
    userRepository: repository,
  });
  const searching = createToolRegistry({
    logger,
    auditLog: audited as never,
    retrieveMemory: async (input) => {
      store.searches.push({ projectKey: input.projectKey, userScopeId: input.userScopeId });
      return [];
    },
  });
  server = createOperatorServer({
    logger,
    registry: {
      ...canonical,
      add_memory: saving.add_memory,
      search_memory: searching.search_memory,
      build_context_pack: searching.build_context_pack,
    },
    bearerTokens: auth === "token" ? ["shared-token"] : [],
    oauthProtectedResource: null,
    oauthTokenVerifier:
      auth === "oauth"
        ? {
            verify: async (token) => {
              const person = people[token];
              return person
                ? { token, authType: "oauth", issuer: "https://issuer.example/", ...person }
                : null;
            },
          }
        : null,
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function post(route: string, body: unknown, token = "shared-token") {
  const response = await fetch(`${origin}/v1/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as { data: { outcomes?: unknown }; error: { message: string } } };
}

async function callMcp(name: string, args: unknown, token: string) {
  const response = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice(6) : text).result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
}

beforeEach(() => {
  // A git that records each call, so a test sees whose identity the server asked for.
  bin = mkdtempSync(path.join(os.tmpdir(), "akasha-user-scope-"));
  gitCalls = path.join(bin, "calls");
  writeFileSync(gitCalls, "");
  writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(gitCalls)}\necho server@example.com\n`,
  );
  chmodSync(path.join(bin, "git"), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("DEVELOPER_MEMORY_USER_ID", undefined);
});

afterEach(async () => {
  if (server) await closeOperatorServer(server);
  server = undefined;
  vi.unstubAllEnvs();
  rmSync(bin, { recursive: true, force: true });
});

const note = { projectKey: "p", kind: "fact", content: "my note" };
const git = () => readFileSync(gitCalls, "utf8").split("\n").filter(Boolean).length;

describe("user memories on a server that people share", () => {
  it("does not save them under the identity of the server process", async () => {
    await start("token");

    const response = await post("memory", { ...note, scope: "user" });

    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain("userScopeId is required");
    expect(store.addMemory).not.toHaveBeenCalled();
    expect(git()).toBe(0);
  });

  it("searches the project only when the request does not say whose memories it wants", async () => {
    await start("token");

    expect((await post("memory/search", { projectKey: "p", query: "q" })).status).toBe(200);
    expect((await post("memory/context-pack", { projectKey: "p", task: "t" })).status).toBe(200);
    expect((await post("memory/search", { projectKey: "p", query: "q", includeUser: true })).status).toBe(400);

    expect(store.searches).toEqual([
      { projectKey: "p", userScopeId: undefined },
      { projectKey: "p", userScopeId: undefined },
    ]);
  });

  it("uses the scope that the request or the operator names", async () => {
    await start("token");
    vi.stubEnv("DEVELOPER_MEMORY_USER_ID", "only-me");

    await post("memory", { ...note, scope: "user" });
    await post("memory", { ...note, scope: "user", userScopeId: "alice" });

    expect(store.addMemory.mock.calls.map(([input]) => input.scopeId)).toEqual(["only-me", "alice"]);
  });

  it("does not start git for a request about a project", async () => {
    await start("none");

    expect((await post("memory", note)).status).toBe(200);
    expect((await post("memory/list", { projectKey: "p" })).status).toBe(200);

    expect(git()).toBe(0);
  });

  it("keeps the identity of the process on a server without tokens and asks git once", async () => {
    await start("none");

    await post("memory", { ...note, scope: "user" });
    await post("memory", { ...note, scope: "user" });

    const scopes = store.addMemory.mock.calls.map(([input]) => input.scopeId);
    expect(new Set(scopes).size).toBe(1);
    expect(scopes[0]).toMatch(/^git-[0-9a-f]{12}$/);
    expect(git()).toBeLessThanOrEqual(1);
  });
});

describe("user memories of people who sign in", () => {
  it("gives each person a scope of their own", async () => {
    await start("oauth");

    await post("memory", { ...note, scope: "user" }, "alice-token");
    await post("memory", { ...note, scope: "user" }, "bob-token");
    await post("memory/search", { projectKey: "p", query: "q" }, "alice-token");

    const [alice, bob] = store.addMemory.mock.calls.map(([input]) => input.scopeId);
    expect(alice).toBe(ALICE);
    expect(bob).toMatch(/^oauth-[0-9a-f]{32}$/);
    expect(bob).not.toBe(alice);
    expect(store.searches).toEqual([{ projectKey: "p", userScopeId: alice }]);
  });

  it.each([
    ["memory", { ...note, scope: "user" }],
    ["memory/search", { projectKey: "p", query: "q" }],
    ["memory/context-pack", { projectKey: "p", task: "t" }],
    ["memory/list", { scope: "user" }],
    ["memory/graph", { scope: "user" }],
    ["memory/compact", { scope: "user" }],
    ["memory/reindex", { organizationId: "o", projectKey: "p" }],
    ["goal-run/list", { scope: "user" }],
    ["goal-run/start", { scope: "user", goal: "g" }],
  ])("refuses another person's scope on /v1/%s", async (route, body) => {
    await start("oauth");

    const response = await post(route, { ...body, userScopeId: "somebody" }, "bob-token");

    expect(response).toMatchObject({
      status: 403,
      body: { error: { message: "userScopeId belongs to another user" } },
    });
  });

  it("lets an administrator name any scope", async () => {
    await start("oauth");

    await post("memory", { ...note, scope: "user", userScopeId: "somebody" }, "admin-token");

    expect(store.addMemory.mock.calls[0]?.[0].scopeId).toBe("somebody");
  });

  it("applies the same rule to MCP calls", async () => {
    await start("oauth");

    await callMcp("add_memory", { ...note, scope: "user" }, "alice-token");
    const refused = await callMcp(
      "search_memory",
      { projectKey: "p", query: "q", userScopeId: "somebody" },
      "bob-token",
    );

    expect(store.addMemory.mock.calls[0]?.[0].scopeId).toMatch(/^oauth-[0-9a-f]{32}$/);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("userScopeId belongs to another user");
    expect(store.searches).toEqual([]);
  });

  it.each([
    ["memory/update", { importance: 1 }, { ok: true, updated: false }],
    ["memory/tag", { tags: ["x"] }, { ok: true, updated: false }],
    ["memory/delete", {}, { ok: true, archived: false, qdrantPointsDeleted: 0, qdrantPointsPending: 0 }],
  ])("answers /v1/%s for another person's memory as for an id that does not exist", async (route, body, missing) => {
    await start("oauth");
    services.record.scopeId = ALICE;

    const response = await post(route, { ...body, memoryId: 7 }, "bob-token");

    expect(response).toEqual({ status: 200, body: { success: true, data: missing } });
    expect(services.repository.updateMemoryRecord).not.toHaveBeenCalled();
    expect(services.repository.archiveMemoryRecord).not.toHaveBeenCalled();
  });

  it("keeps the reason of a failed restore out of the answer", async () => {
    await start("oauth");
    services.archiveRepository.findArchiveByIds.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:5432"));
    const whole = await post("memory/unarchive", { archiveIds: [3] }, "alice-token");
    services.archiveRepository.findArchiveByIds.mockResolvedValue([
      { id: 3, organizationId: "default", scopeType: "user", scopeId: ALICE, unarchivedAt: null, sourceId: 1, content: "kept" },
    ]);
    const single = await post("memory/unarchive", { archiveIds: [3] }, "alice-token");

    expect(single.body.data.outcomes).toEqual([{ archiveId: 3, status: "failed", error: "internal server error" }]);
    expect(JSON.stringify([whole, single])).not.toContain("ECONNREFUSED");
  });

  it("does not restore another person's archived memory", async () => {
    await start("oauth");
    services.archiveRepository.findArchiveByIds.mockResolvedValue([
      { id: 3, organizationId: "default", scopeType: "user", scopeId: ALICE, unarchivedAt: null, sourceId: 1 },
    ]);

    const response = await post("memory/unarchive", { archiveIds: [3] }, "bob-token");

    expect(response.body.data).toMatchObject({
      restoredCount: 0,
      outcomes: [{ archiveId: 3, status: "skipped", reason: "archive_not_found_or_org_mismatch" }],
    });
  });

  it("tells the store which user scope a goal run may belong to", async () => {
    await start("oauth");

    await post("goal-run/get", { goalRunId: 1 }, "bob-token");
    await post("goal-run/iteration", { goalRunId: 1, attempt: "a", outcome: "failure" }, "bob-token");
    await post("goal-run/complete", { goalRunId: 1 }, "bob-token");
    await post("goal-run/abandon", { goalRunId: 1 }, "bob-token");
    await post("goal-run/context", { goalRunId: 1 }, "bob-token");
    await post("goal-run/check-repeat", { goalRunId: 1, attempt: "a" }, "bob-token");
    await post("goal-run/get", { goalRunId: 1 }, "admin-token");

    const only = [
      ...services.goalRuns.get.mock.calls,
      ...services.goalRuns.recordIteration.mock.calls,
      ...services.goalRuns.complete.mock.calls,
      ...services.goalRuns.abandon.mock.calls,
    ].map(([input]) => input.onlyUserScopeId);
    expect(only).toHaveLength(7);
    expect(only.filter((scope) => scope === undefined)).toHaveLength(1);
    expect(new Set(only.filter((scope) => scope !== undefined)).size).toBe(1);
  });
});
