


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
