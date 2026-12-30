import http, {
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import type { ToolRegistry } from "../../application/contracts/tools.js";
import type { AuditLogRepository } from "../../application/ports/audit-log.js";
import {
  assertFunction,
  assertObject,
} from "../../application/tools/tool-registry-validation.js";
import {
  bootstrapWithRetry,
  startBackgroundWorkers,
  type BackgroundWorkersHandle,
} from "../../composition/runtime/background-workers.js";
import { bootstrapCanonicalServices, createCanonicalServicesResolver, createServiceBackedAuditLog } from "../../composition/runtime/canonical-services.js";
import { resolveServiceConfig, type ServiceConfig } from "../../infrastructure/configuration/config.js";
import { isEntryPoint } from "../../infrastructure/files/entry-point.js";
import {
  buildOpenAiProbe,
  buildPostgresProbe,
  buildQdrantProbe,
  buildSchemaProbe,
  checkDependencies,
  type DependencyProbes,
} from "../../infrastructure/health/check-dependencies.js";
import { PACKAGE_VERSION } from "../../infrastructure/health/package-version.js";
import { runAsCaller } from "../../infrastructure/identity/tool-caller.js";
import { rootLogger, type Logger } from "../../infrastructure/observability/logger.js";
import {
  createBackgroundQueueMetricsCollector,
  type BackgroundQueueBacklogSnapshot,
  type BackgroundQueueMetricsCollector,
} from "../../infrastructure/postgres/background-queue-metrics.js";
import { createPgPool, type PgPool } from "../../infrastructure/postgres/connection.js";
import { createToolRegistry } from "../mcp/server.js";
import { renderMemoryAdminPage } from "./admin-memory-page.js";
import { handleMcpHttpRequest } from "./mcp-http.js";
import {
  createMetricsRegistry,
  METRICS_CONTENT_TYPE,
  type MetricsRegistry,
} from "./metrics.js";
import {
  authenticateBearer,
  IdentityProviderUnavailableError,
  loadBearerTokens,
  type BearerToken,
  type OAuthTokenVerifier,
} from "./middleware/bearer-auth.js";
import { sendError, sendOk } from "./middleware/envelope.js";
import {
  createOAuthTokenVerifier,
  loadOAuthTokenVerifierConfig,
} from "./middleware/oauth-token-auth.js";
import {
  assertRateLimitDecision,
  createTokenBucketLimiter,
  limitToolCalls,
  loadMaxToolCallsInProgress,
  loadRateLimitFromEnv,
  type RateLimiter,
} from "./middleware/rate-limit.js";
import {
  LOOPBACK_HOSTNAMES,
  rejectForeignSource,
} from "./middleware/request-source.js";
import { createRefusedRequests } from "./middleware/refused-requests.js";
import { requestOrigin, toolCallerFor } from "./middleware/tool-caller.js";
import {
  assertOAuthProtectedResourceConfig,
  isOAuthProtectedResourceMetadataPath,
  loadOAuthProtectedResourceConfig,
  sendOAuthProtectedResourceMetadata,
  setOAuthWwwAuthenticateHeader,
  type OAuthProtectedResourceConfig,
} from "./oauth-protected-resource.js";
import { createMemoryRoutes, type Route } from "./routes/memory.js";

const operatorServerCleanup = new WeakMap<HttpServer, () => Promise<void>>();
const openMcpStreams = new WeakMap<HttpServer, Set<ServerResponse>>();

type BackgroundWorkerStarter = typeof startBackgroundWorkers;

export type CreateOperatorServerOptions = {
  config?: ServiceConfig;
  registry?: ToolRegistry;
  // Receives denied calls when a registry is injected. The default registry brings its own.
  auditLog?: AuditLogRepository;
  logger?: Logger;
  // Override env-derived tokens. Pass [] to explicitly disable auth in tests.
  // Accepts either raw token strings (legacy: no org binding) or full
  // BearerToken objects with optional org binding.
  bearerTokens?: readonly (string | BearerToken)[];
  // Dependency probes for /readyz. When provided, /readyz checks each probe
  // and returns 503 if Postgres or its schema fails. The default registry adds the
  // schema probe. Tests inject mocked probes.
  dependencyProbes?: DependencyProbes;
  // When provided, every non-health request is rate-limited per-token. Tests
  // inject a precomputed limiter; production reads RATE_LIMIT_PER_MINUTE.
  rateLimiter?: RateLimiter;
  // Optional OAuth protected-resource discovery metadata for MCP HTTP.
  // Undefined loads env config; null disables discovery explicitly.
  oauthProtectedResource?: OAuthProtectedResourceConfig | null;
  // Optional OAuth/OIDC JWT verifier. Undefined builds one from OAuth env
  // config when protected-resource metadata is enabled; null disables OAuth
  // token validation explicitly.
  oauthTokenVerifier?: OAuthTokenVerifier | null;
  // Optional shared registry. startOperatorServer passes one through so
  // background sweeper loops and the /metrics endpoint report to the same
  // in-process counters.
  metrics?: MetricsRegistry;
  // Optional live backlog collector for /metrics. startOperatorServer wires
  // this to the probe Postgres pool; tests can inject or disable it.
  backgroundQueueMetrics?: BackgroundQueueMetricsCollector | null;
  // Test hook for startOperatorServer so module-level worker mocks are not
  // needed in parallel test runs.
  backgroundWorkerStarter?: BackgroundWorkerStarter;
  // Test hook for the dedicated readiness probe pool. startOperatorServer
  // still owns cleanup for injected pools.
  probePool?: PgPool;
};

function normalizeTokens(
  tokens: readonly (string | BearerToken)[],
): BearerToken[] {
  return tokens.map((t) => {
    if (typeof t === "string") {
      return { token: t.trim() };
    }
    return {
      ...t,
      token: t.token.trim(),
      ...(t.organizationId !== undefined
        ? { organizationId: t.organizationId.trim() }
        : {}),
    };
  });
}

// Loopback hosts are safe to expose without auth — only processes on the
// same machine can reach them. Anything else (0.0.0.0, public IP, hostname)
// must require bearer tokens, otherwise an unauthenticated remote can
// trigger destructive or admin operations.
export function isLoopbackHost(host: string): boolean {
  if (host === "127.0.0.1") return true;
  if (host === "localhost") return true;
  if (host === "::1") return true;
  if (host.startsWith("::ffff:127.")) return true;
  return false;
}

// The value that .env.example had before install.sh generated tokens.
const PUBLISHED_EXAMPLE_TOKEN = "local-dev-token";

const MIN_TOKEN_LENGTH = 32;

// The page has its script and style inline, and calls only the server that it came from.
const ADMIN_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
};

// Fail-closed startup gate. When auth is disabled (no MEMORY_API_TOKENS) AND
// the bind host is reachable from off-box, refuse to start. Local dev keeps
// working because `127.0.0.1` / `localhost` / `::1` are loopback. Tests that
// drive `createOperatorServer` directly bypass this check (intentional —
// they bind to ephemeral loopback ports via server.listen).
export function assertSafeAuthConfig(args: {
  tokenCount: number;
  host: string;
  oauthTokenValidationEnabled?: boolean;
  tokens?: readonly BearerToken[];
}): void {
  if (isLoopbackHost(args.host)) return;
  if (args.tokens?.some(({ token }) => token === PUBLISHED_EXAMPLE_TOKEN)) {
    throw new Error(
      `MEMORY_API_TOKENS holds "${PUBLISHED_EXAMPLE_TOKEN}", an example that everyone can read in the public repository, ` +
        `and the server listens on a non-loopback host (got host=${args.host}). ` +
        `Replace it with a generated token such as the output of "openssl rand -hex 32".`,
    );
  }
  if (args.tokenCount > 0) return;
  if (args.oauthTokenValidationEnabled) return;
  throw new Error(
    `MEMORY_API_TOKENS or OAuth token validation must be set when binding to a non-loopback host ` +
      `(got host=${args.host}). Set MEMORY_API_TOKENS=<comma-separated> or ` +
      `configure MCP_OAUTH_AUTHORIZATION_SERVERS + MCP_OAUTH_RESOURCE_URL, or ` +
      `bind to 127.0.0.1 / localhost / ::1 for local dev.`,
  );
}

function warnAboutWeakTokens(log: Logger, host: string, tokens: readonly BearerToken[]): void {
  if (isLoopbackHost(host)) return;
  const unbound = tokens.filter(({ organizationId }) => organizationId === undefined).length;
  const short = tokens.filter(({ token }) => token.length < MIN_TOKEN_LENGTH).length;
  if (unbound === 0 && short === 0) return;
  log.warn(
    { event: "auth.weak_tokens", unbound, short },
    `MEMORY_API_TOKENS on a non-loopback host: ${unbound} token(s) without an organization can use every organization, ` +
      `and ${short} token(s) are shorter than ${MIN_TOKEN_LENGTH} characters. ` +
      `Use token:org:role with a token from "openssl rand -hex 32".`,
  );
}

export function createOperatorServer(
  options: CreateOperatorServerOptions = {},
) {
  assertOperatorServerOptions(options, "create");

  // Don't resolve service config eagerly — that requires OPENAI_API_KEY etc.
  // Tests inject registry and skip config; only startOperatorServer needs
  // host/port for binding.
  const config = options.config;
  const log = options.logger ?? rootLogger;
  const tokens: BearerToken[] = options.bearerTokens
    ? normalizeTokens(options.bearerTokens)
    : loadBearerTokens(process.env);
  const oauthProtectedResource =
    options.oauthProtectedResource === undefined
      ? loadOAuthProtectedResourceConfig(process.env)
      : options.oauthProtectedResource;
  const oauthTokenVerifier =
    options.oauthTokenVerifier === undefined
      ? createOAuthTokenVerifier(
          loadOAuthTokenVerifierConfig(process.env, oauthProtectedResource),
        )
      : options.oauthTokenVerifier;
  const metrics = options.metrics ?? createMetricsRegistry();
  const defaults = options.registry ? undefined : createDefaultToolRegistry(log, metrics);
  const dependencyProbes = options.dependencyProbes && defaults
    ? { ...options.dependencyProbes, schema: buildSchemaProbe(defaults.open) }
    : options.dependencyProbes;
  const refused = createRefusedRequests({
    logger: log,
    auditLog: options.auditLog ?? defaults?.auditLog,
    metrics,
  });
  const limited = limitToolCalls(
    options.registry ?? defaults!.registry,
    loadMaxToolCallsInProgress(process.env),
    refused.overloaded,
  );
  const { registry } = limited;
  const allowedHostnames =
    config && isLoopbackHost(config.host) ? LOOPBACK_HOSTNAMES : undefined;
  const routes: Route[] = createMemoryRoutes({
    registry,
    logger: log,
    refused,
    oauthProtectedResource,
  });
  const backgroundQueueMetrics = options.backgroundQueueMetrics ?? null;
  const failingChecks = new Map<string, string | undefined>();

  let rateLimiter: RateLimiter | null = options.rateLimiter ?? null;
  if (!rateLimiter) {
    const envLimit = loadRateLimitFromEnv(process.env);
    if (envLimit) {
      rateLimiter = createTokenBucketLimiter(envLimit);
    }
  }

  if (tokens.length === 0 && !oauthTokenVerifier) {
    log.warn(
      { event: "auth.disabled" },
      "MEMORY_API_TOKENS not set — bearer auth is disabled",
    );
  }

  const server = http.createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const requestPath = parseRequestPath(req.url);
      const origin = requestOrigin(req, res, requestPath === "/mcp" ? "mcp" : "http");
      observeRequestMetrics(req, res, metrics, requestPath === null
        ? "unknown"
        : routeLabelForMetrics({ path: requestPath, routes, oauthProtectedResource }));
      // A kept-alive connection still delivers requests after close(), and each one would delay the exit.
      const stopping = !server.listening;
      if (stopping) res.setHeader("connection", "close");
      if (requestPath === null) {
        sendError(res, 400, "invalid request target");
        return;
      }

      try {
        if (
          req.method === "GET" &&
          oauthProtectedResource &&
          isOAuthProtectedResourceMetadataPath(requestPath)
        ) {
          sendOAuthProtectedResourceMetadata(res, oauthProtectedResource);
          return;
        }

        // Liveness: process is up. Unauthenticated, no dependency check.
        if (req.url === "/healthz" && req.method === "GET") {
          sendOk(res, 200, {
            ok: true,
            version: PACKAGE_VERSION,
          });
          return;
        }

        // Readiness: Postgres is reachable and its schema fits this build. Returns 503 otherwise
        // so a load balancer can drain traffic until the underlying issue
        // resolves. A failed Qdrant or OpenAI is only reported as degraded:
        // it fails for every replica at once, and draining them all would
        // stop the requests that still work. Unauthenticated by design — orchestrators (k8s, ALB)
        // should be able to probe without holding a credential.
        if (req.url === "/readyz" && req.method === "GET") {
          if (!dependencyProbes) {
            sendOk(res, 200, {
              ok: true,
              checks: [],
              message: "no probes configured",
            });
            return;
          }
          const report = await checkDependencies(dependencyProbes);
          metrics.setDependencyReport(report);
          for (const { name, message } of report.checks) {
            if (message !== undefined && failingChecks.get(name) !== message) {
              log.warn({ event: "readyz.failed", check: name, reason: message }, "dependency check failed");
            }
            failingChecks.set(name, message);
          }
          // Anyone can call this route, and a driver message names hosts and accounts.
          const answer = {
            status: report.status,
            checks: report.checks.map(({ name, status, durationMs }) => ({ name, status, durationMs })),
          };
          if (report.status !== "fail") {
            sendOk(res, 200, answer);
          } else {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ success: false, data: answer }));
          }
          return;
        }

        if (requestPath === "/metrics" && req.method === "GET") {
          const backgroundQueueBacklog = await collectBackgroundQueueBacklog({
            collector: backgroundQueueMetrics,
            logger: log,
          });
          res.writeHead(200, { "content-type": METRICS_CONTENT_TYPE });
          res.end(metrics.render(backgroundQueueBacklog, limited.inProgress()));
          return;
        }

        if (requestPath === "/admin/memory" && req.method === "GET") {
          res.writeHead(200, ADMIN_PAGE_HEADERS);
          res.end(renderMemoryAdminPage());
          return;
        }

        if (req.url === "/mcp") {
          if (req.method === "GET") {
            if (stopping) {
              sendError(res, 503, "server is shutting down");
              return;
            }
            const streams = openMcpStreams.get(server);
            streams?.add(res);
            res.on("close", () => streams?.delete(res));
          }
          await handleMcpHttpRequest({
            req,
            res,
            registry,
            bearerTokens: tokens,
            oauthTokenVerifier,
            rateLimiter,
            logger: log,
            origin,
            refused,
            oauthProtectedResource,
            allowedHostnames,
          });
          return;
        }

        const authRequired = tokens.length > 0 || oauthTokenVerifier !== null;
        const sourceError = rejectForeignSource(req.headers, {
          allowedHostnames,
          tokenRequired: authRequired,
        });
        if (sourceError) {
          sendError(res, 403, sourceError);
          return;
        }

        // Bearer auth gate (only when tokens are configured). When matched,
        // we keep the BearerToken so the route can enforce its org binding.
        let matchedToken: BearerToken | null = null;
        if (authRequired) {
          matchedToken = await authenticateBearer(
            typeof req.headers.authorization === "string"
              ? req.headers.authorization
              : undefined,
            tokens,
            oauthTokenVerifier,
          );
          if (!matchedToken) {
            setOAuthWwwAuthenticateHeader(res, oauthProtectedResource, req.headers.authorization);
            refused.unauthorized(toolCallerFor(null, origin), routeLabelForMetrics({ path: requestPath, routes, oauthProtectedResource }));
            sendError(res, 401, "unauthorized");
            return;
          }
        }

        const caller = toolCallerFor(matchedToken, origin);
        // Rate-limit gate. /healthz and /readyz are handled above and exempt.
        // Key by token (or "anonymous" if auth disabled) so each caller has
        // its own bucket — a single noisy client cannot drain everyone else.
        if (rateLimiter) {
          const key = matchedToken?.token ?? "anonymous";
          const decision = rateLimiter.check(key);
          assertRateLimitDecision(decision);
          if (!decision.allowed) {
            refused.rateLimited(caller, routeLabelForMetrics({ path: requestPath, routes, oauthProtectedResource }));
            res.setHeader("retry-after", Math.ceil(decision.retryAfterMs / 1000).toString());
            sendError(res, 429, "rate limit exceeded");
            return;
          }
        }

        // Route dispatch.
        const route = routes.find(
          (entry) => entry.method === req.method && entry.path === req.url,
        );
        if (!route) {
          sendError(res, 404, "not found");
          return;
        }

        await runAsCaller(caller, () => route.handle(req, res, matchedToken));
      } catch (error: unknown) {
        if (error instanceof IdentityProviderUnavailableError) {
          refused.identityProviderUnavailable(toolCallerFor(null, origin), routeLabelForMetrics({ path: requestPath, routes, oauthProtectedResource }), error);
          res.setHeader("retry-after", "5");
          sendError(res, 503, "cannot check the token: the authorization server is unavailable");
          return;
        }
        log.error(
          { event: "http.unhandled", err: error },
          "unhandled error in HTTP request",
        );
        if (!res.headersSent) {
          sendError(res, 500, "internal server error");
        }
      }
    },
  );
  openMcpStreams.set(server, new Set());
  return server;
}

function observeRequestMetrics(
  req: IncomingMessage,
  res: ServerResponse,
  metrics: MetricsRegistry,
  route: string,
): void {
  const start = process.hrtime.bigint();
  res.once("finish", () => {
    const durationSeconds =
      Number(process.hrtime.bigint() - start) / 1_000_000_000;
    metrics.observeHttpRequest({
      method: req.method,
      route,
      statusCode: res.statusCode,
      durationSeconds,
    });
  });
}

function routeLabelForMetrics(input: {
  path: string;
  routes: readonly Route[];
  oauthProtectedResource: OAuthProtectedResourceConfig | null;
}): string {
  if (
    input.oauthProtectedResource &&
    isOAuthProtectedResourceMetadataPath(input.path)
  ) {
    return input.path;
  }

  if (input.path === "/healthz") return "/healthz";
  if (input.path === "/readyz") return "/readyz";
  if (input.path === "/metrics") return "/metrics";
  if (input.path === "/admin/memory") return "/admin/memory";
  if (input.path === "/mcp") return "/mcp";

  const staticRoute = input.routes.find((route) => route.path === input.path);
  return staticRoute?.path ?? "unknown";
}

// URL parsing reads a leading "//" (or "/\") as a host, so such a target names no path on this server.
function parseRequestPath(url: string | undefined): string | null {
  if (!url || /^[/\\]{2}/.test(url)) {
    return null;
  }
  try {
    return new URL(url, "http://localhost").pathname;
  } catch (_error: unknown) {
    return null;
  }
}

function createDefaultToolRegistry(
  log: Logger,
  metrics: MetricsRegistry,
): { registry: ToolRegistry; auditLog: AuditLogRepository; open: () => Promise<void> } {
  const withCanonicalServices = createCanonicalServicesResolver({}, metrics.observeDependencyCall);
  const auditLog = createServiceBackedAuditLog(withCanonicalServices);

  const registry = createToolRegistry({
    logger: log,
    defaultActor: "anonymous",
    withCanonicalServices,
    auditLog,
    metrics,
  });
  // Opened once and then kept, so a later migration by a newer build does not drain a server that still works.
  return { registry, auditLog, open: () => withCanonicalServices(async () => {}) };
}

// Pure helper: select which dependency probes to register based on config
// and the dedicated probe PG pool. OpenAI probe is included only when
// EMBEDDING_PROVIDER=openai — otherwise the probe would fail on zero-key
// (transformers / local) deployments.
export function selectDependencyProbes(
  config: ServiceConfig,
  probePool: PgPool,
): DependencyProbes {
  const probes: DependencyProbes = {
    postgres: buildPostgresProbe(probePool),
  };

  if (config.vectorBackend === "qdrant") {
    probes.qdrant = buildQdrantProbe({
      url: config.qdrant.url,
      apiKey: config.qdrant.apiKey,
    });
  }

  if (config.embedding.provider === "openai") {
    probes.openai = buildOpenAiProbe({ apiKey: config.openai.apiKey, baseUrl: process.env.OPENAI_BASE_URL });
  }

  return probes;
}

export function startOperatorServer(
  options: CreateOperatorServerOptions = {},
) {
  assertOperatorServerOptions(options, "start");

  const config = options.config ?? resolveServiceConfig();
  const log = options.logger ?? rootLogger;

  // Resolve tokens here (separately from createOperatorServer's own
  // resolution) so we can fail-closed BEFORE listen() opens a port. Without
  // this gate, a misconfigured production deploy (no MEMORY_API_TOKENS,
  // bind 0.0.0.0) would silently expose every endpoint to the internet.
  const tokens: BearerToken[] = options.bearerTokens
    ? normalizeTokens(options.bearerTokens)
    : loadBearerTokens(process.env);
  const oauthProtectedResource =
    options.oauthProtectedResource === undefined
      ? loadOAuthProtectedResourceConfig(process.env)
      : options.oauthProtectedResource;
  const oauthTokenVerifier =
    options.oauthTokenVerifier === undefined
      ? createOAuthTokenVerifier(
          loadOAuthTokenVerifierConfig(process.env, oauthProtectedResource),
        )
      : options.oauthTokenVerifier;
  assertSafeAuthConfig({
    tokenCount: tokens.length,
    tokens,
    host: config.host,
    oauthTokenValidationEnabled: oauthTokenVerifier !== null,
  });
  warnAboutWeakTokens(log, config.host, tokens);

  // Dedicated pool for /readyz dependency probes. Kept separate from
  // canonical-services so /readyz works before (or without) any tool call
  // bootstrapping the singleton. Only one `SELECT 1` is issued per probe, so
  // it stays at a single live connection in practice even when the pool's
  // configured maximum is higher.
  const probePool =
    options.probePool ??
    createPgPool({
      connectionString: config.databaseUrl,
      ...config.postgres.pool,
    });
  const dependencyProbes =
    options.dependencyProbes ?? selectDependencyProbes(config, probePool);

  const metrics = options.metrics ?? createMetricsRegistry();
  const backgroundWorkerStarter =
    options.backgroundWorkerStarter ?? startBackgroundWorkers;
  const backgroundQueueMetrics =
    options.backgroundQueueMetrics === undefined
      ? createBackgroundQueueMetricsCollector(probePool)
      : options.backgroundQueueMetrics;

  const server = createOperatorServer({
    ...options,
    config,
    logger: log,
    dependencyProbes,
    oauthProtectedResource,
    oauthTokenVerifier,
    metrics,
    backgroundQueueMetrics,
  });

  const stopping = new AbortController();
  let backgroundWorkers: BackgroundWorkersHandle | null = null;
  let backgroundWorkerStartup: Promise<BackgroundWorkersHandle | null> =
    Promise.resolve(null);
  const startWorkers = (): void => {
    backgroundWorkerStartup = Promise.resolve()
      .then(() =>
        backgroundWorkerStarter({
          logger: log,
          metrics,
          failFast: false,
          bootstrapServices: () =>
            bootstrapWithRetry(log, stopping.signal, () => bootstrapCanonicalServices(metrics.observeDependencyCall)),
        }),
      )
      .then((handle) => {
        backgroundWorkers = handle;
        return handle;
      })
      .catch((err: unknown) => {
        log.error(
          { event: "background_workers.start_failed", err },
          "failed to start background workers; continuing without them",
        );
        return null;
      });
  };
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      stopping.abort();
      cleanupPromise = settleCleanup([
        Promise.resolve().then(() => probePool.end()),
        backgroundWorkerStartup.then(async (handle) =>
          (handle ?? backgroundWorkers)?.stop(),
        ),
      ]);
    }
    return cleanupPromise;
  };
  operatorServerCleanup.set(server, cleanup);

  server.listen(config.port, config.host, () => {
    log.info(
      {
        event: "http.listening",
        host: config.host,
        port: config.port,
      },
      `developer-memory-os listening on http://${config.host}:${config.port}`,
    );
    startWorkers();
  });

  server.on("close", () => {
    void cleanup().catch((err: unknown) => {
      log.error(
        { event: "http.shutdown_cleanup_failed", err },
        "failed to clean up HTTP server resources",
      );
    });
  });
  server.on("error", (err: unknown) => {
    void cleanup().catch((cleanupError: unknown) => {
      log.error(
        { event: "http.shutdown_cleanup_failed", err: cleanupError },
        "failed to clean up HTTP server resources",
      );
    });
    log.error(
      { event: "http.listen_failed", err },
      "HTTP server failed; cleaning up resources",
    );
  });

  return server;
}

// compose.yaml gives the container 30 seconds before SIGKILL; the rest is for the workers.
const SHUTDOWN_GRACE_MS = 20_000;

export async function closeOperatorServer(server: HttpServer): Promise<void> {
  await closeHttpServer(server);
  await operatorServerCleanup.get(server)?.();
}

function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    const force = setTimeout(() => {
      rootLogger.warn({ event: "http.shutdown_requests_dropped" }, "requests did not finish in time; closing their connections");
      server.closeAllConnections();
    }, SHUTDOWN_GRACE_MS);
    server.close((err?: Error) => {
      clearTimeout(force);
      if (!err || isServerNotRunningError(err)) {
        resolve();
        return;
      }
      reject(err);
    });
    // An MCP client keeps its GET stream open forever and loses nothing when it ends.
    for (const stream of openMcpStreams.get(server) ?? []) stream.destroy();
  });
}

function isServerNotRunningError(err: Error): boolean {
  return (err as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING";
}

async function settleCleanup(tasks: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const rejected = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected.length === 0) {
    return;
  }
  if (rejected.length === 1) {
    throw rejected[0].reason;
  }
  throw new AggregateError(
    rejected.map((result) => result.reason),
    "multiple HTTP server cleanup steps failed",
  );
}

async function collectBackgroundQueueBacklog(input: {
  collector: BackgroundQueueMetricsCollector | null;
  logger: Logger;
}): Promise<BackgroundQueueBacklogSnapshot | undefined> {
  if (!input.collector) {
    return undefined;
  }

  try {
    return await input.collector.collect();
  } catch (err: unknown) {
    input.logger.error(
      { event: "background_queue_metrics.collect_failed", err },
      "failed to collect background queue backlog metrics",
    );
    return {
      collectSuccess: false,
      rows: [],
    };
  }
}

function assertOperatorServerOptions(
  value: unknown,
  mode: "create" | "start",
): asserts value is CreateOperatorServerOptions {
  const candidate = assertObject(value, "operator server options");

  assertOptionalServiceConfig(candidate.config);
  assertOptionalObject(candidate.registry, "registry");
  assertOptionalLogger(
    candidate.logger,
    mode,
    canAuthBeDisabled(candidate),
  );
  assertOptionalBearerTokens(candidate.bearerTokens);
  assertOptionalObject(candidate.dependencyProbes, "dependencyProbes");
  assertOptionalRateLimiter(candidate.rateLimiter);
  assertOptionalOAuthProtectedResource(
    candidate.oauthProtectedResource,
  );
  assertOptionalNullableOAuthTokenVerifier(candidate.oauthTokenVerifier);
  assertOptionalMetrics(candidate.metrics);
  assertOptionalBackgroundQueueMetrics(candidate.backgroundQueueMetrics);
  assertOptionalBackgroundWorkerStarter(candidate.backgroundWorkerStarter);
  assertOptionalProbePool(candidate.probePool);
}

function assertOptionalObject(value: unknown, fieldName: string): void {
  if (value === undefined) {
    return;
  }
  assertObject(value, fieldName);
}

function assertOptionalOAuthProtectedResource(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  assertOAuthProtectedResourceConfig(value);
}

function assertOptionalLogger(
  value: unknown,
  mode: "create" | "start",
  authCanBeDisabled: boolean,
): void {
  if (value === undefined) {
    return;
  }
  const logger = assertObject(value, "logger");
  assertFunction(logger.error, "logger.error");
  if (mode === "create") {
    if (authCanBeDisabled || logger.warn !== undefined) {
      assertFunction(logger.warn, "logger.warn");
    }
    return;
  }
  assertFunction(logger.warn, "logger.warn");
  assertFunction(logger.info, "logger.info");
}

function canAuthBeDisabled(
  options: Record<string, unknown>,
): boolean {
  const bearerTokens = options.bearerTokens;
  const oauthTokenVerifier = options.oauthTokenVerifier;
  if (Array.isArray(bearerTokens) && bearerTokens.length > 0) {
    return false;
  }
  if (oauthTokenVerifier !== undefined && oauthTokenVerifier !== null) {
    return false;
  }
  return true;
}

function assertOptionalServiceConfig(value: unknown): void {
  if (value === undefined) {
    return;
  }
  const config = assertObject(value, "config");
  assertString(config.host, "config.host");
  assertPort(config.port, "config.port");
  assertString(config.databaseUrl, "config.databaseUrl");
  const postgres = assertObject(config.postgres, "config.postgres");
  const pool = assertObject(postgres.pool, "config.postgres.pool");
  assertPositiveSafeInteger(pool.max, "config.postgres.pool.max");
  assertPositiveSafeInteger(
    pool.idleTimeoutMillis,
    "config.postgres.pool.idleTimeoutMillis",
  );
  assertPositiveSafeInteger(
    pool.connectionTimeoutMillis,
    "config.postgres.pool.connectionTimeoutMillis",
  );
  if (config.vectorBackend !== "qdrant" && config.vectorBackend !== "pgvector") {
    throw new Error('config.vectorBackend must be "qdrant" or "pgvector"');
  }
  if (config.vectorBackend === "qdrant") {
    const qdrant = assertObject(config.qdrant, "config.qdrant");
    assertString(qdrant.url, "config.qdrant.url");
    assertString(qdrant.apiKey, "config.qdrant.apiKey");
  }
  const embedding = assertObject(config.embedding, "config.embedding");
  if (
    embedding.provider !== "openai" &&
    embedding.provider !== "local" &&
    embedding.provider !== "transformers"
  ) {
    throw new Error(
      'config.embedding.provider must be "openai", "local", or "transformers"',
    );
  }
  if (embedding.provider === "openai") {
    const openai = assertObject(config.openai, "config.openai");
    assertString(openai.apiKey, "config.openai.apiKey");
  }
}

function assertOptionalBearerTokens(value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new Error("bearerTokens must be an array");
  }
  for (const [index, token] of value.entries()) {
    if (typeof token === "string") {
      assertNonBlankString(token, `bearerTokens[${index}]`);
      continue;
    }
    const entry = assertObject(token, `bearerTokens[${index}]`);
    if (typeof entry.token !== "string") {
      throw new Error(`bearerTokens[${index}].token must be a string`);
    }
    assertNonBlankString(entry.token, `bearerTokens[${index}].token`);
    if (
      entry.organizationId !== undefined &&
      typeof entry.organizationId !== "string"
    ) {
      throw new Error(
        `bearerTokens[${index}].organizationId must be a string`,
      );
    }
    if (entry.organizationId !== undefined) {
      assertNonBlankString(
        entry.organizationId,
        `bearerTokens[${index}].organizationId`,
      );
    }
  }
}

function assertOptionalRateLimiter(value: unknown): void {
  if (value === undefined) {
    return;
  }
  const rateLimiter = assertObject(value, "rateLimiter");
  assertFunction(rateLimiter.check, "rateLimiter.check");
}

function assertOptionalNullableOAuthTokenVerifier(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  const verifier = assertObject(value, "oauthTokenVerifier");
  assertFunction(verifier.verify, "oauthTokenVerifier.verify");
}

function assertOptionalMetrics(value: unknown): void {
  if (value === undefined) {
    return;
  }
  const metrics = assertObject(value, "metrics");
  assertFunction(metrics.observeHttpRequest, "metrics.observeHttpRequest");
  assertFunction(metrics.observeSweeperTick, "metrics.observeSweeperTick");
  assertFunction(metrics.setDependencyReport, "metrics.setDependencyReport");
  assertFunction(metrics.render, "metrics.render");
}

function assertOptionalBackgroundQueueMetrics(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  const collector = assertObject(value, "backgroundQueueMetrics");
  assertFunction(collector.collect, "backgroundQueueMetrics.collect");
}

function assertOptionalBackgroundWorkerStarter(value: unknown): void {
  if (value === undefined) {
    return;
  }
  assertFunction(value, "backgroundWorkerStarter");
}

function assertOptionalProbePool(value: unknown): void {
  if (value === undefined) {
    return;
  }
  const pool = assertObject(value, "probePool");
  assertFunction(pool.query, "probePool.query");
  assertFunction(pool.end, "probePool.end");
}

function assertString(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
}

function assertNonBlankString(
  value: string,
  fieldName: string,
): void {
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
}

function assertPort(value: unknown, fieldName: string): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 65_535
  ) {
    throw new Error(
      `${fieldName} must be a non-negative safe integer up to 65535`,
    );
  }
}

function assertPositiveSafeInteger(
  value: unknown,
  fieldName: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive safe integer`);
  }
}

if (isEntryPoint(import.meta.url, "../../app/server")) {
  const server = startOperatorServer();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    void closeOperatorServer(server)
      .then(() => {
        process.exit(0);
      })
      .catch((err: unknown) => {
        rootLogger.error(
          { event: "http.shutdown_failed", err },
          "failed to shut down HTTP server cleanly",
        );
        process.exit(1);
      });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
