import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolRegistry } from "../../src/application/contracts/tools.js";
import type { ServiceConfig } from "../../src/infrastructure/configuration/config.js";
import type { Logger } from "../../src/infrastructure/observability/logger.js";
import {
  closeOperatorServer,
  createOperatorServer,
} from "../../src/interfaces/http/server.js";

const listMemory = vi.fn(async () => ({ ok: true, memories: [] }));
const registry = { list_memory: listMemory } as unknown as ToolRegistry;
const logger = { info() {}, warn() {}, error() {} } as unknown as Logger;
let server: ReturnType<typeof createOperatorServer> | undefined;

async function start(host: string, bearerTokens: string[]): Promise<number> {
  const config = {
    host,
    port: 0,
    databaseUrl: "postgres://localhost/unused",
    postgres: { pool: { max: 1, idleTimeoutMillis: 1, connectionTimeoutMillis: 1 } },
    vectorBackend: "pgvector",
    embedding: { provider: "local" },
  } as unknown as ServiceConfig;
  server = createOperatorServer({
    config,
    registry,
    logger,
    bearerTokens,
    oauthProtectedResource: null,
    oauthTokenVerifier: null,
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function list(
  port: number,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path: "/v1/memory/list", method: "POST", headers },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ projectKey: "p" }));
  });
}

afterEach(async () => {
  if (server) await closeOperatorServer(server);
  server = undefined;
  listMemory.mockClear();
});

describe("requests a web page can send to a server on the developer's machine", () => {
  it.each([
    ["without a token", []],
    ["with a token", ["token-a"]],
  ])("refuses a rebound name on /v1 %s", async (_label, tokens) => {
    const port = await start("127.0.0.1", tokens);

    const res = await list(port, {
      host: `rebind.evil.example:${port}`,
      origin: `http://rebind.evil.example:${port}`,
      authorization: "Bearer token-a",
    });

    expect(res).toEqual({
      status: 403,
      body: JSON.stringify({
        success: false,
        error: { code: "forbidden", message: "Invalid Host: rebind.evil.example" },
      }),
    });
    expect(listMemory).not.toHaveBeenCalled();
  });

  it.each(["https://evil.example", "null", "http://127.0.0.1.evil.example"])(
    "refuses Origin %s when no token protects /v1",
    async (origin) => {
      const port = await start("127.0.0.1", []);

      // A page can send this body as text/plain, so the browser asks for no preflight.
      const res = await list(port, { origin, "content-type": "text/plain" });

      expect(res.status).toBe(403);
      expect(res.body).toContain("Forbidden origin");
      expect(listMemory).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{}],
    [{ origin: "http://localhost:5173" }],
    [{ host: "localhost", origin: "http://127.0.0.1:8787" }],
  ])("serves a local client with headers %j", async (headers) => {
    const port = await start("127.0.0.1", []);

    expect((await list(port, headers)).status).toBe(200);
  });

  it("serves the admin page behind a proxy that rewrites Host, because the token protects it", async () => {
    const port = await start("127.0.0.1", ["token-a"]);

    const res = await list(port, {
      host: "127.0.0.1",
      origin: "https://memory.example.com",
      authorization: "Bearer token-a",
    });

    expect(res.status).toBe(200);
  });

  it("leaves Host alone when the server listens beyond loopback", async () => {
    const port = await start("0.0.0.0", ["token-a"]);

    const res = await list(port, {
      host: "memory.example.com",
      authorization: "Bearer token-a",
    });

    expect(res.status).toBe(200);
  });
});
