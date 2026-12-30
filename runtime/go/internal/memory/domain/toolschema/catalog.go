package toolschema

import (
	"math"
	"regexp"
	"slices"
	"strings"

	"ariadne/runtime/internal/memory/domain"
	"ariadne/runtime/internal/memory/domain/jsvalue"
)

// Tool is one Node TOOL_DESCRIPTORS entry. ClientContext tools need client capabilities (roots, elicitation or
// sampling) that a stateless HTTP request never negotiates.
type Tool struct {
	Name, Description string
	Input, Output     Object
	Hints             Hints
	ClientContext     bool
}

// Hints are the MCP tool annotations. A read-only tool sends no destructive or idempotent hint.
type Hints struct{ ReadOnly, Destructive, Idempotent bool }

var (
	reads    = Hints{ReadOnly: true}
	adds     = Hints{}
	addsOnce = Hints{Idempotent: true}
	replaces = Hints{Destructive: true, Idempotent: true}
)

// Tools returns the catalog in Node's tools/list order.
func Tools() []Tool { return slices.Clone(catalog) }

func Lookup(name string) (Tool, bool) {
	index := slices.IndexFunc(catalog, func(tool Tool) bool { return tool.Name == name })
	if index < 0 {
		return Tool{}, false
	}
	return catalog[index], true
}

func hasText(value jsvalue.Value) bool {
	return strings.TrimFunc(value.(string), domain.IsJSSpace) != ""
}

func isSafeInteger(value jsvalue.Value) bool {
	number := value.(float64)
	return number == math.Trunc(number) && math.Abs(number) <= maxSafeInteger
}

func optional(schema Schema) Schema { return Optional{Inner: schema} }
func nullable(schema Schema) Schema { return Nullable{Inner: schema} }
func list(element Schema) Array     { return Array{Element: element} }
func object(fields ...Field) Object { return Object{Fields: fields} }
func open(fields ...Field) Object   { return Object{Fields: fields, Keys: Passthrough} }
func literal(value jsvalue.Value) Schema {
	return Literal{Value: value}
}

// positiveInteger is z.number().int().positive().max(limit).
func positiveInteger(limit float64) Number {
	return Number{Checks: []Check{Integer{}, Minimum{Value: 0, Exclusive: true}, Maximum{Value: limit}}}
}

var (
	text         = String{}
	number       = Number{}
	boolean      = Boolean{}
	okTrue       = Field{"ok", literal(true)}
	digest       = String{Checks: []Check{Pattern{Regexp: regexp.MustCompile(`^[a-f0-9]{64}$`)}}}
	nonBlankText = String{Checks: []Check{MinLength(1), Refine{Message: "must contain non-whitespace text", Holds: hasText}}}
	// dateTime is z.iso.datetime({ offset: true }).
	dateTime = String{Checks: []Check{Pattern{Format: "date-time", Message: "Invalid ISO datetime", Regexp: regexp.MustCompile(
		`^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))$`)}}}
	organizationID = Field{"organizationId", optional(nonBlankText)}
	projectKey     = Field{"projectKey", optional(nonBlankText)}
	userScopeID    = Field{"userScopeId", optional(nonBlankText)}
	scope          = Enum{Values: []string{"project", "user"}}
	memoryKind     = Enum{Values: []string{"decision", "summary", "fact"}}
	derivativeKind = Enum{Values: []string{"summary", "wiki", "context"}}
	entityKind     = Enum{Values: []string{"code_symbol", "path", "url", "date", "proper_noun"}}
	positiveSafe   = Number{Checks: []Check{Integer{}, Minimum{Value: 0, Exclusive: true}, Refine{Message: "must be a safe integer", Holds: isSafeInteger}}, FromText: true}
	goalRunID      = Field{"goalRunId", positiveSafe}
	passthrough    = open()
	nonNegativeInt = Number{Checks: []Check{Integer{}, Minimum{Value: 0}}}
)

var revalidationText = String{Checks: []Check{MinLength(1), MaxLength(1024), Refine{Holds: hasText}}}

var revalidation = Object{
	Keys: Strict,
	Fields: []Field{
		{"schemaVersion", literal(1.0)},
		{"recheck", Object{Keys: Strict, Fields: []Field{
			{"method", String{Checks: []Check{MinLength(1), MaxLength(4096)}}},
			{"trigger", revalidationText},
			{"boundContentDigest", digest},
		}}},
		{"sourceObservations", revalidationList(Field{"ref", revalidationText}, Field{"digest", digest})},
		{"dependencies", revalidationList(Field{"memoryId", positiveInteger(maxSafeInteger)}, Field{"contentDigest", digest})},
		{"derivatives", revalidationList(Field{"kind", derivativeKind}, Field{"owner", revalidationText}, Field{"ref", revalidationText}, Field{"digest", digest})},
	},
	Checks: []Check{Refine{Message: "invalid or secret-bearing revalidation metadata", Holds: func(value jsvalue.Value) bool {
		return domain.ValidateRevalidation(value) == nil
	}}},
}

func revalidationList(fields ...Field) Schema {
	return Default{Inner: Array{Element: Object{Keys: Strict, Fields: fields}, Checks: []Check{MaxLength(64)}}, Value: []jsvalue.Value{}}
}

var memoryRecord = open(
	Field{"id", number},
	Field{"organizationId", optional(text)},
	Field{"sourceId", optional(number)},
	Field{"scopeType", text},
	Field{"scopeId", text},
	Field{"memoryType", text},
	Field{"title", optional(nullable(text))},
	Field{"content", text},
	Field{"summary", optional(nullable(text))},
	Field{"durability", optional(text)},
	Field{"importance", optional(number)},
	Field{"tags", optional(list(text))},
	Field{"contentDigest", optional(digest)},
	Field{"recordDigest", optional(digest)},
	Field{"revalidation", optional(nullable(revalidation))},
	Field{"revalidationBinding", optional(object(
		Field{"bindingMatchesRecord", nullable(boolean)},
		Field{"sourceCurrentness", literal("unknown")},
		Field{"basis", literal("reported")},
	))},
	Field{"createdAt", text},
	Field{"updatedAt", text},
	Field{"source", optional(passthrough)},
)

var memoryRecords = list(memoryRecord)

var graphEntityRef = []Field{{"id", number}, {"kind", entityKind}, {"normalized", text}, {"displayText", text}}

var catalog = []Tool{
	{
		Name:        "add_memory",
		Hints:       addsOnce,
		Description: "Persist a memory record for a project or user scope.",
		Input:       object(organizationID, projectKey, Field{"scope", optional(scope)}, userScopeID, Field{"kind", memoryKind}, Field{"content", nonBlankText}),
		Output:      object(okTrue, Field{"memoryId", text}, Field{"summary", text}, Field{"indexPending", optional(boolean)}),
	},
	{
		Name:        "search_memory",
		Hints:       reads,
		Description: "Search persisted memory records across one or more scopes.",
		Input: object(organizationID, Field{"projectKey", nonBlankText}, Field{"query", nonBlankText}, userScopeID,
			Field{"includeUser", optional(boolean)}, Field{"limit", optional(positiveInteger(100))}),
		Output: object(okTrue, Field{"projectKey", text}, Field{"query", text}, Field{"results", memoryRecords},
			Field{"vectorSearchUnavailable", optional(boolean)}),
	},
	{
		Name:        "build_context_pack",
		Hints:       adds,
		Description: "Search memory and assemble a markdown context pack.",
		Input: object(organizationID, Field{"projectKey", nonBlankText}, Field{"task", nonBlankText}, userScopeID,
			Field{"includeUser", optional(boolean)}, Field{"limit", optional(positiveInteger(100))},
			Field{"maxOutputBytes", optional(positiveInteger(maxSafeInteger))}),
		Output: object(okTrue, Field{"projectKey", text}, Field{"packMarkdown", text}, Field{"selectedMemoryIds", list(text)},
			Field{"sections", object(
				Field{"project_summary", memoryRecords},
				Field{"recent_decisions", memoryRecords},
				Field{"constraints", memoryRecords},
				Field{"open_questions", memoryRecords},
				Field{"relevant_notes", memoryRecords},
			)},
			Field{"selectionRationale", list(object(
				Field{"memoryId", text},
				Field{"recordId", number},
				Field{"section", Enum{Values: []string{"project_summary", "recent_decisions", "constraints", "open_questions", "relevant_notes"}}},
				Field{"reason", Enum{Values: []string{"project-summary", "decision-memory-or-source", "constraint-prefix", "open-question-prefix", "fallback-relevant-note"}}},
				Field{"inputRank", number},
				Field{"scopeType", scope},
				Field{"scopeId", text},
				Field{"sourceType", Enum{Values: []string{"decision", "document", "conversation"}}},
				Field{"sourceTitle", nullable(text)},
			))},
			Field{"budget", optional(object(
				Field{"maxOutputBytes", Number{Checks: []Check{Integer{}, Minimum{Value: 0, Exclusive: true}}}},
				Field{"omittedCount", nonNegativeInt},
			))},
			Field{"vectorSearchUnavailable", optional(boolean)},
		),
	},
	{
		Name:        "reindex_memory",
		Hints:       addsOnce,
		Description: "Reindex all memory chunks for a project and optional user scope into the active vector backend.",
		Input:       object(Field{"organizationId", nonBlankText}, Field{"projectKey", nonBlankText}, userScopeID),
		Output:      object(okTrue, Field{"projectKey", text}, Field{"scopes", list(text)}, Field{"chunkCount", number}),
	},
	{
		Name:        "compact_memory",
		Hints:       replaces,
		Description: "Preview or apply conservative memory compaction heuristics.",
		Input: object(organizationID, projectKey, Field{"scope", optional(scope)}, userScopeID,
			Field{"dryRun", optional(boolean)},
			Field{"limit", optional(positiveInteger(5000))},
			Field{"decayThreshold", optional(Number{Checks: []Check{Minimum{Value: 0}}})},
			Field{"halfLifeDays", optional(Number{Checks: []Check{Minimum{Value: 0, Exclusive: true}}})},
			Field{"semanticDedupThreshold", optional(Number{Checks: []Check{Minimum{Value: 0, Exclusive: true}, Maximum{Value: 1}}})}),
		Output: object(okTrue, Field{"projectKey", text}, Field{"dryRun", boolean}, Field{"archivedIds", list(text)},
			Field{"mergedIds", list(text)},
			Field{"duplicateGroups", list(open(Field{"keepId", text}, Field{"archiveIds", list(text)}))},
			Field{"decayCandidates", list(open(Field{"id", text}, Field{"score", number}))},
			Field{"promotionCandidates", list(text)},
			Field{"summary", text},
			Field{"compactionRunId", optional(text)},
			Field{"applyStats", optional(object(
				Field{"archived", number}, Field{"skipped", number}, Field{"qdrantPointsDeleted", number},
				Field{"qdrantPointsPending", number}, Field{"durationMs", number},
			))}),
	},
	{
		Name:        "list_memory",
		Hints:       reads,
		Description: "List memory records for governance review with optional tag and archived filters. suspiciousMemoryIds names those whose text reads like an instruction to a model.",
		Input: object(organizationID, projectKey, Field{"scope", optional(scope)}, userScopeID,
			Field{"includeArchived", optional(boolean)}, Field{"tag", optional(nonBlankText)},
			Field{"limit", optional(positiveInteger(5000))}),
		Output: object(okTrue, Field{"scopeType", scope}, Field{"scopeId", text}, Field{"memories", memoryRecords},
			Field{"suspiciousMemoryIds", list(number)}),
	},
	{
		Name:        "inspect_memory_graph",
		Hints:       reads,
		Description: "Inspect persisted entity mentions and relationships for one scoped memory graph.",
		Input: object(organizationID, projectKey, Field{"scope", optional(scope)}, userScopeID,
			Field{"kind", optional(entityKind)}, Field{"query", optional(nonBlankText)},
			Field{"includeArchived", optional(boolean)}, Field{"limit", optional(positiveInteger(5000))},
			Field{"relationshipLimit", optional(positiveInteger(5000))}),
		Output: object(okTrue, Field{"scopeType", scope}, Field{"scopeId", text},
			Field{"entities", list(object(append(slices.Clone(graphEntityRef),
				Field{"organizationId", optional(text)}, Field{"firstSeenAt", text}, Field{"lastSeenAt", text},
				Field{"mentionCount", number}, Field{"memoryIds", list(number)})...))},
			Field{"relationships", list(object(
				Field{"id", number}, Field{"organizationId", optional(text)}, Field{"fromEntityId", number},
				Field{"toEntityId", number}, Field{"fromEntity", object(graphEntityRef...)}, Field{"toEntity", object(graphEntityRef...)},
				Field{"relationType", text}, Field{"evidenceMemoryRecordId", number}, Field{"validFrom", nullable(text)},
				Field{"validTo", nullable(text)}, Field{"confidence", number}, Field{"createdAt", text},
			))}),
	},
	{
		Name:        "inspect_memory_impact",
		Hints:       reads,
		Description: "Inspect explicitly registered correction dependencies in one scope. Read only; coverage and source currentness remain unknown beyond registered links.",
		Input: object(organizationID, projectKey, Field{"scope", scope}, userScopeID,
			Field{"changedMemoryIds", optional(Array{Element: positiveSafe, Checks: []Check{MaxLength(64)}})},
			Field{"changedSourceRefs", optional(Array{Element: String{Checks: append(slices.Clone(nonBlankText.Checks), MaxLength(1024))}, Checks: []Check{MaxLength(64)}})},
			Field{"limit", optional(positiveInteger(1000))}),
		Output: object(okTrue, Field{"scopeType", scope}, Field{"scopeId", text}, Field{"affectedMemoryIds", list(number)},
			Field{"registeredDerivatives", list(object(Field{"memoryId", number}, Field{"kind", derivativeKind},
				Field{"owner", text}, Field{"ref", text}, Field{"digest", text}))},
			Field{"coverage", literal("known_only")}, Field{"dependenciesComplete", literal(false)},
			Field{"sourceCurrentness", literal("unknown")}, Field{"basis", literal("reported")},
			Field{"registered_scan_complete", boolean}, Field{"truncated", boolean},
			Field{"unresolved_dependencies", number}, Field{"broader_review_required", literal(true)}),
	},
	{
		Name:        "update_memory",
		Hints:       replaces,
		Description: "Update one memory record through governance controls and refresh its vector index state. previousArchiveId in the answer undoes the edit with unarchive_memory.",
		Input: object(organizationID, Field{"memoryId", positiveSafe}, Field{"kind", optional(memoryKind)},
			Field{"title", optional(nullable(text))}, Field{"content", optional(nonBlankText)},
			Field{"summary", optional(nullable(text))},
			Field{"importance", optional(Number{Checks: []Check{Integer{}, Minimum{Value: -2147483648}, Maximum{Value: 2147483647}}})},
			Field{"durability", optional(Enum{Values: []string{"ephemeral", "durable", "archived"}})},
			Field{"tags", optional(list(nonBlankText))},
			Field{"revalidation", optional(nullable(revalidation))},
			Field{"expectedRecordDigest", optional(digest)}),
		Output: object(okTrue, Field{"updated", boolean}, Field{"memory", optional(memoryRecord)}, Field{"previousArchiveId", optional(number)},
			Field{"indexPending", optional(boolean)}),
	},
	{
		Name:        "delete_memory",
		Hints:       replaces,
		Description: "Archive one memory record for governance deletion and remove its vector points.",
		Input:       object(organizationID, Field{"memoryId", positiveSafe}),
		Output: object(okTrue, Field{"archived", boolean}, Field{"qdrantPointsDeleted", nonNegativeInt},
			Field{"qdrantPointsPending", nonNegativeInt}, Field{"indexCleanupPending", optional(boolean)}),
	},
	{
		Name:        "tag_memory",
		Hints:       replaces,
		Description: "Replace normalized governance tags on one memory record and refresh its vector index state.",
		Input:       object(organizationID, Field{"memoryId", positiveSafe}, Field{"tags", list(nonBlankText)}),
		Output:      object(okTrue, Field{"updated", boolean}, Field{"memory", optional(memoryRecord)}, Field{"indexPending", optional(boolean)}),
	},
	{
		Name:        "unarchive_memory",
		Hints:       replaces,
		Description: "Restore one or more archived memory records back to active canonical storage, or put back the text that an edit replaced.",
		Input:       object(organizationID, Field{"archiveIds", list(positiveSafe)}),
		Output: object(okTrue, Field{"outcomes", list(Union{Options: []Schema{
			object(Field{"archiveId", number}, Field{"status", literal("restored")}, Field{"restoredRecordId", number},
				Field{"sourceRecordId", number}, Field{"chunkCount", number}, Field{"indexPending", optional(boolean)},
				Field{"previousArchiveId", optional(number)}),
			object(Field{"archiveId", number}, Field{"status", literal("skipped")}, Field{"reason", text}),
			object(Field{"archiveId", number}, Field{"status", literal("failed")}, Field{"error", text}),
		}})}, Field{"restoredCount", number}, Field{"skippedCount", number}, Field{"failedCount", number}),
	},
	{
		Name:        "list_audit_log",
		Hints:       reads,
		Description: "Return recent audit log entries scoped to a single organization. Filter by tool, actor, memory, outcome or time (from since, before until); pass the last ID as beforeId for older entries.",
		Input: object(organizationID, Field{"limit", optional(positiveInteger(1000))}, Field{"tool", optional(nonBlankText)}, Field{"actor", optional(nonBlankText)},
			Field{"memoryId", optional(positiveSafe)}, Field{"beforeId", optional(positiveSafe)},
			Field{"outcome", optional(Enum{Values: []string{"ok", "error"}})}, Field{"since", optional(dateTime)}, Field{"until", optional(dateTime)}),
		Output: object(okTrue, Field{"organizationId", text}, Field{"entries", list(passthrough)}),
	},
	{
		Name:        "start_goal_run",
		Hints:       adds,
		Description: "Start a goal run: a persistent objective plus termination criteria the agent iterates toward.",
		Input: object(organizationID, Field{"scope", optional(scope)}, projectKey, userScopeID,
			Field{"goal", nonBlankText}, Field{"terminationCriteria", optional(nullable(text))}),
		Output: object(okTrue, Field{"goalRun", passthrough}),
	},
	{
		Name:        "record_iteration",
		Hints:       adds,
		Description: "Record one iteration of a goal run (attempt + outcome) and optionally link memories to the run.",
		Input: object(organizationID, goalRunID, Field{"attempt", nonBlankText},
			Field{"outcome", Enum{Values: []string{"success", "failure", "partial"}}},
			Field{"summary", optional(nullable(text))}, Field{"error", optional(nullable(text))},
			Field{"memoryIds", optional(list(positiveSafe))}),
		Output: object(okTrue, Field{"iteration", passthrough}),
	},
	{
		Name:        "get_goal_run",
		Hints:       reads,
		Description: "Fetch a goal run with its ordered iterations, for continuity and termination evidence.",
		Input:       object(organizationID, goalRunID),
		Output:      object(okTrue, Field{"goalRun", nullable(passthrough)}),
	},
	{
		Name:        "list_goal_runs",
		Hints:       reads,
		Description: "List goal runs for a scope, optionally filtered by status.",
		Input: object(organizationID, Field{"scope", optional(scope)}, projectKey, userScopeID,
			Field{"status", optional(Enum{Values: []string{"active", "completed", "abandoned"}})}),
		Output: object(okTrue, Field{"goalRuns", list(passthrough)}),
	},
	{
		Name:        "complete_goal_run",
		Hints:       adds,
		Description: "Mark a goal run completed; its memories become eligible for compaction again.",
		Input:       object(organizationID, goalRunID, Field{"resolution", optional(nullable(text))}),
		Output:      object(okTrue, Field{"goalRun", passthrough}),
	},
	{
		Name:        "abandon_goal_run",
		Hints:       adds,
		Description: "Mark a goal run abandoned; its memories become eligible for compaction again.",
		Input:       object(organizationID, goalRunID, Field{"reason", optional(nullable(text))}),
		Output:      object(okTrue, Field{"goalRun", passthrough}),
	},
	{
		Name:        "build_goal_context",
		Hints:       reads,
		Description: "Build a compact, goal-oriented context pack for one goal run: goal, termination criteria, recent iterations, last error, and scope constraints/notes.",
		Input:       object(organizationID, goalRunID, Field{"limit", optional(positiveInteger(200))}),
		Output:      object(okTrue, Field{"found", boolean}, Field{"goalRunId", number}, Field{"packMarkdown", text}),
	},
	{
		Name:        "check_repeat_attempt",
		Hints:       reads,
		Description: "Warn if a candidate attempt is semantically close to a prior failed attempt in the goal run (already-tried-and-failed detection).",
		Input: object(organizationID, goalRunID, Field{"attempt", nonBlankText},
			Field{"threshold", optional(Number{Checks: []Check{Minimum{Value: 0, Exclusive: true}, Maximum{Value: 1}}})}),
		Output: object(okTrue, Field{"found", boolean}, Field{"repeat", boolean}, Field{"threshold", number},
			Field{"matches", list(object(Field{"iterationIndex", number}, Field{"attempt", text}, Field{"score", number}))}),
	},
	{
		Name:          "list_workspace_roots",
		Hints:         reads,
		Description:   "List workspace roots advertised by the connected MCP client, when supported.",
		Input:         object(organizationID),
		Output:        object(okTrue, Field{"supported", boolean}, Field{"roots", list(open(Field{"uri", text}, Field{"name", optional(text)}))}, Field{"message", optional(text)}),
		ClientContext: true,
	},
	{
		Name:        "add_memory_interactive",
		Hints:       adds,
		Description: "Use MCP elicitation to ask the user for memory details, then store the accepted memory.",
		Input: object(organizationID, projectKey, Field{"scope", optional(scope)}, userScopeID,
			Field{"kind", optional(memoryKind)}, Field{"message", optional(nonBlankText)}),
		Output: object(okTrue, Field{"action", Enum{Values: []string{"accept", "decline", "cancel", "unsupported"}}},
			Field{"stored", boolean}, Field{"memoryId", optional(text)}, Field{"summary", optional(text)}, Field{"indexPending", optional(boolean)},
			Field{"collected", optional(open(Field{"projectKey", optional(text)}, Field{"kind", optional(text)}, Field{"content", optional(text)}))},
			Field{"message", optional(text)}),
		ClientContext: true,
	},
	{
		Name:        "classify_memory_candidate",
		Hints:       reads,
		Description: "Use MCP sampling to suggest a memory kind and concise summary for candidate memory text.",
		Input: object(organizationID, Field{"content", nonBlankText}, Field{"instruction", optional(nonBlankText)},
			Field{"maxTokens", optional(positiveInteger(1000))}),
		Output: object(okTrue, Field{"supported", boolean},
			Field{"classification", optional(open(Field{"kind", memoryKind}, Field{"summary", text},
				Field{"confidence", optional(Number{Checks: []Check{Minimum{Value: 0}, Maximum{Value: 1}}})}))},
			Field{"model", optional(text)}, Field{"rawText", optional(text)}, Field{"message", optional(text)}),
		ClientContext: true,
	},
}
