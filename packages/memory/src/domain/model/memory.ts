import type { MemoryRevalidation } from "../policies/memory-revalidation.js";
import type { EntityKind } from "../policies/entity-extraction.js";

export type ScopeType = "user" | "project";

export type ScopeRef = {
  scopeType: ScopeType;
  scopeId: string;
};

export type Durability = "ephemeral" | "durable" | "archived";

export type MemoryType = "decision" | "fact" | "summary";

export type SourceType = "decision" | "document" | "conversation";

export type MemorySourceInput = ScopeRef & {
  sourceType: SourceType;
  sourceRef?: string;
  externalId?: string;
  title?: string;
  uri?: string;
};

export type AddMemoryInput = ScopeRef & {
  source: MemorySourceInput;
  // Organization tag for multi-tenancy (e.g. "dev-team", "finance-team").
  // Defaults to "default" downstream if omitted, preserving single-tenant behavior.
  organizationId?: string;
  projectKey?: string;
  memoryType: MemoryType;
  title?: string;
  content: string;
  summary?: string;
  durability?: Durability;
  importance?: number;
};

export type SearchMemoryInput = {
  query: string;
  scopes: ScopeRef[];
  // Limit results to a single organization. Omitted = no org filter (legacy
  // single-tenant). Tools should pass this through from caller input.
  organizationId?: string;
  limit?: number;
};

export type MemorySource = ScopeRef & {
  id: number;
  // organizationId is always populated for records read from the canonical
  // store (defaults to 'default' for legacy rows). Marked optional only so
  // ad-hoc fixtures and in-memory test repositories don't have to spell it.
  organizationId?: string;
  sourceType: SourceType;
  externalId?: string;
  sourceRef?: string;
  title: string | null;
  uri: string | null;
  createdAt: string;
};

export type MemoryRecord = ScopeRef & {
  id: number;
  // See note on MemorySource.organizationId above.
  organizationId?: string;
  sourceId: number;
  projectKey?: string | null;
  memoryType: MemoryType;
  title?: string | null;
  content: string;
  summary?: string | null;
  durability?: Durability;
  importance?: number;
  tags?: string[];
  revalidation?: MemoryRevalidation | null;
  contentDigest?: string;
  recordDigest?: string;
  revalidationBinding?: { bindingMatchesRecord: boolean | null; sourceCurrentness: "unknown"; basis: "reported" };
  createdAt: string;
  updatedAt: string;
};

export type SearchMemoryResult = MemoryRecord & {
  source: MemorySource;
};

export type MemoryGraphEntityRef = {
  id: number;
  kind: EntityKind;
  normalized: string;
  displayText: string;
};

export type MemoryGraphEntity = MemoryGraphEntityRef & {
  organizationId?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  mentionCount: number;
  memoryIds: number[];
};

export type MemoryGraphRelationship = {
  id: number;
  organizationId?: string;
  fromEntityId: number;
  toEntityId: number;
  fromEntity: MemoryGraphEntityRef;
  toEntity: MemoryGraphEntityRef;
  relationType: "co_mentions" | "temporal_context" | string;
  evidenceMemoryRecordId: number;
  validFrom: string | null;
  validTo: string | null;
  confidence: number;
  createdAt: string;
};

export type MemoryGraphView = {
  entities: MemoryGraphEntity[];
  relationships: MemoryGraphRelationship[];
};

export type ListMemoryOptions = {
  limit?: number;
  // When set, restrict listing to a single organization. Repositories that
  // honor this option only return records whose organization_id matches.
  organizationId?: string;
  // Escape hatch for documented legacy single-tenant behavior. When
  // organizationId is undefined and this flag is not set, listMemory throws —
  // silent cross-org reads are a footgun once a second tenant is added.
  // Production wiring sets this from LEGACY_ANONYMOUS_SEARCH=true only when
  // the operator explicitly opts in.
  allowLegacyAnonymous?: boolean;
  // Compaction pin. When true, records linked to a goal_run that is still
  // 'active' are excluded from the result. Used only by the compaction
  // candidate load so an in-progress goal never loses context to dedup or
  // decay-archive; list_memory (review) leaves this unset and still sees them.
  excludePinnedGoalRuns?: boolean;
};

export type IngestJobStatus = "pending" | "processing" | "completed" | "failed";

export type IngestJobQdrantStatus = "pending" | "completed" | "failed";

export type IngestJob = {
  id: number;
  memoryRecordId: number;
  organizationId: string;
  status: IngestJobStatus;
  attempts: number;
  lastError: string | null;
  qdrantStatus: IngestJobQdrantStatus;
  qdrantAttempts: number;
  qdrantNextRetryAt: string | null;
  qdrantLastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type GoalRunScopeType = "project" | "user";

export type GoalRunStatus = "active" | "completed" | "abandoned";

export type GoalRunIterationOutcome = "success" | "failure" | "partial";

export type GoalRun = {
  id: number;
  organizationId: string;
  scopeType: GoalRunScopeType;
  scopeId: string;
  projectKey: string | null;
  goal: string;
  terminationCriteria: string | null;
  status: GoalRunStatus;
  iterationCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closeNote: string | null;
};

export type GoalRunIteration = {
  id: number;
  goalRunId: number;
  organizationId: string;
  iterationIndex: number;
  attempt: string;
  outcome: GoalRunIterationOutcome;
  summary: string | null;
  error: string | null;
  createdAt: string;
};

export type GoalRunWithIterations = GoalRun & {
  iterations: GoalRunIteration[];
};

export type StartGoalRunInput = {
  organizationId: string;
  scopeType: GoalRunScopeType;
  scopeId: string;
  projectKey?: string | null;
  goal: string;
  terminationCriteria?: string | null;
};

export type RecordIterationInput = {
  organizationId: string;
  goalRunId: number;
  /** Set when the caller may use no user scope but this one. */
  onlyUserScopeId?: string;
  attempt: string;
  outcome: GoalRunIterationOutcome;
  summary?: string | null;
  error?: string | null;
  memoryIds?: number[];
};

export type ListGoalRunsInput = {
  organizationId: string;
  scopeType: GoalRunScopeType;
  scopeId: string;
  status?: GoalRunStatus;
};

export type CloseGoalRunInput = {
  organizationId: string;
  goalRunId: number;
  onlyUserScopeId?: string;
  note?: string | null;
};