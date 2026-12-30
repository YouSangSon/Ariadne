import type { AuditLogRepository, AuditMetadata } from "../../../application/ports/audit-log.js";
import type { ToolCaller, ToolMetrics } from "../../../application/ports/tool-runtime.js";
import { auditMetadata } from "../../../application/tools/audit-metadata.js";
import { loggableInput } from "../../../domain/policies/tool-input.js";
import { currentCaller } from "../../../infrastructure/identity/tool-caller.js";
import type { Logger } from "../../../infrastructure/observability/logger.js";
import type { BearerToken } from "./bearer-auth.js";
import { createTokenBucketLimiter } from "./rate-limit.js";

export type RefusedRequests = {
  /** A known caller asked for something that its credential does not allow. */
  denied(call: {
    tool: string;
    reason: string;
    auth: BearerToken | null | undefined;
    caller: ToolCaller;
    toolInput: Record<string, unknown>;
  }): void;
  /** Nobody is known yet, so this reaches the server log only. */
  unauthorized(caller: ToolCaller, path: string): void;
  rateLimited(caller: ToolCaller, path: string): void;
  identityProviderUnavailable(caller: ToolCaller, path: string, err: unknown): void;
  overloaded(tool: string): void;
};

const MAX_DENIED_IDS = 100;

// The schema has not limited the lists of a denied call, and any token can send one.
function bounded(metadata: AuditMetadata): AuditMetadata {
  return Object.fromEntries(Object.entries(metadata).flatMap(([name, value]) =>
    Array.isArray(value) && value.length > MAX_DENIED_IDS
      ? [[name, value.slice(0, MAX_DENIED_IDS)], [`${name}Count`, value.length]]
      : [[name, value]]));
}

export function createRefusedRequests(input: {
  logger: Logger;
  auditLog?: AuditLogRepository;
  metrics?: ToolMetrics;
}): RefusedRequests {
  const { logger, auditLog, metrics } = input;
  // Anyone can send refused requests without end. The HTTP metrics count all of them.
  const logLimit = createTokenBucketLimiter({ capacity: 10, windowMs: 60_000 });
  const warn = (event: string, fields: Record<string, unknown>, message: string) => {
    if (logLimit.check(event).allowed) logger.warn({ event, ...fields }, message);
  };

  return {
    denied({ tool, reason, auth, caller, ...call }) {
      const toolInput: Record<string, unknown> = loggableInput(call.toolInput).input;
      const requested = typeof toolInput.organizationId === "string"
        ? toolInput.organizationId.trim().slice(0, 200).replace(/\p{Surrogate}/gu, "") // the cut may split a character
        : undefined;
      const organizationId = auth?.organizationId ?? (requested || "default");
      metrics?.observeToolCall(tool, "denied");
      logger.warn(
        { event: "tool.denied", tool, reason, organizationId, actor: caller.actor, requestId: caller.requestId },
        "tool call denied",
      );
      void auditLog
        ?.record({
          organizationId,
          actor: caller.actor ?? "anonymous",
          tool,
          outcome: "error",
          errorMessage: reason,
          durationMs: 0,
          requestId: caller.requestId,
          metadata: {
            ...bounded(auditMetadata({ tool, toolInput, caller })),
            denied: true,
            ...(requested && requested !== organizationId ? { requestedOrganizationId: requested } : {}),
          },
        })
        .catch((err: unknown) => {
          metrics?.observeAuditWriteFailure();
          logger.warn({ event: "audit.record_failed", auditOutcome: "error", err, tool }, "audit record failed");
        });
    },
    unauthorized({ address, requestId, via }, path) {
      warn("auth.rejected", { address, requestId, via, path }, "request without a valid token");
    },
    rateLimited({ actor, address, requestId, via }, path) {
      warn("rate_limit.exceeded", { actor, address, requestId, via, path }, "rate limit exceeded");
    },
    identityProviderUnavailable({ address, requestId, via }, path, err) {
      warn("auth.identity_provider_unavailable", { address, requestId, via, path, err }, "cannot check OAuth tokens");
    },
    overloaded(tool) {
      metrics?.observeToolCall(tool, "busy");
      const { actor, address, requestId, via } = currentCaller() ?? {};
      warn("tool.overloaded", { actor, address, requestId, via, tool }, "too many tool calls in progress");
    },
  };
}
