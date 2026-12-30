import { CallerError } from "../../domain/errors.js";
import type { AddMemoryInput, ScopeType } from "../../domain/model/memory.js";
import { UserScopeRequiredError } from "./user-scope.js";

export const SUPPORTED_MEMORY_KINDS = ["decision", "summary", "fact"] as const;
export const SUPPORTED_DURABILITY_VALUES = [
  "ephemeral",
  "durable",
  "archived",
] as const;
export const SUPPORTED_SCOPE_TYPES = ["project", "user"] as const;
export const SUPPORTED_GOAL_RUN_OUTCOMES = [
  "success",
  "failure",
  "partial",
] as const;
export const SUPPORTED_GOAL_RUN_STATUSES = [
  "active",
  "completed",
  "abandoned",
] as const;
export const POSTGRES_INTEGER_MIN = -2147483648;
export const POSTGRES_INTEGER_MAX = 2147483647;

export function formatMemoryIdentifier(record: {
  scopeType: string;
  scopeId: string;
  id: number;
}): string {
  assertFormatMemoryIdentifierRecord(record);
  return `${record.scopeType}:${record.scopeId}:${record.id}`;
}

export function requireProjectKey(
  projectKey: unknown,
  scope: ScopeType,
): string {
  if (projectKey === undefined) {
    throw new CallerError(
      `projectKey is required for ${scope} scope operations and must contain non-whitespace text`,
    );
  }
  if (typeof projectKey !== "string") {
    throw new CallerError("projectKey must be a string");
  }
  const normalized = projectKey.trim();
  if (normalized.length === 0) {
    throw new CallerError(
      `projectKey is required for ${scope} scope operations and must contain non-whitespace text`,
    );
  }

  return normalized;
}

export function requireUserScopeId(userScopeId: unknown): string {
  if (userScopeId === undefined) {
    throw new UserScopeRequiredError();
  }
  if (typeof userScopeId !== "string") {
    throw new CallerError("userScopeId must be a string");
  }
  const normalized = userScopeId.trim();
  if (normalized.length === 0) {
    throw new CallerError("userScopeId could not be resolved to non-whitespace text");
  }

  return normalized;
}

export function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return 10;
  }
  if (typeof limit !== "number") {
    throw new CallerError("limit must be a number");
  }
  if (!Number.isInteger(limit) || limit <= 0 || limit > 100) {
    throw new CallerError("limit must be a positive integer up to 100");
  }
  return limit;
}

export function optionalNonBlankText(
  value: string | null | undefined,
  fieldName = "value",
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new CallerError(`${fieldName} must be a string`);
  }
  const normalized = value.trim();
  return normalized.length === 0 ? null : normalized;
}

export function assertPositiveIntegerArray(
  values: readonly number[] | undefined,
  fieldName: string,
): void {
  if (values === undefined) {
    return;
  }
  if (!Array.isArray(values)) {
    throw new CallerError(`${fieldName} must be an array`);
  }
  for (const value of values) {
    assertPositiveInteger(value, fieldName);
  }
}

export function assertPositiveInteger(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CallerError(`${fieldName} must be a positive safe integer`);
  }
}

export function assertOptionalPositiveInteger(
  value: number | undefined,
  fieldName: string,
  max?: number,
): void {
  if (value === undefined) {
    return;
  }
  assertPositiveInteger(value, fieldName);
  if (max !== undefined && value > max) {
    throw new CallerError(`${fieldName} must be at most ${max}`);
  }
}

export function assertOptionalIsoDateTime(
  value: string | undefined,
  fieldName: string,
): void {
  if (value !== undefined && !isIsoDateTime(value)) {
    throw new CallerError(`${fieldName} must be an ISO 8601 time with an offset, such as 2026-12-30T00:00:00Z`);
  }
}

function isIsoDateTime(value: unknown): boolean {
  const day = typeof value === "string" ? /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(value)?.[1] : undefined;
  // Date moves a day that does not exist, such as 30 February, to the next month.
  return day !== undefined && Number.isFinite(Date.parse(value as string)) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

export function assertOptionalPostgresInteger(
  value: number | undefined,
  fieldName: string,
): void {
  if (value === undefined) {
    return;
  }
  if (
    !Number.isInteger(value) ||
    value < POSTGRES_INTEGER_MIN ||
    value > POSTGRES_INTEGER_MAX
  ) {
    throw new CallerError(`${fieldName} must be a Postgres integer`);
  }
}

export function assertOptionalAllowedValue(
  value: string | undefined,
  fieldName: string,
  allowedValues: readonly string[],
): void {
  if (value === undefined) {
    return;
  }
  if (!allowedValues.includes(value)) {
    throw new CallerError(
      `${fieldName} must be one of: ${allowedValues.join(", ")}`,
    );
  }
}

export function assertAllowedValue(
  value: string | undefined,
  fieldName: string,
  allowedValues: readonly string[],
): void {
  if (value === undefined || !allowedValues.includes(value)) {
    throw new CallerError(
      `${fieldName} must be one of: ${allowedValues.join(", ")}`,
    );
  }
}

export function assertOptionalNonNegativeFiniteNumber(
  value: number | undefined,
  fieldName: string,
): void {
  if (value === undefined) {
    return;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new CallerError(`${fieldName} must be a non-negative finite number`);
  }
}

export function assertOptionalPositiveFiniteNumber(
  value: number | undefined,
  fieldName: string,
  max?: number,
): void {
  if (value === undefined) {
    return;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new CallerError(`${fieldName} must be a positive finite number`);
  }
  if (max !== undefined && value > max) {
    throw new CallerError(`${fieldName} must be at most ${max}`);
  }
}

export function assertProvidedScopeIdentifiers(input: {
  projectKey?: string;
  userScopeId?: string;
}): void {
  if (input.projectKey !== undefined) {
    requireProjectKey(input.projectKey, "project");
  }
  if (input.userScopeId !== undefined) {
    requireUserScopeId(input.userScopeId);
  }
}

export function ensureGovernanceCanonicalMode(hasOverrides: boolean): void {
  if (hasOverrides) {
    throw new CallerError(
      "memory governance tools require canonical services (Postgres + vector index); " +
        "legacy repository or retrieval overrides are not supported.",
    );
  }
}

export function toMemoryType(kind: string): AddMemoryInput["memoryType"] {
  if (typeof kind !== "string") {
    throw new CallerError("memory kind must be a string");
  }

  switch (kind) {
    case "decision":
    case "summary":
    case "fact":
      return kind;
    default:
      throw new CallerError(`Unsupported memory kind: ${kind}`);
  }
}

export function summarize(content: string): string {
  if (typeof content !== "string") {
    throw new CallerError("content must be a string");
  }

  return content.slice(0, 80);
}

function assertFormatMemoryIdentifierRecord(record: unknown): void {
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    throw new Error("memory identifier record must be an object");
  }

  const candidate = record as Record<string, unknown>;
  assertNonBlankString(candidate.scopeType, "scopeType");
  assertNonBlankString(candidate.scopeId, "scopeId");
  assertPositiveSafeInteger(candidate.id, "id");
}

function assertPositiveSafeInteger(value: unknown, fieldName: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive safe integer`);
  }
}

function assertNonBlankString(value: unknown, fieldName: string): void {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
}

function assertOptionalString(value: unknown, fieldName: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
}