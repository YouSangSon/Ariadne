import { createHash } from "node:crypto";
import { PACKAGE_NAME } from "../../domain/branding.js";
import { confidenceRank, dedupeEvidence, entityForPath, isBetterImpact, isJavaScriptTestPath, mayImport, normalizeBoundedInteger, shellQuote, traverseImpact } from "../../domain/impact/analysis.js";
import { isImportableSourcePath } from "../../domain/indexing/entity-classification.js";
import { hidesDependencies, isInIgnoredDir, isScannablePath, nestedTooDeeplyReason, sizeLimitReason, textHash } from "../../domain/indexing/index-policy.js";
import type { AliasTargets, CanonicalImpactRow, FanoutCut, ImpactNeighborReader, ImpactRow } from "../../domain/impact/analysis.js";
import type { AdapterRunInsight, AnalyzeOptions, Confidence, CrossRepoImpact, EntityRef, Evidence, ImpactAction, ImpactReport, ImpactTarget, UncheckedFile } from "../../domain/model.js";
import type { CrossRepoImpactLoadResult } from "../../domain/workspace/cross-repo-impact.js";

export interface AnalysisView extends ImpactNeighborReader {
  legacyImpacts(file: string): ImpactRow[];
  crossRepoImpacts(file: string): CrossRepoImpactLoadResult;
}

export interface AnalysisSession extends AnalysisView {
  readonly indexRunId: number;
  viewAt(indexRunId: number): AnalysisView;
  lastRunWithFile(file: string): number | undefined;
  skippedFiles(): Array<{ path: string; reason: string }>;
  /** For each of these paths, the current imports that resolve to no indexed file and would resolve to it. */
  unresolvedImporters(files: readonly string[]): Map<string, CanonicalImpactRow[]>;
  aliasTargets: AliasTargets;
  /** Source files that may have changed since this run, and directories that cannot be listed now. */
  changedSources(): string[];
  gitWarnings(): string[];
  adapterInsights(): AdapterRunInsight[];
  changedFile(file: string): { canonical: boolean; indexed: { contentHash: string } | null };
  outgoingEvidence(entityId: string, source: EntityRef): Evidence[];
  saveReport(report: ImpactReport): void;
  close(): void;
}

/** `hash` when the file was read, `unreadable` when it exists but was not, neither when it is gone. */
export type CurrentFile = { hash?: string; unreadable?: string };

export interface AnalysisPorts {
  normalizeRoot(root: string): string;
  changedPath(root: string, file: string): string;
  openSession(root: string, readOnly: boolean): AnalysisSession;
  currentFile(root: string, file: string): CurrentFile;
  readText(root: string, file: string): string | undefined;
  gitIgnoredPaths(root: string, paths: readonly string[]): Set<string>;
  sourceEvidence(root: string, file: string, kind: string, confidence: Confidence, target?: EntityRef): Evidence;
  writeReport(root: string, report: ImpactReport): string;
}

export async function analyzeDiff(options: AnalyzeOptions, ports: AnalysisPorts): Promise<ImpactReport> {
  const repoRoot = ports.normalizeRoot(options.repoRoot);
  const session = ports.openSession(repoRoot, options.readOnly === true);
  try {
    const indexRunId = session.indexRunId;
    const maxDepth = normalizeBoundedInteger(options.maxDepth, 2, 1, 8);
    const maxFanout = normalizeBoundedInteger(options.maxFanout, 200, 1, 2_000);
    const changedFiles = options.changedFiles.map((file) => {
      return ports.changedPath(repoRoot, file);
    }).sort();
    const liveFiles = new Map(changedFiles.map((file) => [file, ports.currentFile(repoRoot, file)]));
    const isGone = (file: CurrentFile | undefined): boolean => file !== undefined && !file.hash && !file.unreadable;

    const affected = new Map<string, {
      path: string;
      reason: string;
      confidence: Confidence;
      target: EntityRef;
      depth: number;
      relationPath: string[];
    }>();
    const evidence: Evidence[] = [];
    const warnings: string[] = [];
    const crossRepoImpacts: CrossRepoImpact[] = [];
    warnings.push(...session.gitWarnings());
    const adapterInsights = session.adapterInsights();
    let importers: Map<string, CanonicalImpactRow[]> | undefined;
    const importersOf = (file: string) => (importers ??= session.unresolvedImporters(changedFiles)).get(file) ?? [];
    const skippedFiles = session.skippedFiles();
    const unread = skippedFiles.filter((file) => hidesDependencies(file.reason));
    const unreadUnchanged = unread.map((file) => file.path).filter((file) => !liveFiles.has(file));
    // Nothing git ignores is part of the change's repository, such as a database volume owned by another user.
    const ignored = unreadUnchanged.length > 0 ? ports.gitIgnoredPaths(repoRoot, unreadUnchanged) : new Set<string>();
    const unchecked: UncheckedFile[] = unread.map((file) => {
      if (ignored.has(file.path)) return { path: file.path, reason: `${file.reason}; git ignores it`, blocksGate: false };
      if (!liveFiles.has(file.path) && file.reason.endsWith(nestedTooDeeplyReason)) {
        const text = ports.readText(repoRoot, file.path);
        if (text !== undefined && !changedFiles.some(mayImport(text, file.path, session.aliasTargets))) {
          return { path: file.path, reason: `${file.reason}; it does not mention a changed file`, blocksGate: false };
        }
      }
      return { ...file, blocksGate: true };
    });
    const cuts: FanoutCut[] = [];
    const isIndexedText = (file: string, text: string | undefined): boolean =>
      text !== undefined && textHash(text) === session.changedFile(file).indexed?.contentHash;

    for (const changedFile of changedFiles) {
      const changedEntityId = `file:${changedFile}`;
      const { canonical: changedEntityRow, indexed: indexedFileRow } = session.changedFile(changedFile);

      const live = liveFiles.get(changedFile)!;
      const liveHash = live.hash;
      if (live.unreadable && !unchecked.some((file) => file.path === changedFile)) {
        unchecked.push({ path: changedFile, reason: live.unreadable, blocksGate: true });
      }
      // The latest index no longer links to a deleted file, so its dependents come from the last run that saw it.
      const deletedAtRun = isGone(live) && !indexedFileRow ? session.lastRunWithFile(changedFile) : undefined;
      const neverIndexed = !changedEntityRow && !indexedFileRow && deletedAtRun === undefined;
      const lastView = deletedAtRun === undefined ? session : session.viewAt(deletedAtRun);
      // Only its direct dependents: relations between surviving files moved on to the current run.
      const view: AnalysisView = {
        ...lastView,
        inboundRelations: (entityId, limit) => {
          if (entityId !== changedEntityId) return session.inboundRelations(entityId, limit);
          if (neverIndexed) return importersOf(changedFile);
          if (deletedAtRun === undefined) return session.inboundRelations(entityId, limit);
          // That run still has the dependents deleted in the same change. They must not use up the limit.
          return lastView.inboundRelations(entityId, -1).filter((row) => !isGone(liveFiles.get(row.source_path!)));
        }
      };

      if (deletedAtRun !== undefined) {
        warnings.push(`deleted file: ${changedFile} is not in index run ${indexRunId}; its dependents are from index run ${deletedAtRun}`);
      }

      if (indexedFileRow) {
        if (liveHash && liveHash !== indexedFileRow.contentHash && !isIndexedText(changedFile, ports.readText(repoRoot, changedFile))) {
          warnings.push(`stale index: ${changedFile} differs from latest completed index run ${indexRunId}`);
        } else if (!liveHash) {
          warnings.push(`stale index: ${changedFile} is indexed but cannot be read from the working tree`);
        }
      }

      if (neverIndexed) {
        if (unchecked.some((file) => file.path === changedFile)) continue;
        const tooLarge = liveHash && skippedFiles.find((file) => file.path === changedFile && file.reason.startsWith(sizeLimitReason));
        if (tooLarge && isImportableSourcePath(changedFile)) {
          unchecked.push({ path: changedFile, reason: `${tooLarge.reason}; index it with a higher --max-file-bytes (PARALLAX_MAX_FILE_BYTES in the Git hooks)`, blocksGate: true });
          continue;
        }
        const skippedDir = liveHash && isInIgnoredDir(changedFile);
        if ((tooLarge || skippedDir || !liveHash) && importersOf(changedFile).length === 0) {
          const reason = tooLarge
            ? `${tooLarge.reason}; use a higher --max-file-bytes to index it`
            : skippedDir
              ? 'is in a directory the index skips; no indexed file imports it'
              : 'has no file in the repository now and was never indexed; no indexed file imports it, but it was not checked against earlier versions';
          unchecked.push({ path: changedFile, reason, blocksGate: false });
          continue;
        }
        if (liveHash && !tooLarge && !skippedDir) {
          if (isScannablePath(changedFile)) unchecked.push({ path: changedFile, reason: 'not in the index', blocksGate: true });
          affected.set(changedFile, {
            path: changedFile,
            reason: 'changed file not in index',
            confidence: 'unknown',
            target: entityForPath(changedFile),
            depth: 0,
            relationPath: []
          });
          warnings.push(`coverage gap: changed file is not present in index run ${indexRunId}: ${changedFile}`);
          continue;
        }
      }

      const impactRows = changedEntityRow || neverIndexed || deletedAtRun !== undefined
        ? traverseImpact(view, changedEntityId, changedFile, maxDepth, maxFanout, warnings, cuts)
        : [];
      const rows = (impactRows.length > 0
        ? impactRows
        : view.legacyImpacts(changedFile)
      ).filter((row) => !isGone(liveFiles.get(row.sourcePath))); // a dependent deleted in the same change is not affected

      if (changedEntityRow) {
        evidence.push(
          ...session.outgoingEvidence(changedEntityId, entityForPath(changedFile))
        );
      }

      for (const row of rows) {
        const next = {
          path: row.sourcePath,
          reason: row.reason,
          confidence: row.confidence,
          target: row.sourceEntity,
          depth: row.depth,
          relationPath: row.relationPath
        };
        const current = affected.get(row.sourcePath);
        if (!current || isBetterImpact(next, current)) {
          affected.set(row.sourcePath, next);
        }
        evidence.push(row.evidence);
      }

      const crossRepo = view.crossRepoImpacts(changedFile);
      for (const candidate of crossRepo.candidates) {
        const current = affected.get(candidate.affectedFile.path);
        const next = {
          path: candidate.affectedFile.path,
          reason: candidate.affectedFile.reason,
          confidence: candidate.affectedFile.confidence,
          target: candidate.affectedTarget.target,
          depth: candidate.affectedFile.depth ?? 1,
          relationPath: candidate.affectedFile.relationPath ?? candidate.affectedTarget.relations
        };
        if (!current || isBetterImpact(next, current)) {
          affected.set(candidate.affectedFile.path, next);
        }
        evidence.push(candidate.evidence);
        crossRepoImpacts.push(candidate.impact);
      }
      if (crossRepo.malformedLinkCount > 0) {
        warnings.push(
          `cross-repo impact: skipped ${crossRepo.malformedLinkCount} malformed BREAKS_COMPATIBILITY_WITH link`
          + `${crossRepo.malformedLinkCount === 1 ? '' : 's'}`
        );
      }

      evidence.push(ports.sourceEvidence(repoRoot, changedFile, 'changed-file', 'proven'));
    }

    // The index does not know what a source file imports that changed after the run. An affected file passes the impact on.
    const sources = [...changedFiles];
    for (const file of affected.values()) {
      if (file.depth < maxDepth && isImportableSourcePath(file.path)) sources.push(file.path);
    }
    const listed = new Set([...skippedFiles, ...unchecked].map((file) => file.path));
    const newer: UncheckedFile[] = [];
    let newerWithoutImport = 0;
    for (const file of session.changedSources()) {
      const others = liveFiles.has(file) ? changedFiles.filter((changed) => changed !== file) : sources;
      if (others.length === 0 || listed.has(file) || affected.get(file)?.confidence === 'proven') continue;
      const text = ports.readText(repoRoot, file);
      if (isIndexedText(file, text)) continue;
      if (text === undefined) {
        newer.push({ path: file, reason: `cannot be read now and may have changed after index run ${indexRunId}`, blocksGate: true });
      } else if (others.some(mayImport(text, file, session.aliasTargets))) {
        newer.push({ path: file, reason: `was added or changed after index run ${indexRunId} and may depend on a changed file; run \`${PACKAGE_NAME} index\` again`, blocksGate: true });
      } else if (!liveFiles.has(file)) {
        newerWithoutImport++;
      }
    }
    const ignoredNewer = newer.length > 0 ? ports.gitIgnoredPaths(repoRoot, newer.map((file) => file.path)) : new Set<string>();
    unchecked.push(...newer.map((file) => ignoredNewer.has(file.path) ? { ...file, reason: `${file.reason}; git ignores it`, blocksGate: false } : file));
    if (newerWithoutImport > 0) {
      warnings.push(`stale index: ${newerWithoutImport} other source file${newerWithoutImport === 1 ? ' was' : 's were'} added or changed after index run ${indexRunId}; none of them seems to import a changed file`);
    }

    // What a cut left out can only change the answer when nothing that is listed is as certain.
    for (const cut of cuts) {
      if ([...affected.values()].some((file) => confidenceRank(file.confidence) >= confidenceRank(cut.confidence))) continue;
      if (unchecked.some((file) => file.path === cut.path)) continue;
      unchecked.push({ path: cut.path, reason: `has more than ${maxFanout} dependents, and what was left out may be more certain than every file listed; use a higher --max-fanout`, blocksGate: true });
    }
    for (const file of unchecked) {
      warnings.push(`${file.blocksGate ? 'impact unknown' : 'not checked'}: ${file.path} ${file.reason}`);
    }
    const affectedFiles = [...affected.values()].sort((a, b) => {
      const byConfidence = confidenceRank(b.confidence) - confidenceRank(a.confidence);
      if (byConfidence !== 0) return byConfidence;
      if (a.depth !== b.depth) return a.depth - b.depth;
      return a.path.localeCompare(b.path);
    });
    const changed = changedFiles.map((file) => entityForPath(file));
    const affectedTargets: ImpactTarget[] = affectedFiles.map((file) => ({
      target: file.target,
      relations: file.relationPath.length > 0 ? file.relationPath : [file.reason],
      confidence: file.confidence
    }));
    const actions = affectedFiles
      .filter((file) => isJavaScriptTestPath(file.path))
      .map((file): ImpactAction => {
        const target = entityForPath(file.path);
        return {
          kind: 'verify',
          runnerId: 'npm',
          target,
          command: 'npm',
          args: ['test', '--', file.path],
          display: ['npm', 'test', '--', shellQuote(file.path)].join(' '),
          confidence: file.confidence
        };
      });
    const id = createHash('sha1').update(`${indexRunId}:${maxDepth}:${maxFanout}:${changedFiles.join(',')}`).digest('hex').slice(0, 12);
    const report: ImpactReport = {
      id,
      indexRunId,
      changedFiles,
      affectedFiles,
      changed,
      affected: affectedTargets,
      actions,
      testCommands: actions,
      evidence: dedupeEvidence(evidence),
      ...(crossRepoImpacts.length > 0 ? { crossRepoImpacts } : {}),
      ...(adapterInsights.length > 0 ? { adapterInsights } : {}),
      ...(unchecked.length > 0 ? { unchecked } : {}),
      ...(warnings.length > 0 ? { warnings: [...new Set(warnings)].sort() } : {})
    };

    if (options.writeReport) {
      report.reportPath = ports.writeReport(repoRoot, report);
    }
    if (options.persistReport !== false && !options.readOnly) {
      session.saveReport(report);
    }

    return report;
  } finally {
    session.close();
  }
}
