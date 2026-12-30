import type { WithCanonicalServices } from "../../application/contracts/tools.js";
import { reindexCanonicalMemory } from "../../application/indexing/canonical-indexing.js";
import type { AuditLogRepository, AuditMetadata } from "../../application/ports/audit-log.js";
import { applyRetention } from "../../application/usecases/apply-retention.js";
import { checkIndex } from "../../application/usecases/check-index.js";
import { reindexAll } from "../../application/usecases/reindex-all.js";
import { bootstrapOperatorServices, type OperatorServices } from "../../composition/runtime/operator-services.js";
import type { ParsedCliArgs } from "./arguments.js";

const MAX_LISTED_JOBS = 100;
const COMMANDS = ["reindex-all", "index-check", "queue", "retention", "export"] as const;

export type OperatorCommand = Extract<ParsedCliArgs, { command: (typeof COMMANDS)[number] }>;

/** The command ran and has a result to print, but the exit code must not be 0. */
export class CliProblem extends Error {
  constructor(message: string, readonly output: string) {
    super(message);
  }
}

export function isOperatorCommand(parsed: ParsedCliArgs): parsed is OperatorCommand {
  return (COMMANDS as readonly string[]).includes(parsed.command);
}

export async function runOperatorCommand(
  parsed: OperatorCommand,
  withCanonicalServices: WithCanonicalServices,
  stdout: NodeJS.WritableStream,
): Promise<string> {
  const services = await bootstrapOperatorServices();
  try {
    return await dispatch(parsed, services, withCanonicalServices, stdout);
  } finally {
    await services.close();
  }
}

async function dispatch(
  parsed: OperatorCommand,
  { operator, auditLog, openVectorReader }: OperatorServices,
  withCanonicalServices: WithCanonicalServices,
  stdout: NodeJS.WritableStream,
): Promise<string> {
  switch (parsed.command) {
    case "reindex-all": {
      const start = Date.now();
      const result = await withCanonicalServices(async (services) =>
        reindexAll(await operator.listMemoryScopes(), (organizationId, scope) =>
          reindexCanonicalMemory({ ...services, writes: services.maintenanceWrites ?? services.writes, organizationId, scopes: [scope] })));
      for (const { organizationId, scopes, chunkCount } of result.organizations) {
        const failedCount = result.failed.filter((failure) => failure.organizationId === organizationId).length;
        await auditLog.record({
          organizationId, actor: "cli", tool: "reindex_memory", outcome: failedCount === 0 ? "ok" : "error",
          durationMs: Date.now() - start, metadata: { scopes, chunkCount, failedCount },
        });
      }
      return report(result, result.failed.length === 0, "some projects or users were not indexed again");
    }
    case "index-check": {
      const start = Date.now();
      const result = await withCanonicalServices(({ config, vectorIndex, maintenanceWrites }) => {
        if (!config || !maintenanceWrites) throw new Error("index-check needs the database services");
        return checkIndex({
          organizationId: parsed.organizationId,
          repair: parsed.repair,
          operator,
          vectors: openVectorReader(),
          vectorIndex,
          writes: maintenanceWrites,
          embedding: config.embedding,
        });
      });
      if (result.repaired) {
        const { memories, vectors } = result.repaired;
        for (const organizationId of await organizationsOf(parsed, operator)) {
          await auditLog.record({
            organizationId, actor: "cli", tool: "repair_index", outcome: result.ok ? "ok" : "error",
            durationMs: Date.now() - start,
            metadata: { target: parsed.organizationId === undefined ? "all organizations" : "organization", memories, vectors },
          });
        }
      }
      return report(result, result.ok, parsed.repair
        ? "some memories were not repaired"
        : "the vector store differs from the database; --repair fixes it");
    }
    case "queue": {
      const organizations = [];
      for (const organizationId of await organizationsOf(parsed, operator)) {
        const failed = await operator.countFailedJobs(organizationId);
        if (failed.ingest + failed.compaction === 0) continue;
        const jobs = await operator.listFailedJobs(organizationId, MAX_LISTED_JOBS);
        const requeued = parsed.requeue
          ? await audited(auditLog, organizationId, "requeue_jobs", () => operator.requeueFailedJobs(organizationId), (counts) => counts)
          : undefined;
        organizations.push({ organizationId, failed, jobs, ...(requeued ? { requeued } : {}) });
      }
      return JSON.stringify({ requeued: parsed.requeue, organizations }, null, 2);
    }
    case "retention": {
      const { olderThanDays, apply, only } = parsed;
      const cutoff = await operator.retentionCutoff(olderThanDays);
      const organizations = [];
      for (const organizationId of await organizationsOf(parsed, operator)) {
        const run = () => applyRetention({ organizationId, cutoff, apply, only, operator });
        const result = apply
          ? await audited(auditLog, organizationId, "apply_retention", run, ({ deleted }) => ({ olderThanDays, ...deleted }))
          : await run();
        organizations.push({ organizationId, ...result });
      }
      return JSON.stringify({ applied: apply, olderThan: cutoff, organizations }, null, 2);
    }
    case "export": {
      const { organizationId, userScopeId } = parsed;
      let rows = 0;
      // A closed pipe also fails the write below; without a listener the event would end the process with a stack.
      stdout.on("error", () => undefined);
      await audited(auditLog, organizationId, "export_memory", async () => {
        for await (const line of operator.exportRows(organizationId, userScopeId)) {
          await new Promise<void>((resolve, reject) => {
            stdout.write(`${line}\n`, (error) => (error ? reject(error) : resolve()));
          });
          rows += 1;
        }
      }, () => ({ target: userScopeId === undefined ? "organization" : "user", rows }));
      // On stderr, so that a mistyped ID does not look like an empty but complete file.
      console.error(`${rows} rows`);
      return "";
    }
  }
}

function report(result: object, ok: boolean, problem: string): string {
  const output = JSON.stringify(result, null, 2);
  if (!ok) throw new CliProblem(problem, output);
  return output;
}

const organizationsOf = async ({ organizationId }: { organizationId?: string }, operator: OperatorServices["operator"]) =>
  organizationId === undefined ? operator.listOrganizationIds() : [organizationId];

async function audited<T>(
  auditLog: AuditLogRepository,
  organizationId: string,
  tool: string,
  run: () => Promise<T>,
  metadataOf: (result: T) => AuditMetadata,
): Promise<T> {
  const start = Date.now();
  const record = (outcome: "ok" | "error", metadata?: AuditMetadata) =>
    auditLog.record({ organizationId, actor: "cli", tool, outcome, durationMs: Date.now() - start, metadata });
  let result: T;
  try {
    result = await run();
  } catch (error: unknown) {
    await record("error").catch(() => undefined);
    throw error;
  }
  await record("ok", metadataOf(result));
  return result;
}
