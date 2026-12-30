import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ToolRegistry } from "../../application/contracts/tools.js";
import {
  assertFunction,
  assertObject,
} from "../../application/tools/tool-registry-validation.js";
import { runAsCaller } from "../../infrastructure/identity/tool-caller.js";
import type { Logger } from "../../infrastructure/observability/logger.js";
import { createMcpServer } from "../mcp/server.js";
import {
  authenticateBearer,
  IdentityProviderUnavailableError,
  type BearerToken,
  type OAuthTokenVerifier,
} from "./middleware/bearer-auth.js";
import { hideInternalErrors } from "./middleware/internal-errors.js";
import { JsonBodyError, readJsonBody } from "./middleware/json-body.js";
import {
  createMcpToolAuthorizer,
  findMissingScopes,
  withAuthenticatedRegistry,
  type McpCallGate,
} from "./middleware/mcp-http-auth.js";
import { resolveOrganizationId } from "./middleware/organization-resolution.js";
import {
  assertRateLimitDecision,
  type RateLimiter,
} from "./middleware/rate-limit.js";
import { isAllowedOrigin, validateHostHeader } from "./middleware/request-source.js";
import type { RefusedRequests } from "./middleware/refused-requests.js";
import { toolCallerFor, type RequestOrigin } from "./middleware/tool-caller.js";
import {
  setOAuthInsufficientScopeHeader,
  setOAuthWwwAuthenticateHeader,
  type OAuthProtectedResourceConfig,
} from "./oauth-protected-resource.js";

const MAX_BATCH_MESSAGES = 100;

export type HandleMcpHttpRequestOptions = {
  req: IncomingMessage;
  res: ServerResponse;
  registry: ToolRegistry;
  bearerTokens: readonly BearerToken[];
  oauthTokenVerifier: OAuthTokenVerifier | null;
  rateLimiter: RateLimiter | null;
  logger: Logger;
  origin?: RequestOrigin;
  refused?: RefusedRequests;
  oauthProtectedResource?: OAuthProtectedResourceConfig | null;
  allowedHostnames?: readonly string[];
};

export async function handleMcpHttpRequest(
  options: HandleMcpHttpRequestOptions,
): Promise<void> {
  assertHandleMcpHttpRequestOptions(options);

  const {
    req,
    res,
    registry,
    bearerTokens,
    oauthTokenVerifier,
    rateLimiter,
    logger,
    origin = {},
    refused,
    oauthProtectedResource = null,
    allowedHostnames,
  } = options;

  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
    sendJsonRpcError(res, 405, -32000, "Method not allowed");
    return;
  }

  if (allowedHostnames && allowedHostnames.length > 0) {
    const hostError = validateHostHeader(req.headers.host, allowedHostnames);
    if (hostError) {
      sendJsonRpcError(res, 403, -32000, hostError);
      return;
    }
  }

  if (!isAllowedOrigin(req.headers.origin)) {
    sendJsonRpcError(res, 403, -32000, "Forbidden origin");
    return;
  }

  let matchedToken: BearerToken | null = null;
  if (bearerTokens.length > 0 || oauthTokenVerifier) {
    try {
      matchedToken = await authenticateBearer(
        typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : undefined,
        bearerTokens,
        oauthTokenVerifier,
      );
    } catch (error: unknown) {
      if (!(error instanceof IdentityProviderUnavailableError)) throw error;
      refused?.identityProviderUnavailable(toolCallerFor(null, origin), "/mcp", error);
      res.setHeader("Retry-After", "5");
      sendJsonRpcError(res, 503, -32000, "Cannot check the token: the authorization server is unavailable");
      return;
    }
    if (!matchedToken) {
      setOAuthWwwAuthenticateHeader(res, oauthProtectedResource, req.headers.authorization);
      refused?.unauthorized(toolCallerFor(null, origin), "/mcp");
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }
  }

  const caller = toolCallerFor(matchedToken, origin);
  const exceedsRateLimit = (cost: number): boolean => {
    if (!rateLimiter) return false;
    const decision = rateLimiter.check(matchedToken?.token ?? "anonymous", cost);
    assertRateLimitDecision(decision);
    if (decision.allowed) return false;
    res.setHeader(
      "Retry-After",
      Math.ceil(decision.retryAfterMs / 1000).toString(),
    );
    refused?.rateLimited(caller, "/mcp");
    sendJsonRpcError(res, 429, -32002, "Rate limit exceeded");
    return true;
  };
  if (exceedsRateLimit(1)) return;

  const { validationError } = resolveOrganizationId(req, undefined, matchedToken);
  if (validationError) {
    sendJsonRpcError(res, 400, -32000, validationError);
    return;
  }

  const gate: McpCallGate = {
    req,
    res,
    auth: matchedToken,
    oauthProtectedResource,
    onDenied: (tool, reason, toolInput) =>
      refused?.denied({ tool, reason, auth: matchedToken, caller, toolInput }),
  };
  const guardedRegistry = hideInternalErrors(
    withAuthenticatedRegistry(registry, gate),
    logger,
  );

  const server = createMcpServer({
    registry: guardedRegistry,
    authorizeTool: createMcpToolAuthorizer(gate),
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  let cleanupInFinally = true;
  let cleanedUp = false;
  const cleanup = async () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    await Promise.allSettled([
      Promise.resolve().then(() => transport.close()),
      Promise.resolve().then(() => server.close()),
    ]);
  };
  const cleanupOnClose = () => {
    void cleanup();
  };
  res.once("close", cleanupOnClose);

  try {
    await server.connect(transport);
    const parsedBody =
      req.method === "POST"
        ? await readJsonBody(req)
        : undefined;
    if (Array.isArray(parsedBody) && parsedBody.length > 1 && exceedsRateLimit(parsedBody.length - 1)) return;
    // The transport has the same limit, but the check of the scopes records every denied call before it.
    if (Array.isArray(parsedBody) && parsedBody.length > MAX_BATCH_MESSAGES) {
      sendJsonRpcError(res, 400, -32600, `Invalid Request: Batch must not exceed ${MAX_BATCH_MESSAGES} messages`);
      return;
    }
    const missingScopes = findMissingScopes(gate, parsedBody);
    if (missingScopes.length > 0) {
      setOAuthInsufficientScopeHeader(res, oauthProtectedResource, missingScopes.join(" "));
      sendJsonRpcError(res, 403, -32003, "insufficient_scope");
      return;
    }
    await runAsCaller(caller, () =>
      transport.handleRequest(req, res, parsedBody),
    );
    cleanupInFinally = false;
  } catch (error: unknown) {
    logger.error({ event: "mcp_http.error", err: error }, "MCP HTTP request failed");
    if (!res.headersSent) {
      if (error instanceof JsonBodyError) {
        sendJsonRpcError(res, error.status, -32000, error.message);
        return;
      }
      sendJsonRpcError(res, 500, -32603, "Internal server error");
    }
  } finally {
    if (cleanupInFinally) {
      await cleanup();
    }
  }
}

function assertHandleMcpHttpRequestOptions(
  value: unknown,
): asserts value is HandleMcpHttpRequestOptions {
  const candidate = assertObject(value, "MCP HTTP request options");
  const req = assertObject(candidate.req, "req");
  assertObject(req.headers, "req.headers");

  const res = assertObject(candidate.res, "res");
  assertFunction(res.writeHead, "res.writeHead");
  assertFunction(res.end, "res.end");
  assertFunction(res.setHeader, "res.setHeader");
  assertFunction(res.once, "res.once");

  assertObject(candidate.registry, "registry");
  assertBearerTokens(candidate.bearerTokens);
  assertNullableObject(candidate.oauthTokenVerifier, "oauthTokenVerifier");
  if (candidate.oauthTokenVerifier !== null) {
    assertFunction(
      candidate.oauthTokenVerifier.verify,
      "oauthTokenVerifier.verify",
    );
  }
  assertNullableObject(candidate.rateLimiter, "rateLimiter");
  if (candidate.rateLimiter !== null) {
    assertFunction(candidate.rateLimiter.check, "rateLimiter.check");
  }

  const logger = assertObject(candidate.logger, "logger");
  assertFunction(logger.error, "logger.error");

  if (
    candidate.oauthProtectedResource !== undefined &&
    candidate.oauthProtectedResource !== null
  ) {
    assertObject(candidate.oauthProtectedResource, "oauthProtectedResource");
  }

  if (candidate.allowedHostnames !== undefined) {
    assertStringArray(candidate.allowedHostnames, "allowedHostnames");
  }
}

function assertArray(value: unknown, fieldName: string): asserts value is unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
}

function assertStringArray(
  value: unknown,
  fieldName: string,
): asserts value is string[] {
  assertArray(value, fieldName);
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      throw new Error(`${fieldName}[${index}] must be a string`);
    }
  }
}

function assertBearerTokens(value: unknown): asserts value is BearerToken[] {
  assertArray(value, "bearerTokens");
  for (const [index, token] of value.entries()) {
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

function assertNullableObject(
  value: unknown,
  fieldName: string,
): asserts value is Record<string, unknown> | null {
  if (value !== null) {
    assertObject(value, fieldName);
  }
}

function assertNonBlankString(value: string, fieldName: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}
