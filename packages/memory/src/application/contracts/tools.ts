import type { MemoryRevalidation } from "../../domain/policies/memory-revalidation.js";
import type { inspectMemoryImpact } from "../tools/memory-revalidation.js";
import type { CompactMemoryToolResult } from "../../domain/model/compaction.js";
import type { EmbeddingSettings } from "./embedding-settings.js";
// MCP server tool surface types. Extracted from server.ts to keep that file
// focused on runtime wiring. server.ts re-exports these so external importers
// (cli.ts, tests, scripts) keep their existing import paths unchanged.

import type { Durability, GoalRun, GoalRunIteration, GoalRunIterationOutcome, GoalRunStatus, GoalRunWithIterations, MemoryGraphEntity, MemoryGraphRelationship, MemoryType, ScopeType, SearchMemoryResult } from "../../domain/model/memory.js";
import type {
  ContextPackSections,
  ContextPackSelectionRationale,
} from "../../domain/policies/build-context-pack.js";
import type { EntityKind } from "../../domain/policies/entity-extraction.js";
import type { AuditLogFilter, AuditLogRepository, AuditMetadata, AuditOutcome } from "../ports/audit-log.js";
import type { EmbeddingClient, MemoryChunkRepository } from "../ports/indexing.js";
import type { Logger } from "../ports/logger.js";
import type { ToolMetrics } from "../ports/tool-runtime.js";
import type { MemoryArchiveRepository } from "../ports/memory-archive.js";
import type { CanonicalMemoryRepository, GoalRunRepository, IngestJobRepository, MemoryRepository } from "../ports/memory-repositories.js";
import type { MemoryErasureRepository } from "../ports/memory-erasure.js";
import type { MemoryWriteCoordinator } from "../ports/memory-write.js";
import type { VectorIndex } from "../ports/vector-index.js";

export type MaybePromise<T> = T | Promise<T>;

export type AddMemoryToolInput = {
  organizationId?: string;
  projectKey?: string;
  scope?: ScopeType;
  userScopeId?: string;
  kind: string;
  content: string;
};

export type AddMemoryToolResult = {
  ok: true;
  memoryId: string;
  summary: string;
  indexPending?: boolean;
};

export type SearchMemoryToolInput = {
  organizationId?: string;
  projectKey: string;
  query: string;
  userScopeId?: string;
  includeUser?: boolean;
  limit?: number;
};

export type SearchMemoryToolResult = {
  ok: true;
  projectKey: string;
  query: string;
  results: SearchMemoryResult[];
  vectorSearchUnavailable?: boolean;
};

export type BuildContextPackToolInput = {
  organizationId?: string;
  projectKey: string;
  task: string;
  userScopeId?: string;
  includeUser?: boolean;
  limit?: number;
  maxOutputBytes?: number;
};

export type BuildContextPackToolResult = {
  ok: true;
  projectKey: string;
  packMarkdown: string;
  selectedMemoryIds: string[];
  sections: ContextPackSections;
  selectionRationale: ContextPackSelectionRationale[];
  budget?: { maxOutputBytes: number; omittedCount: number };
  vectorSearchUnavailable?: boolean;
};

export type ReindexMemoryToolInput = {
  organizationId?: string;
  projectKey: string;
  userScopeId?: string;
};

export type ReindexMemoryToolResult = {
  ok: true;
  projectKey: string;
  scopes: string[];
  chunkCount: number;
};

export type CompactMemoryToolInput = {
  organizationId?: string;
  projectKey?: string;
  scope?: ScopeType;
  userScopeId?: string;
  dryRun?: boolean;
  limit?: number;
  // v2 additions for the dry-run plan output.
  decayThreshold?: number;
  halfLifeDays?: number;
  // Opt-in semantic dedup (paraphrases via cosine). When set, REPLACES
  // exact-match dedup. Recommended 0.95 for paraphrases.
  // Threshold ∈ (0, 1]. Out: groups appear in CompactMemoryToolResult.
  // duplicateGroups identical to the exact-match path.
  semanticDedupThreshold?: number;
};

export type ListMemoryToolInput = {
  organizationId?: string;
  projectKey?: string;
  scope?: ScopeType;
  userScopeId?: string;
  includeArchived?: boolean;
  tag?: string;
  limit?: number;
};

export type ListMemoryToolResult = {
  ok: true;
  scopeType: ScopeType;
  scopeId: string;
  memories: SearchMemoryResult[];
  suspiciousMemoryIds: number[];
};

export type InspectMemoryGraphToolInput = {
  organizationId?: string;
  projectKey?: string;
  scope?: ScopeType;
  userScopeId?: string;
  kind?: EntityKind;
  query?: string;
  includeArchived?: boolean;
  limit?: number;
  relationshipLimit?: number;
};

export type InspectMemoryGraphToolResult = {
  ok: true;
  scopeType: ScopeType;
  scopeId: string;
  entities: MemoryGraphEntity[];
  relationships: MemoryGraphRelationship[];
};

type InspectMemoryImpactToolInput = {
 organizationId?: string; projectKey?: string; scope: ScopeType; userScopeId?: string;
 changedMemoryIds?: number[]; changedSourceRefs?: string[]; limit?: number;
};
type InspectMemoryImpactToolResult = { ok: true; scopeType: ScopeType; scopeId: string } & ReturnType<typeof inspectMemoryImpact>;

export type UpdateMemoryToolInput = {
  revalidation?: MemoryRevalidation | null;
  expectedRecordDigest?: string;
  organizationId?: string;
  memoryId: number;
  kind?: MemoryType;
  title?: string | null;
  content?: string;
  summary?: string | null;
  importance?: number;
  durability?: Durability;
  tags?: string[];
};

export type UpdateMemoryToolResult = {
  ok: true;
  updated: boolean;
  memory?: SearchMemoryResult;
  /** Give this to unarchive_memory to undo the edit. */
  previousArchiveId?: number;
  indexPending?: boolean;
};

export type DeleteMemoryToolInput = {
  organizationId?: string;
  memoryId: number;
};

export type DeleteMemoryToolResult = {
  ok: true;
  archived: boolean;
  qdrantPointsDeleted: number;
  qdrantPointsPending: number;
  indexCleanupPending?: boolean;
};

export type TagMemoryToolInput = {
  organizationId?: string;
  memoryId: number;
  tags: string[];
};

export type TagMemoryToolResult = {
  ok: true;
  updated: boolean;
  memory?: SearchMemoryResult;
  indexPending?: boolean;
};

export type ListAuditLogToolInput = AuditLogFilter & {
  organizationId?: string;
};

export type AuditLogEntryView = {
  id: number;
  organizationId: string;
  actor: string;
  tool: string;
  projectKey: string | null;
  outcome: AuditOutcome;
  errorMessage: string | null;
  durationMs: number;
  requestId: string | null;
  metadata: AuditMetadata | null;
  createdAt: string;
};

export type ListAuditLogToolResult = {
  ok: true;
  organizationId: string;
  entries: AuditLogEntryView[];
};

// Unarchive recovery flow.
export type UnarchiveMemoryToolInput = {
  organizationId?: string;
  archiveIds: number[];
};

export type UnarchiveOutcomeView =
  | {
      archiveId: number;
      status: "restored";
      restoredRecordId: number;
      sourceRecordId: number;
      chunkCount: number;
      indexPending?: boolean;
      previousArchiveId?: number;
    }
  | { archiveId: number; status: "skipped"; reason: string }
  | { archiveId: number; status: "failed"; error: string };

export type UnarchiveMemoryToolResult = {
  ok: true;
  outcomes: UnarchiveOutcomeView[];
  restoredCount: number;
  skippedCount: number;
  failedCount: number;
};

export type StartGoalRunToolInput = {
  organizationId?: string;
  scope?: ScopeType;
  projectKey?: string;
  userScopeId?: string;
  goal: string;
  terminationCriteria?: string | null;
};

export type StartGoalRunToolResult = {
  ok: true;
  goalRun: GoalRun;
};

export type RecordIterationToolInput = {
  organizationId?: string;
  goalRunId: number;
  attempt: string;
  outcome: GoalRunIterationOutcome;
  summary?: string | null;
  error?: string | null;
  memoryIds?: number[];
};

export type RecordIterationToolResult = {
  ok: true;
  iteration: GoalRunIteration;
};

export type GetGoalRunToolInput = {
  organizationId?: string;
  goalRunId: number;
};

export type GetGoalRunToolResult = {
  ok: true;
  goalRun: GoalRunWithIterations | null;
};

export type ListGoalRunsToolInput = {
  organizationId?: string;
  scope?: ScopeType;
  projectKey?: string;
  userScopeId?: string;
  status?: GoalRunStatus;
};

export type ListGoalRunsToolResult = {
  ok: true;
  goalRuns: GoalRun[];
};

export type CompleteGoalRunToolInput = {
  organizationId?: string;
  goalRunId: number;
  resolution?: string | null;
};

export type CompleteGoalRunToolResult = {
  ok: true;
  goalRun: GoalRun;
};

export type AbandonGoalRunToolInput = {
  organizationId?: string;
  goalRunId: number;
  reason?: string | null;
};

export type AbandonGoalRunToolResult = {
  ok: true;
  goalRun: GoalRun;
};

export type BuildGoalContextToolInput = {
  organizationId?: string;
  goalRunId: number;
  limit?: number;
};

export type BuildGoalContextToolResult = {
  ok: true;
  found: boolean;
  goalRunId: number;
  packMarkdown: string;
};

export type CheckRepeatAttemptToolInput = {
  organizationId?: string;
  goalRunId: number;
  attempt: string;
  threshold?: number;
};

export type RepeatAttemptMatchView = {
  iterationIndex: number;
  attempt: string;
  score: number;
};

export type CheckRepeatAttemptToolResult = {
  ok: true;
  found: boolean;
  repeat: boolean;
  threshold: number;
  matches: RepeatAttemptMatchView[];
};

export type ToolRegistry = {
  add_memory(input: AddMemoryToolInput): Promise<AddMemoryToolResult>;
  search_memory(input: SearchMemoryToolInput): Promise<SearchMemoryToolResult>;
  build_context_pack(
    input: BuildContextPackToolInput,
  ): Promise<BuildContextPackToolResult>;
  reindex_memory(
    input: ReindexMemoryToolInput,
  ): Promise<ReindexMemoryToolResult>;
  compact_memory(input: CompactMemoryToolInput): Promise<CompactMemoryToolResult>;
  list_memory(input: ListMemoryToolInput): Promise<ListMemoryToolResult>;
  inspect_memory_graph(
    input: InspectMemoryGraphToolInput,
  ): Promise<InspectMemoryGraphToolResult>;
  inspect_memory_impact(input: InspectMemoryImpactToolInput): Promise<InspectMemoryImpactToolResult>;
  update_memory(input: UpdateMemoryToolInput): Promise<UpdateMemoryToolResult>;
  delete_memory(input: DeleteMemoryToolInput): Promise<DeleteMemoryToolResult>;
  tag_memory(input: TagMemoryToolInput): Promise<TagMemoryToolResult>;
  list_audit_log(
    input: ListAuditLogToolInput,
  ): Promise<ListAuditLogToolResult>;
  unarchive_memory(
    input: UnarchiveMemoryToolInput,
  ): Promise<UnarchiveMemoryToolResult>;
  start_goal_run(
    input: StartGoalRunToolInput,
  ): Promise<StartGoalRunToolResult>;
  record_iteration(
    input: RecordIterationToolInput,
  ): Promise<RecordIterationToolResult>;
  get_goal_run(input: GetGoalRunToolInput): Promise<GetGoalRunToolResult>;
  list_goal_runs(
    input: ListGoalRunsToolInput,
  ): Promise<ListGoalRunsToolResult>;
  complete_goal_run(
    input: CompleteGoalRunToolInput,
  ): Promise<CompleteGoalRunToolResult>;
  abandon_goal_run(
    input: AbandonGoalRunToolInput,
  ): Promise<AbandonGoalRunToolResult>;
  build_goal_context(
    input: BuildGoalContextToolInput,
  ): Promise<BuildGoalContextToolResult>;
  check_repeat_attempt(
    input: CheckRepeatAttemptToolInput,
  ): Promise<CheckRepeatAttemptToolResult>;
};

export type RetrieveMemoryServiceInput = {
  organizationId?: string;
  projectKey: string;
  userScopeId?: string;
  query: string;
  limit: number;
};

export type RetrieveMemoryService = (
  input: RetrieveMemoryServiceInput,
) => Promise<SearchMemoryResult[]>;

export type CreateToolRegistryOptions = {
  cwd?: string;
  repository?: MemoryRepository;
  projectRepository?: MemoryRepository;
  userRepository?: MemoryRepository;
  resolveRepository?: (projectKey: string) => MemoryRepository;
  resolveCanonicalServices?: () => MaybePromise<CanonicalServices>;
  withCanonicalServices?: WithCanonicalServices;
  defaultUserScopeId?: string;
  retrieveMemory?: RetrieveMemoryService;
  logger?: Logger;
  // When provided, every tool invocation writes an audit row (best-effort —
  // failures are swallowed so audit infra outages never break user operations).
  auditLog?: AuditLogRepository;
  // Names calls without a credential of their own. Defaults to "anonymous".
  defaultActor?: string;
  metrics?: ToolMetrics;
};

export type CanonicalServices = {
  config: {
    qdrant: { collectionName: string };
    embedding: EmbeddingSettings;
  };
  repository: CanonicalMemoryRepository;
  chunkRepository: MemoryChunkRepository;
  ingestJobs: IngestJobRepository;
  auditLog: AuditLogRepository;
  archiveRepository: MemoryArchiveRepository;
  goalRuns: GoalRunRepository;
  embeddings: EmbeddingClient;
  vectorIndex: VectorIndex;
  // Production bootstrap always supplies the coordinator; injected test services may omit it.
  writes?: MemoryWriteCoordinator;
  // The same without the time limits of a request, for a reindex that waits until a busy memory is free.
  maintenanceWrites?: MemoryWriteCoordinator;
  // For the operator command only; no tool erases.
  erasure?: MemoryErasureRepository;
  close?: () => MaybePromise<void>;
};

export type WithCanonicalServices = <T>(
  callback: (services: CanonicalServices) => Promise<T>,
) => Promise<T>;