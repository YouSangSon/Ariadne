import type { EmbeddingResult } from "../../domain/local-memory/embedding.js";
import { DEFAULT_MAX_REFLECT_CALLS, DEFAULT_OLDER_THAN_DAYS, MIN_FACTS_PER_ENTITY, REFLECTION_ATTRIBUTE, SYSTEM_PROMPT, renderUserPrompt } from "../../domain/local-memory/reflection.js";
import type { ReflectOptions, ReflectResult } from "../../domain/local-memory/reflection.js";
import type { ReflectionResult } from "../../domain/local-memory/summarizer.js";
import { redactSecretPatterns } from "../../domain/security/redaction.js";
import { missingEmbeddingWarning } from "./operations.js";
import type { ReflectionPorts } from "./reflection-ports.js";

export async function reflectFacts(
  repoRoot: string,
  options: ReflectOptions,
  ports: ReflectionPorts
): Promise<ReflectResult> {
  const branchName = options.branch ?? 'main';
  const olderThanDays = options.olderThanDays ?? DEFAULT_OLDER_THAN_DAYS;
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();

  const factCap = ports.maxFactsPerEntity();
  const collected = ports.repository.candidates(repoRoot, branchName, cutoff, options.entity, factCap);

  const maxCalls = options.maxCalls ?? DEFAULT_MAX_REFLECT_CALLS;
  const result: ReflectResult = {
    branch: branchName, model: 'none', summarized: 0, skippedEntities: 0, deferredEntities: 0, reflections: []
  };
  const warnings: string[] = [];
  let calls = 0;
  for (const [entity, candidates] of collected) {
    if (candidates.totalCount < MIN_FACTS_PER_ENTITY) {
      result.skippedEntities += 1;
      continue;
    }
    if (calls >= maxCalls) {
      result.deferredEntities += 1;
      continue;
    }
    calls += 1;
    const sourceFactIds = candidates.facts.map((row) => row.id);
    if (options.dryRun) {
      result.reflections.push({ entity, summaryFactId: '<dry-run>', sourceCount: sourceFactIds.length });
      continue;
    }
    let summaryResult: ReflectionResult;
    try {
      summaryResult = await ports.summarize({ systemPrompt: SYSTEM_PROMPT, userPrompt: renderUserPrompt(entity, candidates) });
    } catch (error: unknown) {
      throw new Error(
        `summarize failed for ${entity}: ${error instanceof Error ? error.message : String(error)} (${result.reflections.length} earlier summaries were saved)`
      );
    }
    const summary = redactSecretPatterns(summaryResult.summary).trim();
    if (!summary) {
      result.skippedEntities += 1;
      continue;
    }
    let embedding: EmbeddingResult | null = null;
    try {
      embedding = await ports.embed(`${entity}|${REFLECTION_ATTRIBUTE}|${JSON.stringify(summary)}`);
    } catch (error: unknown) {
      warnings.push(`${entity}: ${missingEmbeddingWarning(error)}`);
    }
    // Persist per entity: a later model failure must not discard a paid-for summary.
    const draft = { entity, sourceFactIds, summary, model: summaryResult.model, embedding };
    result.reflections.push(...ports.repository.persist(repoRoot, branchName, [draft], options.agent, olderThanDays));
    if (result.model === 'none') result.model = summaryResult.model;
  }

  result.summarized = result.reflections.length;
  return warnings.length > 0 ? { ...result, warnings } : result;
}
