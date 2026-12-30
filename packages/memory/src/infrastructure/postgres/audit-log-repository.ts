import type { AuditLogEntry, AuditLogFilter, AuditLogRepository, AuditMetadata, AuditOutcome, StoredAuditLogEntry } from "../../application/ports/audit-log.js";
import { assertNonBlankText } from "../../domain/policies/memory-content.js";
import type { PgPool } from "./connection.js";
import { toIsoString, toNumber } from "./db-utils.js";

type AuditLogRow = {
  id: number | string;
  organization_id: string;
  actor: string;
  tool: string;
  project_key: string | null;
  outcome: unknown;
  error_message: string | null;
  duration_ms: number | string;
  request_id: string | null;
  metadata?: AuditMetadata | null;
  created_at: string | Date;
};

export function createAuditLogRepository(pool: PgPool): AuditLogRepository {
  assertAuditLogPool(pool);

  return {
    async record(entry) {
      assertAuditLogEntry(entry);
      const organizationId = normalizeRequiredText(
        entry.organizationId,
        "organizationId",
      );
      const actor = normalizeRequiredText(entry.actor, "actor");
      const tool = normalizeRequiredText(entry.tool, "tool");
      const projectKey = normalizeOptionalNonBlankText(entry.projectKey);
      const errorMessage = normalizeOptionalText(entry.errorMessage);
      const requestId = normalizeOptionalNonBlankText(entry.requestId);

      await pool.query(
        `
          INSERT INTO audit_log (
            organization_id,
            actor,
            tool,
            project_key,
            outcome,
            error_message,
            duration_ms,
            request_id,
            metadata
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [
          organizationId,
          actor,
          tool,
          projectKey,
          entry.outcome,
          errorMessage != null
            ? errorMessage.slice(0, MAX_ERROR_MESSAGE_LENGTH)
            : null,
          entry.durationMs,
          requestId,
          entry.metadata ? JSON.stringify(entry.metadata) : null,
        ],
      );
    },

    async listByOrganization(organizationId, options) {
      assertNonBlankText(organizationId, "organizationId");
      const normalizedOrganizationId = normalizeRequiredText(
        organizationId,
        "organizationId",
      );

      const limit = resolveAuditLimit(options);
      const params: unknown[] = [normalizedOrganizationId, limit];
      const filters: string[] = [];
      const filterBy = (condition: string, value: unknown) => {
        if (value !== undefined) filters.push(`AND ${condition}$${params.push(value)}`);
      };
      filterBy("tool = ", options?.tool);
      filterBy("actor = ", options?.actor);
      filterBy("id < ", options?.beforeId);
      filterBy("outcome = ", options?.outcome);
      filterBy("created_at >= ", options?.since === undefined ? undefined : new Date(options.since));
      filterBy("created_at < ", options?.until === undefined ? undefined : new Date(options.until));
      // shortcut: reads the rows of the organization one by one, add a GIN index when that gets slow.
      filterBy(
        "metadata @> ",
        options?.memoryId === undefined ? undefined : JSON.stringify({ memoryIds: [options.memoryId] }),
      );
      const result = await pool.query<AuditLogRow>(
        `
          SELECT
            id,
            organization_id,
            actor,
            tool,
            project_key,
            outcome,
            error_message,
            duration_ms,
            request_id,
            metadata,
            created_at
          FROM audit_log
          WHERE organization_id = $1 ${filters.join(" ")}
          ORDER BY id DESC
          LIMIT $2
        `,
        params,
      );

      return result.rows.map(mapAuditLogRow);
    },
  };
}

function mapAuditLogRow(row: AuditLogRow): StoredAuditLogEntry {
  return {
    id: toPositiveSafeInteger(row.id, "audit log id"),
    organizationId: mapRequiredText(
      row.organization_id,
      "audit log organization_id",
    ),
    actor: mapRequiredText(row.actor, "audit log actor"),
    tool: mapRequiredText(row.tool, "audit log tool"),
    projectKey: mapNullableNonBlankText(
      row.project_key,
      "audit log project_key",
    ),
    outcome: toAuditOutcome(row.outcome),
    errorMessage: mapNullableText(
      row.error_message,
      "audit log error_message",
    ),
    durationMs: toNonNegativeSafeInteger(
      row.duration_ms,
      "audit log duration_ms",
    ),
    requestId: mapNullableNonBlankText(
      row.request_id,
      "audit log request_id",
    ),
    ...(row.metadata ? { metadata: row.metadata } : {}),
    createdAt: toIsoString(row.created_at),
  };
}

function toPositiveSafeInteger(value: unknown, fieldName: string): number {
  const numberValue = toNumber(value);
  if (!Number.isSafeInteger(numberValue) || numberValue <= 0) {
    throw new Error(`${fieldName} must be a positive safe integer`);
  }
  return numberValue;
}

function toNonNegativeSafeInteger(value: unknown, fieldName: string): number {
  const numberValue = toNumber(value);
  if (!Number.isSafeInteger(numberValue) || numberValue < 0) {
    throw new Error(`${fieldName} must be a non-negative safe integer`);
  }
  return numberValue;
}

function mapRequiredText(value: unknown, fieldName: string): string {
  assertNonBlankText(value, fieldName);
  return value.trim();
}

function mapNullableText(value: unknown, fieldName: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized ? normalized : null;
  }
  throw new Error(`${fieldName} must be a string or null`);
}

function mapNullableNonBlankText(
  value: unknown,
  fieldName: string,
): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string or null`);
  }
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
  return value.trim();
}

function toAuditOutcome(value: unknown): AuditOutcome {
  assertAuditOutcome(value, "audit log outcome");
  return value;
}

function normalizeRequiredText(value: string, fieldName: string): string {
  assertNonBlankText(value, fieldName);
  return value.trim();
}

function normalizeOptionalNonBlankText(
  value: string | null | undefined,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return value.trim();
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const normalized = value.trim();
  return normalized ? normalized : null;
}

const DEFAULT_AUDIT_LIMIT = 100;
const MAX_AUDIT_LIMIT = 1000;
const MAX_ERROR_MESSAGE_LENGTH = 1024;

function assertAuditLogPool(value: unknown): asserts value is PgPool {
  const candidate = assertObject(value, "audit log pool");
  assertFunction(candidate.query, "audit log pool.query");
}

function assertAuditLogEntry(
  value: unknown,
): asserts value is AuditLogEntry {
  const candidate = assertObject(value, "audit log entry");
  assertNonBlankText(candidate.organizationId, "organizationId");
  assertNonBlankText(candidate.actor, "actor");
  assertNonBlankText(candidate.tool, "tool");
  assertOptionalNonBlankStringOrNull(candidate.projectKey, "projectKey");
  assertAuditOutcome(candidate.outcome, "outcome");
  assertOptionalStringOrNull(candidate.errorMessage, "errorMessage");
  assertNonNegativeFiniteNumber(candidate.durationMs, "durationMs");
  assertOptionalNonBlankStringOrNull(candidate.requestId, "requestId");
}

function resolveAuditLimit(options: AuditLogFilter | undefined): number {
  if (options === undefined) {
    return DEFAULT_AUDIT_LIMIT;
  }
  const candidate = assertObject(options, "audit log list options");
  return clampAuditLimit(candidate.limit as number | undefined);
}

function clampAuditLimit(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_AUDIT_LIMIT;
  }
  if (!Number.isInteger(value) || value < 1 || value > MAX_AUDIT_LIMIT) {
    throw new Error(
      `audit log limit must be a positive integer up to ${MAX_AUDIT_LIMIT}`,
    );
  }
  return value;
}

function assertAuditOutcome(
  value: unknown,
  fieldName: string,
): asserts value is AuditOutcome {
  if (value !== "ok" && value !== "error") {
    throw new Error(`${fieldName} must be "ok" or "error"`);
  }
}

function assertObject(
  value: unknown,
  fieldName: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertFunction(value: unknown, fieldName: string): void {
  if (typeof value !== "function") {
    throw new Error(`${fieldName} must be a function`);
  }
}

function assertOptionalStringOrNull(value: unknown, fieldName: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string when provided`);
  }
}

function assertOptionalNonBlankStringOrNull(
  value: unknown,
  fieldName: string,
): void {
  if (value === undefined || value === null) {
    return;
  }
  assertNonBlankText(value, fieldName);
}

function assertNonNegativeFiniteNumber(
  value: unknown,
  fieldName: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative finite number`);
  }
}
export { type AuditLogEntry, type AuditLogRepository, type AuditOutcome, type StoredAuditLogEntry } from "../../application/ports/audit-log.js";
