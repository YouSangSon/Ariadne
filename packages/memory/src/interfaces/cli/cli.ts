import fs from "node:fs/promises";
import path from "node:path";
import type { CanonicalServices, WithCanonicalServices } from "../../application/contracts/tools.js";
import {
  assertNonBlankString,
  assertObject,
} from "../../application/tools/tool-registry-validation.js";
import { eraseMemory } from "../../application/usecases/erase-memory.js";
import { bootstrapCanonicalServices } from "../../composition/runtime/canonical-services.js";
import { writeLifecycleInit } from "../../composition/runtime/lifecycle.js";
import { createToolRegistry, type ToolRegistry } from "../mcp/server.js";
import { parseCliArgs, type ParsedCliArgs } from "./arguments.js";
import { CLI_HELP } from "./help.js";
import { CliProblem, isOperatorCommand, runOperatorCommand, type OperatorCommand } from "./operator-commands.js";
import { isEntryPoint } from "../../infrastructure/files/entry-point.js";

export { parseCliArgs, type ParsedCliArgs } from "./arguments.js";

type RunCliOptions = {
  registry?: ToolRegistry;
  cwd?: string;
  runtimeDir?: string;
  envFile?: string;
  /** Where export writes its rows. */
  stdout?: NodeJS.WritableStream;
};

export async function runCli(
  argv: string[] = process.argv.slice(2),
  options: RunCliOptions = {},
): Promise<string> {
  const parsed = parseCliArgs(argv);
  if (parsed.command === "help") return CLI_HELP;
  const normalizedOptions = normalizeRunCliOptions(options);
  const cwd = normalizedOptions.cwd ?? process.cwd();
  let services: Promise<CanonicalServices> | undefined;
  const operations: Promise<unknown>[] = [];
  const withCanonicalServices: WithCanonicalServices = (callback) => {
    services ??= bootstrapCanonicalServices();
    const operation = services.then(callback);
    operations.push(operation);
    return operation;
  };
  const getRegistry = () =>
    normalizedOptions.registry ??
    createToolRegistry({ cwd, defaultActor: "cli", withCanonicalServices });

  let commandFailed = false;
  let commandError: unknown;
  try {
    if (parsed.command === "erase") {
      return await withCanonicalServices((opened) => erase(parsed, opened));
    }
    if (isOperatorCommand(parsed)) {
      return await runOperatorCommand(parsed, withCanonicalServices, normalizedOptions.stdout ?? process.stdout);
    }
    return await dispatchCli(parsed, getRegistry, cwd, normalizedOptions);
  } catch (error: unknown) {
    commandFailed = true;
    commandError = error;
    throw error;
  } finally {
    // Instrumentation starts best-effort audit writes before dispatch settles.
    await Promise.allSettled(operations);
    try {
      await services?.then((value) => value.close?.(), () => undefined);
    } catch (closeError: unknown) {
      if (commandFailed) {
        throw new AggregateError([commandError, closeError], "CLI command and cleanup failed");
      }
      throw new Error("CLI command completed, but service cleanup failed", { cause: closeError });
    }
  }
}

async function erase(
  { organizationId, target, apply }: Extract<ParsedCliArgs, { command: "erase" }>,
  { erasure, maintenanceWrites, auditLog }: CanonicalServices,
): Promise<string> {
  if (!erasure || !maintenanceWrites) throw new Error("erase needs the database services");
  const start = Date.now();
  const record = (outcome: "ok" | "error", counts: Record<string, number> = {}) =>
    auditLog.record({
      organizationId,
      actor: "cli",
      tool: "erase_memory",
      outcome,
      durationMs: Date.now() - start,
      metadata: {
        target: target === "organization" ? target : "memoryId" in target ? "memory" : target.scopeType,
        ...(typeof target === "object" && "memoryId" in target ? { memoryIds: [target.memoryId] } : {}),
        ...counts,
      },
    });
  try {
    const result = await eraseMemory({ organizationId, target, apply, erasure, writes: maintenanceWrites });
    if (apply) await record("ok", result.found);
    return JSON.stringify(result, null, 2);
  } catch (error: unknown) {
    if (apply) await record("error").catch(() => undefined);
    throw error;
  }
}

async function dispatchCli(
  parsed: Exclude<ParsedCliArgs, { command: "erase" | "help" } | OperatorCommand>,
  getRegistry: () => ToolRegistry,
  cwd: string,
  options: RunCliOptions,
): Promise<string> {
  switch (parsed.command) {
    case "pack": {
      const registry = getRegistry();
      const pack = await registry.build_context_pack({
        projectKey: parsed.projectKey,
        userScopeId: parsed.userScopeId,
        organizationId: parsed.organizationId,
        task: parsed.task,
        ...(parsed.maxOutputBytes === undefined ? {} : { maxOutputBytes: parsed.maxOutputBytes }),
      });

      return pack.packMarkdown;
    }
    case "reindex": {
      const registry = getRegistry();
      const result = await registry.reindex_memory({
        projectKey: parsed.projectKey,
        userScopeId: parsed.userScopeId,
        organizationId: parsed.organizationId ?? "default",
      });

      return JSON.stringify(result, null, 2);
    }
    case "remember": {
      const registry = getRegistry();
      const content =
        parsed.content ?? (await readContentFile(parsed.contentFile!, cwd));
      const result = await registry.add_memory({
        projectKey: parsed.projectKey,
        userScopeId: parsed.userScopeId,
        organizationId: parsed.organizationId ?? "default",
        kind: parsed.kind,
        content,
      });

      return JSON.stringify(result, null, 2);
    }
    case "init": {
      const result = await writeLifecycleInit({
        repoDir: cwd,
        runtimeDir: options.runtimeDir,
        envFile: options.envFile,
        projectKey: parsed.projectKey,
        userScopeId: parsed.userScopeId,
        organizationId: parsed.organizationId ?? "default",
        task: parsed.task,
        outDir: parsed.outDir,
        force: parsed.force,
      });

      return JSON.stringify(result, null, 2);
    }
    case "backup-verify":
    case "restore-smoke":
      return JSON.stringify(parsed, null, 2);
  }
}

function normalizeRunCliOptions(options: RunCliOptions): RunCliOptions {
  const candidate = assertObject(options, "CLI options");
  const cwd = candidate.cwd;
  const registry = candidate.registry;
  for (const field of ["runtimeDir", "envFile"] as const) {
    if (candidate[field] !== undefined) assertNonBlankString(candidate[field], field);
  }

  if (cwd !== undefined) {
    assertNonBlankString(cwd, "cwd");
  }
  if (registry !== undefined) {
    assertObject(registry, "registry");
  }

  return {
    cwd,
    registry: registry as ToolRegistry | undefined,
    runtimeDir: candidate.runtimeDir as string | undefined,
    envFile: candidate.envFile as string | undefined,
    stdout: candidate.stdout as NodeJS.WritableStream | undefined,
  };
}

// A refused connection is an AggregateError without a message of its own.
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const reasons = error instanceof AggregateError ? error.errors : error.cause === undefined ? [] : [error.cause];
  return [error.message, ...reasons.map(messageOf)].filter(Boolean).join(": ") || error.name;
}

async function readContentFile(filePath: string, cwd: string): Promise<string> {
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(cwd, filePath);
  const content = await fs.readFile(resolved, "utf8");
  if (content.length === 0) {
    throw new Error(`Content file is empty: ${filePath}`);
  }
  return content;
}

if (isEntryPoint(import.meta.url, "../../cli")) {
  let usageError: string | undefined;
  try {
    parseCliArgs(process.argv.slice(2));
  } catch (error: unknown) {
    usageError = (error as Error).message;
  }
  if (usageError !== undefined) {
    console.error(usageError);
    process.exitCode = 2;
  } else {
    runCli()
      .then((output) => {
        if (output) console.log(output);
      })
      .catch((error: unknown) => {
        if (error instanceof CliProblem) console.log(error.output);
        console.error(messageOf(error));
        process.exitCode = 1;
      });
  }
}
