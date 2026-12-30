import type { ToolRegistry } from "../contracts/tools.js";
import type { AuditLogRepository } from "../ports/audit-log.js";
import { assertNonBlankText } from "../../domain/policies/memory-content.js";
import { assertOptionalAllowedValue, assertOptionalIsoDateTime, assertOptionalPositiveInteger } from "./tool-utils.js";

type AuditToolHandlers = Pick<ToolRegistry, "list_audit_log">;

export function createAuditToolHandlers(input: {
  auditLog?: AuditLogRepository;
}): AuditToolHandlers {
  const { auditLog } = input;

  return {
    async list_audit_log(toolInput) {
      if (!auditLog) {
        throw new Error(
          "audit log not configured: pass options.auditLog to enable list_audit_log",
        );
      }
      assertOptionalPositiveInteger(toolInput.limit, "limit", 1000);
      assertOptionalPositiveInteger(toolInput.memoryId, "memoryId");
      assertOptionalPositiveInteger(toolInput.beforeId, "beforeId");
      assertOptionalAllowedValue(toolInput.outcome, "outcome", ["ok", "error"]);
      assertOptionalIsoDateTime(toolInput.since, "since");
      assertOptionalIsoDateTime(toolInput.until, "until");
      if (toolInput.tool !== undefined) assertNonBlankText(toolInput.tool, "tool");
      if (toolInput.actor !== undefined) assertNonBlankText(toolInput.actor, "actor");
      const organizationId = toolInput.organizationId?.trim() ?? "default";
      const entries = await auditLog.listByOrganization(organizationId, {
        limit: toolInput.limit,
        tool: toolInput.tool?.trim(),
        actor: toolInput.actor?.trim(),
        memoryId: toolInput.memoryId,
        beforeId: toolInput.beforeId,
        outcome: toolInput.outcome,
        since: toolInput.since,
        until: toolInput.until,
      });
      return {
        ok: true,
        organizationId,
        entries: entries.map((entry) => ({
          id: entry.id,
          organizationId: entry.organizationId,
          actor: entry.actor,
          tool: entry.tool,
          projectKey: entry.projectKey ?? null,
          outcome: entry.outcome,
          errorMessage: entry.errorMessage ?? null,
          durationMs: entry.durationMs,
          requestId: entry.requestId ?? null,
          metadata: entry.metadata ?? null,
          createdAt: entry.createdAt,
        })),
      };
    },
  };
}
