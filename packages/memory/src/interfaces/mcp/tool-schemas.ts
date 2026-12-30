import { validateMemoryRevalidation } from "../../domain/policies/memory-revalidation.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import {
  POSTGRES_INTEGER_MAX,
  POSTGRES_INTEGER_MIN,
  SUPPORTED_DURABILITY_VALUES,
  SUPPORTED_GOAL_RUN_OUTCOMES,
  SUPPORTED_GOAL_RUN_STATUSES,
  SUPPORTED_MEMORY_KINDS,
  SUPPORTED_SCOPE_TYPES,
} from "../../application/tools/tool-utils.js";
import { ENTITY_KIND_VALUES } from "../../domain/policies/entity-extraction.js";

// Clients use these hints to decide when to ask the user. All tools reach only this server's own data.
const READS = { readOnlyHint: true, openWorldHint: false } as const;
const ADDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const ADDS_ONCE = { ...ADDS, idempotentHint: true } as const;
const REPLACES = { ...ADDS_ONCE, destructiveHint: true } as const;

export type ToolDescriptor = {
  readonly name: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  readonly inputSchema: Record<string, z.ZodTypeAny>;
  readonly outputSchema: Record<string, z.ZodTypeAny>;
};

export type ToolName = (typeof TOOL_DESCRIPTORS)[number]["name"];
export type ServiceToolName = (typeof SERVICE_TOOL_DESCRIPTORS)[number]["name"];

export type ToolRoute = {
  readonly name: ServiceToolName;
  readonly method: "POST";
  readonly path: string;
};

export type ToolInputValidation =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; message: string };

const digestInputSchema = z.string().regex(/^[a-f0-9]{64}$/);
const revalidationTextSchema = z.string().min(1).max(1024).refine((value) => value.trim().length > 0);
const revalidationInputSchema = z.object({
  schemaVersion: z.literal(1),
  recheck: z.object({ method: z.string().min(1).max(4096), trigger: revalidationTextSchema, boundContentDigest: digestInputSchema }).strict(),
  sourceObservations: z.array(z.object({ref: revalidationTextSchema, digest: digestInputSchema}).strict()).max(64).default([]),
  dependencies: z.array(z.object({memoryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),contentDigest:digestInputSchema}).strict()).max(64).default([]),
  derivatives: z.array(z.object({kind:z.enum(["summary","wiki","context"]),owner:revalidationTextSchema,ref:revalidationTextSchema,digest:digestInputSchema}).strict()).max(64).default([]),
}).strict().superRefine((value, ctx) => {
  try { validateMemoryRevalidation(value); }
  catch (_error: unknown) { ctx.addIssue({code:"custom",message:"invalid or secret-bearing revalidation metadata"}); }
});

const memoryRecordOutputSchema = z
  .object({
    id: z.number(),
    organizationId: z.string().optional(),
    sourceId: z.number().optional(),
    scopeType: z.string(),
    scopeId: z.string(),
    memoryType: z.string(),
    title: z.string().nullable().optional(),
    content: z.string(),
    summary: z.string().nullable().optional(),
    durability: z.string().optional(),
    importance: z.number().optional(),
    tags: z.array(z.string()).optional(),
    contentDigest: digestInputSchema.optional(),
    recordDigest: digestInputSchema.optional(),
    revalidation: revalidationInputSchema.nullable().optional(),
    revalidationBinding: z.object({bindingMatchesRecord:z.boolean().nullable(),sourceCurrentness:z.literal("unknown"),basis:z.literal("reported")}).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    source: z.object({}).passthrough().optional(),
  })
  .passthrough();

const contextPackSectionsOutputSchema = z.object({
  project_summary: z.array(memoryRecordOutputSchema),
  recent_decisions: z.array(memoryRecordOutputSchema),
  constraints: z.array(memoryRecordOutputSchema),
  open_questions: z.array(memoryRecordOutputSchema),
  relevant_notes: z.array(memoryRecordOutputSchema),
});

const contextPackSelectionRationaleOutputSchema = z.object({
  memoryId: z.string(),
  recordId: z.number(),
  section: z.enum([
    "project_summary",
    "recent_decisions",
    "constraints",
    "open_questions",
    "relevant_notes",
  ]),
  reason: z.enum([
    "project-summary",
    "decision-memory-or-source",
    "constraint-prefix",
    "open-question-prefix",
    "fallback-relevant-note",
  ]),
  inputRank: z.number(),
  scopeType: z.enum(["project", "user"]),
  scopeId: z.string(),
  sourceType: z.enum(["decision", "document", "conversation"]),
  sourceTitle: z.string().nullable(),
});

const duplicateGroupOutputSchema = z
  .object({
    keepId: z.string(),
    archiveIds: z.array(z.string()),
  })
  .passthrough();

const decayCandidateOutputSchema = z
  .object({
    id: z.string(),
    score: z.number(),
  })
  .passthrough();

const compactionApplyStatsOutputSchema = z.object({
  archived: z.number(),
  skipped: z.number(),
  qdrantPointsDeleted: z.number(),
  qdrantPointsPending: z.number(),
  durationMs: z.number(),
});

const entityKindInputSchema = z.enum(ENTITY_KIND_VALUES);

const memoryGraphEntityRefOutputSchema = z.object({
  id: z.number(),
  kind: entityKindInputSchema,
  normalized: z.string(),
  displayText: z.string(),
});

const memoryGraphEntityOutputSchema = memoryGraphEntityRefOutputSchema.extend({
  organizationId: z.string().optional(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  mentionCount: z.number(),
  memoryIds: z.array(z.number()),
});

const memoryGraphRelationshipOutputSchema = z.object({
  id: z.number(),
  organizationId: z.string().optional(),
  fromEntityId: z.number(),
  toEntityId: z.number(),
  fromEntity: memoryGraphEntityRefOutputSchema,
  toEntity: memoryGraphEntityRefOutputSchema,
  relationType: z.string(),
  evidenceMemoryRecordId: z.number(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  confidence: z.number(),
  createdAt: z.string(),
});

const archiveOutcomeOutputSchema = z.union([
  z.object({
    archiveId: z.number(),
    status: z.literal("restored"),
    restoredRecordId: z.number(),
    sourceRecordId: z.number(),
    chunkCount: z.number(),
    indexPending: z.boolean().optional(),
    previousArchiveId: z.number().optional(),
  }),
  z.object({
    archiveId: z.number(),
    status: z.literal("skipped"),
    reason: z.string(),
  }),
  z.object({
    archiveId: z.number(),
    status: z.literal("failed"),
    error: z.string(),
  }),
]);

const workspaceRootOutputSchema = z
  .object({
    uri: z.string(),
    name: z.string().optional(),
  })
  .passthrough();

const elicitedMemoryOutputSchema = z
  .object({
    projectKey: z.string().optional(),
    kind: z.string().optional(),
    content: z.string().optional(),
  })
  .passthrough();

const sampledMemoryClassificationOutputSchema = z
  .object({
    kind: z.enum(SUPPORTED_MEMORY_KINDS),
    summary: z.string(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .passthrough();

const durabilityInputSchema = z.enum(SUPPORTED_DURABILITY_VALUES);
export const nonBlankTextInputSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, {
    message: "must contain non-whitespace text",
  });
const organizationIdInputSchema = nonBlankTextInputSchema;
const tagInputSchema = nonBlankTextInputSchema;
// add_memory and compact_memory return IDs as text, so an ID is accepted as text too.
const idInputSchema = z.preprocess(
  (value) => typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value,
  z.number().int().positive().refine((value) => Number.isSafeInteger(value), {
    message: "must be a safe integer",
  }),
);
const postgresIntegerInputSchema = z
  .number()
  .int()
  .min(POSTGRES_INTEGER_MIN)
  .max(POSTGRES_INTEGER_MAX);

export const SERVICE_TOOL_DESCRIPTORS = [
  {
    name: "add_memory",
    annotations: ADDS_ONCE,
    description: "Persist a memory record for a project or user scope.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      kind: z.enum(SUPPORTED_MEMORY_KINDS),
      content: nonBlankTextInputSchema,
    },
    outputSchema: {
      ok: z.literal(true),
      memoryId: z.string(),
      summary: z.string(),
      indexPending: z.boolean().optional(),
    },
  },
  {
    name: "search_memory",
    annotations: READS,
    description: "Search persisted memory records across one or more scopes.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema,
      query: nonBlankTextInputSchema,
      userScopeId: nonBlankTextInputSchema.optional(),
      includeUser: z.boolean().optional(),
      limit: z.number().int().positive().max(100).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      projectKey: z.string(),
      query: z.string(),
      results: z.array(memoryRecordOutputSchema),
      vectorSearchUnavailable: z.boolean().optional(),
    },
  },
  {
    name: "build_context_pack",
    annotations: ADDS,
    description: "Search memory and assemble a markdown context pack.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema,
      task: nonBlankTextInputSchema,
      userScopeId: nonBlankTextInputSchema.optional(),
      includeUser: z.boolean().optional(),
      limit: z.number().int().positive().max(100).optional(),
      maxOutputBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      projectKey: z.string(),
      packMarkdown: z.string(),
      selectedMemoryIds: z.array(z.string()),
      sections: contextPackSectionsOutputSchema,
      selectionRationale: z.array(contextPackSelectionRationaleOutputSchema),
      budget: z.object({
        maxOutputBytes: z.number().int().positive(),
        omittedCount: z.number().int().nonnegative(),
      }).optional(),
      vectorSearchUnavailable: z.boolean().optional(),
    },
  },
  {
    name: "reindex_memory",
    annotations: ADDS_ONCE,
    description: "Reindex all memory chunks for a project and optional user scope into the active vector backend.",
    inputSchema: {
      organizationId: organizationIdInputSchema,
      projectKey: nonBlankTextInputSchema,
      userScopeId: nonBlankTextInputSchema.optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      projectKey: z.string(),
      scopes: z.array(z.string()),
      chunkCount: z.number(),
    },
  },
  {
    name: "compact_memory",
    annotations: REPLACES,
    description: "Preview or apply conservative memory compaction heuristics.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      dryRun: z.boolean().optional(),
      limit: z.number().int().positive().max(5000).optional(),
      decayThreshold: z.number().nonnegative().optional(),
      halfLifeDays: z.number().positive().optional(),
      semanticDedupThreshold: z.number().positive().max(1).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      projectKey: z.string(),
      dryRun: z.boolean(),
      archivedIds: z.array(z.string()),
      mergedIds: z.array(z.string()),
      duplicateGroups: z.array(duplicateGroupOutputSchema),
      decayCandidates: z.array(decayCandidateOutputSchema),
      promotionCandidates: z.array(z.string()),
      summary: z.string(),
      compactionRunId: z.string().optional(),
      applyStats: compactionApplyStatsOutputSchema.optional(),
    },
  },
  {
    name: "list_memory",
    annotations: READS,
    description:
      "List memory records for governance review with optional tag and archived filters. suspiciousMemoryIds names those whose text reads like an instruction to a model.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      includeArchived: z.boolean().optional(),
      tag: nonBlankTextInputSchema.optional(),
      limit: z.number().int().positive().max(5000).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      scopeType: z.enum(SUPPORTED_SCOPE_TYPES),
      scopeId: z.string(),
      memories: z.array(memoryRecordOutputSchema),
      suspiciousMemoryIds: z.array(z.number()),
    },
  },
  {
    name: "inspect_memory_graph",
    annotations: READS,
    description:
      "Inspect persisted entity mentions and relationships for one scoped memory graph.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      kind: entityKindInputSchema.optional(),
      query: nonBlankTextInputSchema.optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().positive().max(5000).optional(),
      relationshipLimit: z.number().int().positive().max(5000).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      scopeType: z.enum(SUPPORTED_SCOPE_TYPES),
      scopeId: z.string(),
      entities: z.array(memoryGraphEntityOutputSchema),
      relationships: z.array(memoryGraphRelationshipOutputSchema),
    },
  },
  {
    name: "inspect_memory_impact",
    annotations: READS,
    description: "Inspect explicitly registered correction dependencies in one scope. Read only; coverage and source currentness remain unknown beyond registered links.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(), projectKey: nonBlankTextInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES), userScopeId: nonBlankTextInputSchema.optional(),
      changedMemoryIds: z.array(idInputSchema).max(64).optional(),
      changedSourceRefs: z.array(nonBlankTextInputSchema.max(1024)).max(64).optional(),
      limit: z.number().int().positive().max(1000).optional(),
    },
    outputSchema: {
      ok: z.literal(true), scopeType: z.enum(SUPPORTED_SCOPE_TYPES), scopeId: z.string(),
      affectedMemoryIds: z.array(z.number()), registeredDerivatives: z.array(z.object({memoryId:z.number(),kind:z.enum(["summary","wiki","context"]),owner:z.string(),ref:z.string(),digest:z.string()})),
      coverage:z.literal("known_only"), dependenciesComplete:z.literal(false), sourceCurrentness:z.literal("unknown"), basis:z.literal("reported"),
      registered_scan_complete:z.boolean(),truncated:z.boolean(),unresolved_dependencies:z.number(),broader_review_required:z.literal(true),
    },
  },
  {
    name: "update_memory",
    annotations: REPLACES,
    description:
      "Update one memory record through governance controls and refresh its vector index state. previousArchiveId in the answer undoes the edit with unarchive_memory.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      memoryId: idInputSchema,
      kind: z.enum(SUPPORTED_MEMORY_KINDS).optional(),
      title: z.string().nullable().optional(),
      content: nonBlankTextInputSchema.optional(),
      summary: z.string().nullable().optional(),
      importance: postgresIntegerInputSchema.optional(),
      durability: durabilityInputSchema.optional(),
      tags: z.array(tagInputSchema).optional(),
      revalidation: revalidationInputSchema.nullable().optional(),
      expectedRecordDigest: digestInputSchema.optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      updated: z.boolean(),
      memory: memoryRecordOutputSchema.optional(),
      previousArchiveId: z.number().optional(),
      indexPending: z.boolean().optional(),
    },
  },
  {
    name: "delete_memory",
    annotations: REPLACES,
    description:
      "Archive one memory record for governance deletion and remove its vector points.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      memoryId: idInputSchema,
    },
    outputSchema: {
      ok: z.literal(true),
      archived: z.boolean(),
      qdrantPointsDeleted: z.number().int().nonnegative(),
      qdrantPointsPending: z.number().int().nonnegative(),
      indexCleanupPending: z.boolean().optional(),
    },
  },
  {
    name: "tag_memory",
    annotations: REPLACES,
    description:
      "Replace normalized governance tags on one memory record and refresh its vector index state.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      memoryId: idInputSchema,
      tags: z.array(tagInputSchema),
    },
    outputSchema: {
      ok: z.literal(true),
      updated: z.boolean(),
      memory: memoryRecordOutputSchema.optional(),
      indexPending: z.boolean().optional(),
    },
  },
  {
    name: "unarchive_memory",
    annotations: REPLACES,
    description:
      "Restore one or more archived memory records back to active canonical storage, or put back the text that an edit replaced.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      archiveIds: z.array(idInputSchema),
    },
    outputSchema: {
      ok: z.literal(true),
      outcomes: z.array(archiveOutcomeOutputSchema),
      restoredCount: z.number(),
      skippedCount: z.number(),
      failedCount: z.number(),
    },
  },
  {
    name: "list_audit_log",
    annotations: READS,
    description: "Return recent audit log entries scoped to a single organization. Filter by tool, actor, memory, outcome or time (from since, before until); pass the last ID as beforeId for older entries.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      limit: z.number().int().positive().max(1000).optional(),
      tool: nonBlankTextInputSchema.optional(),
      actor: nonBlankTextInputSchema.optional(),
      memoryId: idInputSchema.optional(),
      beforeId: idInputSchema.optional(),
      outcome: z.enum(["ok", "error"]).optional(),
      since: z.iso.datetime({ offset: true }).optional(),
      until: z.iso.datetime({ offset: true }).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      organizationId: z.string(),
      entries: z.array(z.object({}).passthrough()),
    },
  },
  {
    name: "start_goal_run",
    annotations: ADDS,
    description:
      "Start a goal run: a persistent objective plus termination criteria the agent iterates toward.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      goal: nonBlankTextInputSchema,
      terminationCriteria: z.string().nullable().optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      goalRun: z.object({}).passthrough(),
    },
  },
  {
    name: "record_iteration",
    annotations: ADDS,
    description:
      "Record one iteration of a goal run (attempt + outcome) and optionally link memories to the run.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      goalRunId: idInputSchema,
      attempt: nonBlankTextInputSchema,
      outcome: z.enum(SUPPORTED_GOAL_RUN_OUTCOMES),
      summary: z.string().nullable().optional(),
      error: z.string().nullable().optional(),
      memoryIds: z.array(idInputSchema).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      iteration: z.object({}).passthrough(),
    },
  },
  {
    name: "get_goal_run",
    annotations: READS,
    description:
      "Fetch a goal run with its ordered iterations, for continuity and termination evidence.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      goalRunId: idInputSchema,
    },
    outputSchema: {
      ok: z.literal(true),
      goalRun: z.object({}).passthrough().nullable(),
    },
  },
  {
    name: "list_goal_runs",
    annotations: READS,
    description: "List goal runs for a scope, optionally filtered by status.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      status: z.enum(SUPPORTED_GOAL_RUN_STATUSES).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      goalRuns: z.array(z.object({}).passthrough()),
    },
  },
  {
    name: "complete_goal_run",
    annotations: ADDS,
    description:
      "Mark a goal run completed; its memories become eligible for compaction again.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      goalRunId: idInputSchema,
      resolution: z.string().nullable().optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      goalRun: z.object({}).passthrough(),
    },
  },
  {
    name: "abandon_goal_run",
    annotations: ADDS,
    description:
      "Mark a goal run abandoned; its memories become eligible for compaction again.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      goalRunId: idInputSchema,
      reason: z.string().nullable().optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      goalRun: z.object({}).passthrough(),
    },
  },
  {
    name: "build_goal_context",
    annotations: READS,
    description:
      "Build a compact, goal-oriented context pack for one goal run: goal, termination criteria, recent iterations, last error, and scope constraints/notes.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      goalRunId: idInputSchema,
      limit: z.number().int().positive().max(200).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      found: z.boolean(),
      goalRunId: z.number(),
      packMarkdown: z.string(),
    },
  },
  {
    name: "check_repeat_attempt",
    annotations: READS,
    description:
      "Warn if a candidate attempt is semantically close to a prior failed attempt in the goal run (already-tried-and-failed detection).",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      goalRunId: idInputSchema,
      attempt: nonBlankTextInputSchema,
      threshold: z.number().gt(0).max(1).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      found: z.boolean(),
      repeat: z.boolean(),
      threshold: z.number(),
      matches: z.array(
        z.object({
          iterationIndex: z.number(),
          attempt: z.string(),
          score: z.number(),
        }),
      ),
    },
  },
] as const satisfies readonly ToolDescriptor[];

export const MCP_CONTEXT_TOOL_DESCRIPTORS = [
  {
    name: "list_workspace_roots",
    annotations: READS,
    description:
      "List workspace roots advertised by the connected MCP client, when supported.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      supported: z.boolean(),
      roots: z.array(workspaceRootOutputSchema),
      message: z.string().optional(),
    },
  },
  {
    name: "add_memory_interactive",
    annotations: ADDS,
    description:
      "Use MCP elicitation to ask the user for memory details, then store the accepted memory.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      projectKey: nonBlankTextInputSchema.optional(),
      scope: z.enum(SUPPORTED_SCOPE_TYPES).optional(),
      userScopeId: nonBlankTextInputSchema.optional(),
      kind: z.enum(SUPPORTED_MEMORY_KINDS).optional(),
      message: nonBlankTextInputSchema.optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      action: z.enum(["accept", "decline", "cancel", "unsupported"]),
      stored: z.boolean(),
      memoryId: z.string().optional(),
      summary: z.string().optional(),
      indexPending: z.boolean().optional(),
      collected: elicitedMemoryOutputSchema.optional(),
      message: z.string().optional(),
    },
  },
  {
    name: "classify_memory_candidate",
    annotations: READS,
    description:
      "Use MCP sampling to suggest a memory kind and concise summary for candidate memory text.",
    inputSchema: {
      organizationId: organizationIdInputSchema.optional(),
      content: nonBlankTextInputSchema,
      instruction: nonBlankTextInputSchema.optional(),
      maxTokens: z.number().int().positive().max(1000).optional(),
    },
    outputSchema: {
      ok: z.literal(true),
      supported: z.boolean(),
      classification: sampledMemoryClassificationOutputSchema.optional(),
      model: z.string().optional(),
      rawText: z.string().optional(),
      message: z.string().optional(),
    },
  },
] as const satisfies readonly ToolDescriptor[];

export const TOOL_DESCRIPTORS = [
  ...SERVICE_TOOL_DESCRIPTORS,
  ...MCP_CONTEXT_TOOL_DESCRIPTORS,
] as const satisfies readonly ToolDescriptor[];

export const TOOL_ROUTES = [
  { name: "add_memory", method: "POST", path: "/v1/memory" },
  { name: "search_memory", method: "POST", path: "/v1/memory/search" },
  { name: "build_context_pack", method: "POST", path: "/v1/memory/context-pack" },
  { name: "reindex_memory", method: "POST", path: "/v1/memory/reindex" },
  { name: "compact_memory", method: "POST", path: "/v1/memory/compact" },
  { name: "list_memory", method: "POST", path: "/v1/memory/list" },
  { name: "inspect_memory_graph", method: "POST", path: "/v1/memory/graph" },
  { name: "inspect_memory_impact", method: "POST", path: "/v1/memory/impact" },
  { name: "update_memory", method: "POST", path: "/v1/memory/update" },
  { name: "delete_memory", method: "POST", path: "/v1/memory/delete" },
  { name: "tag_memory", method: "POST", path: "/v1/memory/tag" },
  { name: "list_audit_log", method: "POST", path: "/v1/audit/list" },
  { name: "unarchive_memory", method: "POST", path: "/v1/memory/unarchive" },
  { name: "start_goal_run", method: "POST", path: "/v1/goal-run/start" },
  { name: "record_iteration", method: "POST", path: "/v1/goal-run/iteration" },
  { name: "get_goal_run", method: "POST", path: "/v1/goal-run/get" },
  { name: "list_goal_runs", method: "POST", path: "/v1/goal-run/list" },
  { name: "complete_goal_run", method: "POST", path: "/v1/goal-run/complete" },
  { name: "abandon_goal_run", method: "POST", path: "/v1/goal-run/abandon" },
  { name: "build_goal_context", method: "POST", path: "/v1/goal-run/context" },
  {
    name: "check_repeat_attempt",
    method: "POST",
    path: "/v1/goal-run/check-repeat",
  },
] as const satisfies readonly ToolRoute[];

export function descriptorForTool(name: ToolName): ToolDescriptor {
  const descriptor = TOOL_DESCRIPTORS.find((entry) => entry.name === name);
  if (!descriptor) {
    throw new Error(`No tool descriptor registered for ${name}`);
  }
  return descriptor;
}

function addProjectKeyRequiredIssue(ctx: z.RefinementCtx, toolName: ToolName): void {
  ctx.addIssue({
    code: "custom",
    path: ["projectKey"],
    message: `projectKey is required for default/project-scope ${toolName}`,
  });
}

function scopeRequiresProjectKey(input: {
  readonly scope?: unknown;
  readonly projectKey?: unknown;
}): boolean {
  return input.scope !== "user" && typeof input.projectKey !== "string";
}

function validationSchemaForTool(toolName: ToolName): z.ZodType<Record<string, unknown>> {
  const schema = z.object(descriptorForTool(toolName).inputSchema);

  if (
    toolName === "add_memory" ||
    toolName === "compact_memory" ||
    toolName === "list_memory" ||
    toolName === "inspect_memory_graph" ||
    toolName === "inspect_memory_impact" ||
    toolName === "start_goal_run" ||
    toolName === "list_goal_runs"
  ) {
    return schema.superRefine((input, ctx) => {
      if (scopeRequiresProjectKey(input)) {
        addProjectKeyRequiredIssue(ctx, toolName);
      }
      if (toolName === "inspect_memory_impact" && !(Array.isArray(input.changedMemoryIds) && input.changedMemoryIds.length) && !(Array.isArray(input.changedSourceRefs) && input.changedSourceRefs.length)) ctx.addIssue({code:"custom",message:"provide changedMemoryIds or changedSourceRefs"});
    }) as z.ZodType<Record<string, unknown>>;
  }

  if (toolName === "update_memory") return schema.superRefine((input, ctx) => {
    if (input.revalidation !== undefined && input.expectedRecordDigest === undefined) ctx.addIssue({code:"custom",path:["expectedRecordDigest"],message:"expectedRecordDigest is required when writing revalidation"});
  }) as z.ZodType<Record<string, unknown>>;
  return schema as z.ZodType<Record<string, unknown>>;
}

export function validateToolInput(
  toolName: ToolName,
  input: Record<string, unknown>,
): ToolInputValidation {
  const schema = validationSchemaForTool(toolName);
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return { ok: true, data: parsed.data as Record<string, unknown> };
  }

  const issue = parsed.error.issues[0];
  const path = issue?.path.length ? issue.path.join(".") : "body";
  const reason = issue?.message ?? "invalid value";
  return {
    ok: false,
    message: `invalid request body for ${toolName}: ${path}: ${reason}`,
  };
}
