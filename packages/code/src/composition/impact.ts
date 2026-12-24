import { analyzeDiff as analyze } from "../application/impact/analyze.js";
import type { AnalyzeOptions } from "../domain/model.js";
import { currentFile, makeEvidence, readText, writeImpactReport } from "../infrastructure/filesystem/impact-sources.js";
import { changedPathInsideRoot, normalizeRepoRoot } from "../infrastructure/filesystem/security.js";
import { gitIgnoredPaths } from "../infrastructure/git/snapshot.js";
import { openAnalysisSession } from "../infrastructure/sqlite/impact.js";

export function analyzeDiff(options: AnalyzeOptions) {
  return analyze(options, analysisPorts);
}

export const analysisPorts = {
  normalizeRoot: normalizeRepoRoot,
  changedPath: changedPathInsideRoot,
  openSession: openAnalysisSession,
  currentFile,
  gitIgnoredPaths,
  readText,
  sourceEvidence: makeEvidence,
  writeReport: writeImpactReport
};
