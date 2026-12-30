import { randomUUID } from "node:crypto";
import type { AuditLogEntry } from "../ports/audit-log.js";
import { clientMessage } from "../../domain/errors.js";
import { assertNonBlankText } from "../../domain/policies/memory-content.js";
import { loggableInput, withoutInvisible } from "../../domain/policies/tool-input.js";
import type {
  CreateToolRegistryOptions,
  ToolRegistry,
  WithCanonicalServices,
} from "../contracts/tools.js";
import type { ToolRuntime } from "../ports/tool-runtime.js";
import { auditMetadata } from "./audit-metadata.js";
import { createServiceBackedAuditLog } from "./canonical-services.js";

export function instrumentToolRegistry(input: {
  runtime: ToolRuntime;
  options: CreateToolRegistryOptions;
  handlers: ToolRegistry;
  withCanonicalServices: WithCanonicalServices;
}): ToolRegistry {
  const { options, handlers, withCanonicalServices } = input;
  const serviceBackedAuditLog =
    !hasRepositoryOverrides(options) && !options.retrieveMemory
      ? createServiceBackedAuditLog(withCanonicalServices)
      : undefined;
  const auditLog =
    options.auditLog ??
    (options.resolveCanonicalServices && !options.withCanonicalServices
      ? undefined
      : serviceBackedAuditLog);
  const baseLogger = options.logger ?? input.runtime.logger;
  const defaultActor = options.defaultActor ?? "anonymous";

  async function instrument<T>(
    toolName: string,
    toolInput: {
      organizationId?: unknown;
      projectKey?: unknown;
      userScopeId?: unknown;
      scope?: string;
    },
    run: () => Promise<T>,
  ): Promise<T> {
    const { input: loggable, refusal } = loggableInput(toolInput);
    if (refusal) run = () => Promise.reject(refusal);
    toolInput = loggable;
    let organizationId = "default";
    if (toolInput.organizationId !== undefined) {
      assertNonBlankText(toolInput.organizationId, "organizationId");
      organizationId = toolInput.organizationId.trim();
    }
    const projectKey = optionalStringField(toolInput.projectKey, "projectKey");
    optionalStringField(toolInput.userScopeId, "userScopeId");

    const start = Date.now();
    const caller = input.runtime.caller();
    const actor = caller?.actor ?? defaultActor;
    const requestId = caller?.requestId ?? randomUUID();
    const log = baseLogger.child({
      requestId,
      tool: toolName,
      organizationId,
      actor,
      projectKey,
      scope: toolInput.scope,
    });
    const audit = async (
      entry: Pick<AuditLogEntry, "outcome" | "errorMessage" | "durationMs">,
      result?: unknown,
    ): Promise<void> => {
      options.metrics?.observeToolCall(toolName, entry.outcome);
      try {
        await auditLog?.record({
          organizationId,
          actor,
          tool: toolName,
          projectKey: projectKey ?? null,
          requestId,
          ...entry,
          metadata: auditMetadata({ tool: toolName, toolInput, result, caller }),
        });
      } catch (err: unknown) {
        options.metrics?.observeAuditWriteFailure();
        log.warn(
          {
            event: "audit.record_failed",
            auditOutcome: entry.outcome,
            err,
            tool: toolName,
          },
          "audit record failed; continuing without blocking tool result",
        );
      }
    };

    log.info({ event: "tool.start" }, "tool invoked");
    let result: T;
    try {
      result = await run();
    } catch (error: unknown) {
      const durationMs = Date.now() - start;
      log.error(
        { event: "tool.error", durationMs, err: error },
        "tool failed",
      );
      // Not awaited: after a database failure this write may wait for the same database.
      void audit({ outcome: "error", errorMessage: clientMessage(error), durationMs });
      throw error;
    }
    const durationMs = Date.now() - start;
    log.info({ event: "tool.complete", durationMs }, "tool completed");
    // Awaited, so that a stop right after the answer loses no row. A failed write does not fail the call.
    await audit({ outcome: "ok", durationMs }, result);
    return result;
  }

  return withVisibleText({
    add_memory: (toolInput) =>
      instrument("add_memory", toolInput, () => handlers.add_memory(toolInput)),
    search_memory: (toolInput) =>
      instrument("search_memory", toolInput, () =>
        handlers.search_memory(toolInput),
      ),
    build_context_pack: (toolInput) =>
      instrument("build_context_pack", toolInput, () =>
        handlers.build_context_pack(toolInput),
      ),
    reindex_memory: (toolInput) =>
      instrument("reindex_memory", toolInput, () =>
        handlers.reindex_memory(toolInput),
      ),
    compact_memory: (toolInput) =>
      instrument("compact_memory", toolInput, () =>
        handlers.compact_memory(toolInput),
      ),
    list_memory: (toolInput) =>
      instrument("list_memory", toolInput, () =>
        handlers.list_memory(toolInput),
      ),
    inspect_memory_graph: (toolInput) =>
      instrument("inspect_memory_graph", toolInput, () =>
        handlers.inspect_memory_graph(toolInput),
      ),
    inspect_memory_impact: (toolInput) => instrument("inspect_memory_impact", toolInput, () => handlers.inspect_memory_impact(toolInput)),
    update_memory: (toolInput) =>
      instrument("update_memory", toolInput, () =>
        handlers.update_memory(toolInput),
      ),
    delete_memory: (toolInput) =>
      instrument("delete_memory", toolInput, () =>
        handlers.delete_memory(toolInput),
      ),
    tag_memory: (toolInput) =>
      instrument("tag_memory", toolInput, () =>
        handlers.tag_memory(toolInput),
      ),
    list_audit_log: (toolInput) =>
      instrument("list_audit_log", toolInput, () =>
        handlers.list_audit_log(toolInput),
      ),
    unarchive_memory: (toolInput) =>
      instrument("unarchive_memory", toolInput, () =>
        handlers.unarchive_memory(toolInput),
      ),
    start_goal_run: (toolInput) =>
      instrument("start_goal_run", toolInput, () =>
        handlers.start_goal_run(toolInput),
      ),
    record_iteration: (toolInput) =>
      instrument("record_iteration", toolInput, () =>
        handlers.record_iteration(toolInput),
      ),
    get_goal_run: (toolInput) =>
      instrument("get_goal_run", toolInput, () =>
        handlers.get_goal_run(toolInput),
      ),
    list_goal_runs: (toolInput) =>
      instrument("list_goal_runs", toolInput, () =>
        handlers.list_goal_runs(toolInput),
      ),
    complete_goal_run: (toolInput) =>
      instrument("complete_goal_run", toolInput, () =>
        handlers.complete_goal_run(toolInput),
      ),
    abandon_goal_run: (toolInput) =>
      instrument("abandon_goal_run", toolInput, () =>
        handlers.abandon_goal_run(toolInput),
      ),
    build_goal_context: (toolInput) =>
      instrument("build_goal_context", toolInput, () =>
        handlers.build_goal_context(toolInput),
      ),
    check_repeat_attempt: (toolInput) =>
      instrument("check_repeat_attempt", toolInput, () =>
        handlers.check_repeat_attempt(toolInput),
      ),
  });
}

// Before the secret check, or an invisible character would hide a secret from it.
function withVisibleText(registry: ToolRegistry): ToolRegistry {
  return Object.fromEntries(
    Object.entries(registry).map(([name, call]: [string, (toolInput: never) => Promise<unknown>]) => [
      name,
      async (toolInput: never) => withoutInvisible(await call(withoutInvisible(toolInput))),
    ]),
  ) as ToolRegistry;
}

function hasRepositoryOverrides(options: CreateToolRegistryOptions): boolean {
  return Boolean(
    options.repository ||
      options.projectRepository ||
      options.userRepository ||
      options.resolveRepository,
  );
}

function optionalStringField(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  assertNonBlankText(value, fieldName);
  return value;
}
