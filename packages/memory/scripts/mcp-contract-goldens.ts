import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Request = {
  id: string; method?: string; target?: string; headers?: [string, string][];
  accept?: string | null; content_type?: string | null;
  body?: string; body_repeat?: { prefix?: string; text: string; count: number };
  stream_ms?: number;
};
type Scenario = {
  id: string;
  server: { tokens: string; oauth_tokens?: Record<string, { organizationId?: string; scopes: string[] }>; protected_resource_env?: Record<string, string> };
  requests: Request[];
};
type SchemaCall = { id: string; tool: string; arguments?: string };
type Corpus = { fixture_version: number; stub_results: Record<string, Json>; scenarios: Scenario[]; schema_calls: SchemaCall[] };

const RUNTIME = "v24.22.2";
const ACCEPT = "application/json, text/event-stream";
type ServerOptions = NonNullable<Parameters<typeof createOperatorServer>[0]>;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const contract = (name: string) => resolve(repoRoot, "contracts/memory/mcp-node-v1", name);
const SOURCES = [
  "packages/memory/package-lock.json",
  "packages/memory/src/interfaces/http/server.ts",
  "packages/memory/src/interfaces/http/mcp-http.ts",
  "packages/memory/src/interfaces/http/middleware/json-body.ts",
  "packages/memory/src/interfaces/http/middleware/mcp-http-auth.ts",
  "packages/memory/src/interfaces/http/middleware/oauth-token-auth.ts",
  "packages/memory/src/interfaces/mcp/server.ts",
  "packages/memory/src/interfaces/mcp/service-tools.ts",
  "packages/memory/src/interfaces/mcp/context-tools.ts",
  "packages/memory/src/interfaces/mcp/tool-result.ts",
  "packages/memory/src/interfaces/mcp/tool-schemas.ts",
  "packages/memory/src/application/tools/tool-utils.ts",
  "packages/memory/src/domain/policies/entity-extraction.ts",
  "packages/memory/src/domain/policies/memory-revalidation.ts",
  "packages/memory/src/domain/policies/secret-scrub.ts",
  "packages/memory/scripts/mcp-contract-goldens.ts",
];
// Headers the Go adapter sets itself; hop-by-hop and framing headers belong to each HTTP server.
const RECORDED_HEADERS = ["content-type", "cache-control", "x-accel-buffering", "allow", "www-authenticate", "mcp-session-id"];

// Environment-derived limits and credentials must not leak into the fixture server.
for (const key of Object.keys(process.env)) {
  if (/^(MEMORY_|MCP_|LEGACY_|RATE_LIMIT)/.test(key)) delete process.env[key];
}
const { createOperatorServer } = await import("../src/interfaces/http/server.js");
const { loadBearerTokens } = await import("../src/interfaces/http/middleware/bearer-auth.js");
const { loadOAuthProtectedResourceConfig } = await import("../src/interfaces/http/oauth-protected-resource.js");
const { SERVICE_TOOL_DESCRIPTORS } = await import("../src/interfaces/mcp/tool-schemas.js");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(resolve(repoRoot, path))).digest("hex");
}

function requestBody(request: Request): Buffer {
  if (request.body_repeat !== undefined) return Buffer.from((request.body_repeat.prefix ?? "") + request.body_repeat.text.repeat(request.body_repeat.count), "utf8");
  return Buffer.from(request.body ?? "", "utf8");
}

function dechunk(body: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const lineEnd = body.indexOf("\r\n", offset);
    if (lineEnd < 0) return Buffer.concat(parts);
    const size = Number.parseInt(body.subarray(offset, lineEnd).toString("latin1"), 16);
    if (size === 0) return Buffer.concat(parts);
    parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
}

async function send(port: number, request: Request): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const body = requestBody(request);
  const lines = [`${request.method ?? "POST"} ${request.target ?? "/mcp"} HTTP/1.1`, `Host: 127.0.0.1:${port}`];
  const accept = request.accept === undefined ? ACCEPT : request.accept;
  const contentType = request.content_type === undefined ? "application/json" : request.content_type;
  if (accept !== null) lines.push(`Accept: ${accept}`);
  if (contentType !== null) lines.push(`Content-Type: ${contentType}`);
  for (const [name, value] of request.headers ?? []) lines.push(`${name}: ${value}`);
  lines.push(`Content-Length: ${body.length}`, "Connection: close", "", "");
  const raw = await new Promise<Buffer>((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(Buffer.from(lines.join("\r\n"), "latin1"));
      socket.write(body);
    });
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(Buffer.concat(chunks));
    };
    // A standalone GET stream stays open until the client leaves; record what arrived by then.
    const timer = setTimeout(() => {
      if (request.stream_ms === undefined) console.error(`request ${request.id} kept its stream open`);
      finish();
    }, request.stream_ms ?? 3_000);
    // SSE replies may say keep-alive despite Connection: close, so the response ends at its framing.
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const received = Buffer.concat(chunks);
      const split = received.indexOf("\r\n\r\n");
      if (split < 0) return;
      const head = received.subarray(0, split).toString("latin1").toLowerCase();
      const length = /\r\ncontent-length: *(\d+)/.exec(head);
      if (length !== null ? received.length - split - 4 >= Number(length[1]) : head.includes("transfer-encoding: chunked") && received.subarray(split).includes("\r\n0\r\n\r\n")) finish();
    });
    socket.on("end", finish);
    socket.on("error", reject);
  });
  const split = raw.indexOf("\r\n\r\n");
  const [statusLine, ...headerLines] = raw.subarray(0, split).toString("latin1").split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  const content = raw.subarray(split + 4);
  return { status: Number(statusLine.split(" ")[1]), headers, body: headers["transfer-encoding"] === "chunked" ? dechunk(content) : content };
}

// SSE responses become their events; each data line is one JSON-RPC message.
function parsedBody(contentType: string | undefined, body: Buffer): Json {
  const text = body.toString("utf8");
  if (contentType?.startsWith("text/event-stream")) {
    return text.split("\n\n").filter((block) => block !== "").map((block) => {
      const event: { [key: string]: Json } = {};
      for (const line of block.split("\n")) {
        const colon = line.indexOf(": ");
        event[line.slice(0, colon)] = line.slice(0, colon) === "data" ? (JSON.parse(line.slice(colon + 2)) as Json) : line.slice(colon + 2);
      }
      return event;
    });
  }
  if (text === "") return null;
  try {
    return JSON.parse(text) as Json;
  } catch (_error: unknown) {
    return text;
  }
}

async function withServer<T>(corpus: Corpus, server: Scenario["server"], run: (port: number, handled: Json[]) => Promise<T>): Promise<T> {
  const handled: Json[] = [];
  const registry = Object.fromEntries(SERVICE_TOOL_DESCRIPTORS.map(({ name }) => [name, async (input: Record<string, unknown>) => {
    handled.push({ tool: name, input: input as Json });
    return corpus.stub_results[name];
  }]));
  const silent = { info() {}, warn() {}, error() {}, debug() {}, child() { return silent; } };
  const oauthTokens = server.oauth_tokens;
  const http = createOperatorServer({
    registry: registry as unknown as ServerOptions["registry"],
    logger: silent as unknown as ServerOptions["logger"],
    bearerTokens: loadBearerTokens({ MEMORY_API_TOKENS: server.tokens }),
    oauthTokenVerifier: oauthTokens === undefined ? null : {
      verify: async (token: string) => (oauthTokens[token] === undefined ? null : { token, ...oauthTokens[token] }),
    },
    oauthProtectedResource: server.protected_resource_env === undefined ? null : loadOAuthProtectedResourceConfig(server.protected_resource_env),
    backgroundQueueMetrics: null,
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  try {
    return await run((http.address() as AddressInfo).port, handled);
  } finally {
    http.closeAllConnections();
    await new Promise((done) => http.close(done));
  }
}

async function observe(port: number, handled: Json[], request: Request): Promise<Json> {
  handled.length = 0;
  const response = await send(port, request);
  const headers = Object.fromEntries(RECORDED_HEADERS.filter((name) => response.headers[name] !== undefined).map((name) => [name, response.headers[name]]));
  return { id: request.id, status: response.status, headers, body: parsedBody(response.headers["content-type"], response.body), handled: [...handled] };
}

export function schemaCallBody(call: SchemaCall): string {
  const args = call.arguments === undefined ? "" : `,"arguments":${call.arguments}`;
  return `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":${JSON.stringify(call.tool)}${args}}}`;
}

export async function generateMcpGoldens(): Promise<Json> {
  assert.equal(process.version, RUNTIME, "MCP oracle runtime drift; use the reviewed Node profile");
  const corpus = JSON.parse(readFileSync(contract("cases.json"), "utf8")) as Corpus;
  assert.equal(corpus.fixture_version, 1);
  const ids = [...corpus.scenarios.flatMap((scenario) => scenario.requests.map(({ id }) => `${scenario.id}/${id}`)), ...corpus.schema_calls.map(({ id }) => `schema/${id}`)];
  assert.equal(new Set(ids).size, ids.length, "duplicate fixture ID");
  const scenarios: Json[] = [];
  for (const scenario of corpus.scenarios) {
    scenarios.push(await withServer(corpus, scenario.server, async (port, handled) => {
      const requests: Json[] = [];
      for (const request of scenario.requests) requests.push(await observe(port, handled, request));
      return { id: scenario.id, requests };
    }));
  }
  const schemaCalls = await withServer(corpus, { tokens: "" }, async (port, handled) => {
    const results: Json[] = [];
    for (const call of corpus.schema_calls) {
      const observed = await observe(port, handled, { id: call.id, body: schemaCallBody(call) }) as { [key: string]: Json };
      assert.equal(observed.status, 200, `schema call ${call.id} left the tool path`);
      const events = observed.body as { data: { result?: { isError?: boolean; content: { text: string }[] }; error?: Json } }[];
      assert.equal(events.length, 1, `schema call ${call.id} returned ${events.length} events`);
      const { result, error } = events[0].data;
      if (result === undefined) {
        results.push({ id: call.id, rpc_error: error ?? null });
        continue;
      }
      results.push(result.isError
        ? { id: call.id, error: result.content[0].text }
        : { id: call.id, handled: (observed.handled as { input: Json }[]).map(({ input }) => input) });
    }
    return results;
  });
  return {
    fixture_version: 1,
    source_manifest: {
      runtime: process.version,
      sources_sha256: Object.fromEntries(SOURCES.map((path) => [path, sha256(path)])),
      inputs_sha256: sha256("contracts/memory/mcp-node-v1/cases.json"),
    },
    scenarios,
    schema_calls: schemaCalls,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  assert.ok(process.argv.length <= 3 && [undefined, "--check", "--write"].includes(mode), "usage: mcp-contract-goldens.ts [--check|--write]");
  const generated = await generateMcpGoldens();
  if (mode === "--write") writeFileSync(contract("expected.json"), JSON.stringify(generated, null, 2) + "\n");
  // The file holds JSON, so -0 from a handler input compares as the 0 it was written as.
  else assert.deepEqual(JSON.parse(readFileSync(contract("expected.json"), "utf8")), JSON.parse(JSON.stringify(generated)), "MCP golden drift; review source, runtime and cases before --write");
}
