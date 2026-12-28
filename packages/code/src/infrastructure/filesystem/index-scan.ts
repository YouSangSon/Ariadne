import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import path from "node:path";
import { isImportableSourcePath, languageIdForPath } from "../../domain/indexing/entity-classification.js";
import type { ScanResult, SkippedFile } from "../../domain/indexing/index-model.js";
import { ignoredDirs, isInIgnoredDir, sizeLimitReason, skippedFileContentSampleBytes, textHash, unreadableReason } from "../../domain/indexing/index-policy.js";
import type { IndexScanReads, ScannedFile } from "../../domain/model.js";

export function scanFiles(repoRoot: string, maxFileBytes: number): ScanResult {
  const out: ScannedFile[] = [];
  const skipped: SkippedFile[] = [];
  const reads: IndexScanReads = { bodyReads: 0, bodyBytes: 0, sampleReads: 0, sampleBytes: 0 };
  const scanFile = (absolutePath: string, relativePath: string, language: string) => {
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number';
    const flags = fsConstants.O_RDONLY |
      (noFollow ? fsConstants.O_NOFOLLOW : 0) |
      (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
    const fd = openSync(absolutePath, flags);
    try {
      const checked = fstatSync(fd, { bigint: true });
      if (!checked.isFile()) throw new Error(`not a regular file: ${relativePath}`);
      if (!noFollow) {
        // Platforms without O_NOFOLLOW must validate leaf identity before reading.
        const leaf = lstatSync(absolutePath, { bigint: true });
        if (!leaf.isFile() || leaf.dev !== checked.dev || leaf.ino !== checked.ino) {
          throw new Error(`file changed while scanning: ${relativePath}`);
        }
      }
      const size = Number(checked.size);
      if (size > maxFileBytes) {
        const contentSample = readContentSample(fd, size);
        if (contentSample) {
          reads.sampleReads++;
          reads.sampleBytes += contentSample.bytesRead;
        }
        skipped.push({
          relativePath,
          language,
          reason: `${sizeLimitReason} (${size} > ${maxFileBytes})`,
          ...(contentSample
            ? { contentSample: contentSample.content, contentSampleHash: contentSample.hash }
            : {})
        });
        return;
      }
      // Bound allocation and reads to the approved size even if the file grows.
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const n = readSync(fd, buffer, offset, size - offset, offset);
        if (n === 0) break;
        offset += n;
      }
      const after = fstatSync(fd, { bigint: true });
      if (offset !== size || after.size !== checked.size ||
          after.mtimeNs !== checked.mtimeNs || after.ctimeNs !== checked.ctimeNs) {
        throw new Error(`file changed while scanning: ${relativePath}`);
      }
      reads.bodyReads++;
      reads.bodyBytes += offset;
      const content = buffer.toString('utf8');
      out.push({
        absolutePath,
        relativePath,
        content,
        hash: textHash(content),
        language
      });
    } finally {
      closeSync(fd);
    }
  };
  walkSources(repoRoot, repoRoot, (absolutePath, relativePath, language) => {
    try {
      scanFile(absolutePath, relativePath, language);
    } catch (error) {
      skipped.push({ relativePath, language, reason: refusalReason('file', error) });
    }
  }, (relativePath, error) => {
    if (relativePath === '') throw error;
    skipped.push({ relativePath, reason: refusalReason('directory', error) });
  });
  return {
    files: out.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
    skipped: skipped.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
    reads
  };
}

function walkSources(
  repoRoot: string,
  dir: string,
  onFile: (absolutePath: string, relativePath: string, language: string) => void,
  onRefusedDirectory: (relativePath: string, error: unknown) => void
): void {
  const relative = (absolutePath: string) => path.relative(repoRoot, absolutePath).split(path.sep).join('/');
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    onRefusedDirectory(relative(dir), error);
    return;
  }
  for (const entry of entries) {
    const absolutePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) walkSources(repoRoot, absolutePath, onFile, onRefusedDirectory);
      continue;
    }
    if (!entry.isFile()) continue;
    const relativePath = relative(absolutePath);
    const language = languageIdForPath(relativePath);
    if (language) onFile(absolutePath, relativePath, language);
  }
}

/**
 * Source files that may have changed since an index run, and directories that cannot be listed now.
 * `gitPaths` are the changed paths when Git knows them. Without them the time of the last change decides.
 */
export function sourcesChangedSince(
  repoRoot: string,
  startedAt: number,
  indexed: ReadonlySet<string>,
  gitPaths: readonly string[] | null
): string[] {
  const changed: string[] = [];
  const addBelow = (dir: string) => walkSources(repoRoot, dir, (absolutePath, relativePath) => {
    if (!isImportableSourcePath(relativePath)) return;
    const stat = statNow(absolutePath);
    if (stat === 'refused') changed.push(relativePath);
    else if (stat && (!indexed.has(relativePath) || !(Math.max(stat.ctimeMs, stat.mtimeMs) < startedAt))) changed.push(relativePath);
  }, (relativePath) => changed.push(relativePath));
  if (gitPaths === null) addBelow(repoRoot);
  for (const file of gitPaths ?? []) {
    if (isInIgnoredDir(file)) continue;
    const absolutePath = path.join(repoRoot, file);
    const stat = statNow(absolutePath);
    if (stat === 'refused') { if (isImportableSourcePath(file)) changed.push(file); }
    else if (stat?.isDirectory()) addBelow(absolutePath); // a submodule, or a repository that Git does not track
    else if (stat?.isFile() && isImportableSourcePath(file)) changed.push(file);
  }
  return changed.sort();
}

/** A file below a directory that this user cannot enter counts as changed: nobody can tell. */
function statNow(absolutePath: string) {
  try {
    return lstatSync(absolutePath, { throwIfNoEntry: false });
  } catch {
    return 'refused' as const;
  }
}

// Only an OS refusal is a coverage gap. A file swapped for a symlink (ELOOP) or changed
// mid-scan has no error code or a hostile one, and still aborts the run.
function refusalReason(kind: string, error: unknown): string {
  const { code } = error as NodeJS.ErrnoException;
  if (code === undefined || code === 'ELOOP') throw error;
  return unreadableReason(kind, code);
}

export function readContentSample(
  fd: number,
  fileSize: number
): { content: string; hash: string; bytesRead: number } | undefined {
  const length = Math.min(fileSize, skippedFileContentSampleBytes);
  const buffer = Buffer.allocUnsafe(length);
  try {
    const bytesRead = readSync(fd, buffer, 0, length, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf8');
    return {
      content,
      hash: createHash('sha256').update(content).digest('hex'),
      bytesRead
    };
  } catch {
    return undefined;
  }
}