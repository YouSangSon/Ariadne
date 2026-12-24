import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

export function normalizeRepoRoot(repoRoot: string): string {
  return realpathSync(path.resolve(repoRoot));
}

export function resolveInsideRoot(root: string, inputPath: string): string {
  if (!inputPath || inputPath.includes('\0')) {
    throw new Error('invalid path');
  }

  const rootReal = normalizeRepoRoot(root);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(rootReal, inputPath);
  const lexicalRelative = path.relative(rootReal, candidate);
  if (lexicalRelative !== '' && (lexicalRelative.startsWith('..') || path.isAbsolute(lexicalRelative))) {
    throw new Error(`path resolves outside repo root: ${inputPath}`);
  }
  const resolved = realpathSync(candidate);
  const relative = path.relative(rootReal, resolved);

  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    return resolved;
  }

  throw new Error(`path resolves outside repo root: ${inputPath}`);
}

export function toRelativePath(repoRoot: string, absolutePath: string): string {
  return path.relative(normalizeRepoRoot(repoRoot), realpathSync(absolutePath)).split(path.sep).join('/');
}

export function isSymlink(root: string, inputPath: string): boolean {
  try {
    return lstatSync(path.resolve(root, inputPath)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Repo-relative name of a changed file, which may no longer exist on disk. */
export function changedPathInsideRoot(root: string, inputPath: string): string {
  try {
    return deletedPathInsideRoot(root, inputPath);
  } catch (error: unknown) {
    // A changed link that leads outside keeps its own name, but none of its parents may lead outside.
    if (!isSymlink(root, inputPath)) throw error;
    const candidate = path.resolve(normalizeRepoRoot(root), inputPath);
    return path.posix.join(deletedPathInsideRoot(root, path.dirname(candidate)), path.basename(candidate));
  }
}

function deletedPathInsideRoot(root: string, inputPath: string): string {
  try {
    return toRelativePath(root, resolveInsideRoot(root, inputPath));
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    // Resolve the nearest existing directory, so a symlinked parent cannot escape the root.
    const candidate = path.resolve(normalizeRepoRoot(root), inputPath);
    return path.posix.join(deletedPathInsideRoot(root, path.dirname(candidate)), path.basename(candidate));
  }
}
export { redactSecrets } from "../../domain/security/redaction.js";
