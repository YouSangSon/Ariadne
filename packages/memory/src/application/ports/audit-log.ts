


export type AuditOutcome = "ok" | "error";

export type AuditMetadata = Record<string, string | number | boolean | number[] | string[]>;

export type AuditLogEntry = {
  organizationId: string;
  actor: string;
  tool: string;
  projectKey?: string | null;
  outcome: AuditOutcome;
  errorMessage?: string | null;
  durationMs: number;
  requestId?: string | null;
  metadata?: AuditMetadata | null;
};

export type AuditLogFilter = {
  limit?: number;
  tool?: string;
  actor?: string;
  /** Calls that read or changed this memory. */
  memoryId?: number;
  /** Entries older than this ID, for the next page. */
  beforeId?: number;
  outcome?: AuditOutcome;
  /** ISO 8601 with an offset. Entries from this moment on. */
  since?: string;
  /** ISO 8601 with an offset. Entries before this moment. */
  until?: string;
};

export type StoredAuditLogEntry = AuditLogEntry & {
  id: number;
  createdAt: string;
};

export type AuditLogRepository = {
  record(entry: AuditLogEntry): Promise<void>;
  listByOrganization(
    organizationId: string,
    options?: AuditLogFilter,
  ): Promise<StoredAuditLogEntry[]>;
};
