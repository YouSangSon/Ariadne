import type { IncomingMessage, ServerResponse } from "node:http";
import type { ToolRegistry } from "../../../application/contracts/tools.js";
import { CallerError } from "../../../domain/errors.js";
import type { McpToolAuthorizer } from "../../mcp/contracts.js";
import { MCP_CONTEXT_TOOL_DESCRIPTORS, SERVICE_TOOL_DESCRIPTORS, type ToolName } from "../../mcp/tool-schemas.js";
import {
  setOAuthInsufficientScopeHeader,
  type OAuthProtectedResourceConfig,
} from "../oauth-protected-resource.js";
import type { BearerToken } from "./bearer-auth.js";
import { checkOAuthScopes } from "./oauth-token-auth.js";
import { resolveOrganizationId } from "./organization-resolution.js";

const ORGANIZATION_MISMATCH_ERROR =
  "organizationId mismatch: token is bound to a different organization";

export type McpCallGate = {
  req: IncomingMessage;
  res: ServerResponse;
  auth: BearerToken | null;
  oauthProtectedResource: OAuthProtectedResourceConfig | null;
  onDenied?: (toolName: string, reason: string, input: Record<string, unknown>) => void;
};

export function withAuthenticatedRegistry(registry: ToolRegistry, gate: McpCallGate): ToolRegistry {
  const wrap =
    <TInput extends Record<string, unknown>, TResult>(
      toolName: ToolName,
      handler: (input: TInput) => Promise<TResult>,
    ) =>
    async (input: TInput): Promise<TResult> => handler(authorizeCall(gate, toolName, input));

  return {
    add_memory: wrap("add_memory", registry.add_memory),
    search_memory: wrap("search_memory", registry.search_memory),
    build_context_pack: wrap("build_context_pack", registry.build_context_pack),
    reindex_memory: wrap("reindex_memory", registry.reindex_memory),
    compact_memory: wrap("compact_memory", registry.compact_memory),
    list_memory: wrap("list_memory", registry.list_memory),
    inspect_memory_graph: wrap(
      "inspect_memory_graph",
      registry.inspect_memory_graph,
    ),
    inspect_memory_impact: wrap("inspect_memory_impact", registry.inspect_memory_impact),
    update_memory: wrap("update_memory", registry.update_memory),
    delete_memory: wrap("delete_memory", registry.delete_memory),
    tag_memory: wrap("tag_memory", registry.tag_memory),
    list_audit_log: wrap("list_audit_log", registry.list_audit_log),
    unarchive_memory: wrap("unarchive_memory", registry.unarchive_memory),
    start_goal_run: wrap("start_goal_run", registry.start_goal_run),
    record_iteration: wrap("record_iteration", registry.record_iteration),
    get_goal_run: wrap("get_goal_run", registry.get_goal_run),
    list_goal_runs: wrap("list_goal_runs", registry.list_goal_runs),
    complete_goal_run: wrap("complete_goal_run", registry.complete_goal_run),
    abandon_goal_run: wrap("abandon_goal_run", registry.abandon_goal_run),
    build_goal_context: wrap("build_goal_context", registry.build_goal_context),
    check_repeat_attempt: wrap(
      "check_repeat_attempt",
      registry.check_repeat_attempt,
    ),
  };
}

const TOOL_NAMES: ReadonlySet<unknown> = new Set(
  [...SERVICE_TOOL_DESCRIPTORS, ...MCP_CONTEXT_TOOL_DESCRIPTORS].map(({ name }) => name),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The scopes that the tool calls in a request body lack, each once. The transport answers 200 before a tool runs,
 * and a client asks for more rights only after a 403, so this runs before the transport.
 */
export function findMissingScopes({ auth, oauthProtectedResource, onDenied }: McpCallGate, body: unknown): string[] {
  const missing = new Set<string>();
  for (const message of Array.isArray(body) ? body : [body]) {
    if (!isRecord(message) || message.method !== "tools/call" || !isRecord(message.params)) continue;
    const { name, arguments: args } = message.params;
    if (!TOOL_NAMES.has(name)) continue;
    const input = isRecord(args) ? args : {};
    const check = checkOAuthScopes(auth, name as ToolName, input, oauthProtectedResource);
    if (check.ok) continue;
    onDenied?.(name as ToolName, "insufficient_scope", input);
    missing.add(check.challengeScope);
  }
  return [...missing];
}

export function createMcpToolAuthorizer(gate: McpCallGate): McpToolAuthorizer {
  return ({ toolName, input }) => {
    authorizeCall(gate, toolName, input);
  };
}

/** Checks the scope and the organization, and returns the input with the organization that the call runs in. */
function authorizeCall<TInput extends Record<string, unknown>>(
  { req, res, auth, oauthProtectedResource, onDenied }: McpCallGate,
  toolName: ToolName,
  input: TInput,
): TInput {
  const deny = (reason: string, denied: Record<string, unknown> = input): never => {
    onDenied?.(toolName, reason, denied);
    throw new CallerError(reason, "forbidden");
  };
  const scopeCheck = checkOAuthScopes(auth, toolName, input, oauthProtectedResource);
  if (!scopeCheck.ok) {
    setOAuthInsufficientScopeHeader(res, oauthProtectedResource, scopeCheck.challengeScope);
    deny("insufficient_scope");
  }

  const { organizationId, conflict, validationError } = resolveOrganizationId(req, input.organizationId, auth);
  if (validationError) throw new CallerError(validationError, "invalid");
  if (conflict) {
    const named = [input.organizationId, req.headers["x-organization-id"]];
    deny(ORGANIZATION_MISMATCH_ERROR, {
      ...input,
      organizationId: named.find((value) => typeof value === "string" && value.trim() !== auth?.organizationId),
    });
  }
  return organizationId === undefined ? input : { ...input, organizationId };
}
