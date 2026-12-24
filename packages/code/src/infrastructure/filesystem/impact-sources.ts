import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CurrentFile } from "../../application/impact/analyze.js";
import { unreadableReason } from "../../domain/indexing/index-policy.js";
import { entityForPath } from "../../domain/impact/analysis.js";
import type { EntityRef, Evidence, ImpactReport } from "../../domain/model.js";
import { redactSecrets } from "../../domain/security/redaction.js";
import { renderMarkdown } from "../reporting/markdown.js";
import { impactDir } from "../sqlite/store.js";
import { isSymlink, resolveInsideRoot } from "./security.js";

export function currentFile(repoRoot: string, relativePath: string): CurrentFile {
  try {
    const absolutePath = resolveInsideRoot(repoRoot, relativePath);
    // A directory, such as a submodule or one that replaced the file, holds no file at this path.
    if (statSync(absolutePath).isDirectory()) return {};
    return { hash: createHash('sha256').update(readFileSync(absolutePath)).digest('hex') };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    // Without a code the path resolves outside the repository: a link there holds no file of this one.
    if (code === undefined && isSymlink(repoRoot, relativePath)) return {};
    return { unreadable: unreadableReason('file', code ?? 'unknown error') };
  }
}

export function readText(repoRoot: string, relativePath: string): string | undefined {
  try {
    return readFileSync(resolveInsideRoot(repoRoot, relativePath), 'utf8');
  } catch {
    return undefined;
  }
}

export function makeEvidence(
  repoRoot: string,
  relativePath: string,
  kind: string,
  confidence: Evidence['confidence'],
  target?: EntityRef
): Evidence {
  const id = createHash('sha1').update(`${kind}:${relativePath}:${target?.id ?? ''}`).digest('hex').slice(0, 16);
  const subject = entityForPath(relativePath);
  let content: string;
  try {
    const absolutePath = resolveInsideRoot(repoRoot, relativePath);
    content = readFileSync(absolutePath, 'utf8');
  } catch (error) {
    return {
      id,
      file: relativePath,
      kind: 'evidence-unavailable',
      snippet: redactSecrets(error instanceof Error ? error.message : String(error)),
      confidence: 'unknown',
      subject,
      ...(target ? { target } : {}),
      relationKind: kind,
      extractorId: 'mvp-file-edge'
    };
  }

  return {
    id,
    file: relativePath,
    kind,
    snippet: redactSecrets(content),
    confidence,
    subject,
    ...(target ? { target } : {}),
    relationKind: kind,
    extractorId: 'mvp-file-edge'
  };
}
export function writeImpactReport(repoRoot: string, report: ImpactReport): string {
  const reportDir = path.join(impactDir(repoRoot), 'reports');
  mkdirSync(reportDir, { recursive: true });
  const reportPath = path.relative(repoRoot, path.join(reportDir, `${report.id}.md`));
  writeFileSync(path.join(repoRoot, reportPath), renderMarkdown(report), 'utf8');
  return reportPath.split(path.sep).join('/');
}