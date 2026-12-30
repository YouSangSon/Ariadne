import type { IncomingMessage, ServerResponse } from "node:http";
import { CompactionRateLimitError } from "../../../application/usecases/apply-compaction.js";
import { CallerError, type CallerErrorReason } from "../../../domain/errors.js";
import {
  type ServiceToolName,
  validateToolInput,
} from "../../mcp/tool-schemas.js";
import type { BearerToken } from "../middleware/bearer-auth.js";
import { sendError, sendOk } from "../middleware/envelope.js";
import { asBusyError } from "../middleware/internal-errors.js";
import { JsonBodyError, readJsonBody } from "../middleware/json-body.js";
import { currentCaller } from "../../../infrastructure/identity/tool-caller.js";
import { checkOAuthScopes } from "../middleware/oauth-token-auth.js";
import {
  normalizeUnresolvedOrganizationId,
  resolveOrganizationId,
} from "../middleware/organization-resolution.js";
import { setOAuthInsufficientScopeHeader } from "../oauth-protected-resource.js";
import type { RouteContext } from "./types.js";

const STATUS_BY_REASON: Record<CallerErrorReason, number> = {
  invalid: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  busy: 503,
};

export function buildToolRouteHandler<K extends ServiceToolName>(
  toolName: K,
  ctx: RouteContext,
) {
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    auth?: BearerToken | null,
  ): Promise<void> => {
    try {
      const body = await readJsonBody(req);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        sendError(res, 400, "request body must be a JSON object");
        return;
      }

      const bodyRecord = body as Record<string, unknown>;
      const resolved = resolveOrganizationId(
        req,
        bodyRecord.organizationId,
        auth,
      );

      if (resolved.validationError) {
        sendError(res, 400, resolved.validationError);
        return;
      }

      const deny = (reason: string, toolInput: Record<string, unknown>, code?: string) => {
        const caller = currentCaller();
        if (caller) ctx.refused?.denied({ tool: toolName, reason, auth, caller, toolInput });
        sendError(res, 403, reason, code);
      };

      if (resolved.conflict) {
        const named = [bodyRecord.organizationId, req.headers["x-organization-id"]];
        deny("organizationId mismatch: token is bound to a different organization", {
          ...bodyRecord,
          organizationId: named.find((value) => typeof value === "string" && value.trim() !== auth?.organizationId),
        });
        return;
      }

      const enrichedInput =
        resolved.organizationId !== undefined
          ? { ...bodyRecord, organizationId: resolved.organizationId }
          : normalizeUnresolvedOrganizationId(bodyRecord);

      const scopeCheck = checkOAuthScopes(
        auth,
        toolName,
        enrichedInput,
        ctx.oauthProtectedResource ?? null,
      );
      if (!scopeCheck.ok) {
        setOAuthInsufficientScopeHeader(
          res,
          ctx.oauthProtectedResource ?? null,
          scopeCheck.challengeScope,
        );
        deny("insufficient_scope", enrichedInput, "insufficient_scope");
        return;
      }

      const validation = validateToolInput(toolName, enrichedInput);
      if (!validation.ok) {
        sendError(res, 400, validation.message);
        return;
      }

      const handler = ctx.registry[toolName] as (
        input: Record<string, unknown>,
      ) => Promise<unknown>;
      const result = await handler(validation.data);
      sendOk(res, 200, result);
    } catch (caught: unknown) {
      const error = asBusyError(caught);
      if (error !== caught) ctx.logger.error({ event: "http.tool_error", tool: toolName, err: caught }, "no database connection became free");
      if (error instanceof JsonBodyError) {
        sendError(res, error.status, error.message);
        return;
      }
      if (error instanceof CompactionRateLimitError) {
        const retryAfterSeconds = Math.ceil(error.retryAfterMs / 1000);
        res.setHeader("Retry-After", String(retryAfterSeconds));
        sendError(res, 429, "compaction rate limit exceeded; retry later");
        return;
      }
      if (error instanceof CallerError) {
        const busy = error.reason === "busy";
        if (busy) res.setHeader("Retry-After", "1");
        sendError(res, STATUS_BY_REASON[error.reason], error.message, busy ? "busy" : undefined);
        return;
      }

      ctx.logger.error(
        { event: "http.tool_error", tool: toolName, err: error },
        "tool handler failed",
      );
      sendError(res, 500, "internal server error");
    }
  };
}
