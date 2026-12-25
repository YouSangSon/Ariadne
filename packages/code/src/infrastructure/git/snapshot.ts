import { execFileSync } from "node:child_process";
import { DATA_DIR } from "../../domain/branding.js";
import type { GitSnapshot } from "../../domain/indexing/git-snapshot.js";

const emptySnapshot: GitSnapshot = {
  commitSha: null,
  branchName: null,
  isDirty: false
};

export function readGitSnapshot(repoRoot: string): GitSnapshot {
  try {
    const inside = git(repoRoot, ['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') return emptySnapshot;

    const commitSha = readCommitSha(repoRoot);
    const branchName = readBranchName(repoRoot);
    const isDirty = readDirtyState(repoRoot);
    return { commitSha, branchName, isDirty };
  } catch {
    return emptySnapshot;
  }
}

export function readTrackedGitPaths(repoRoot: string): Set<string> | null {
  try {
    const paths = gitRaw(repoRoot, ['ls-files', '-z'])
      .split('\0')
      .filter((filePath) => filePath.length > 0)
      .map((filePath) => filePath.replaceAll('\\', '/'));
    return new Set(paths);
  } catch {
    return null;
  }
}

export function readIgnoredGitPaths(repoRoot: string): Set<string> | null {
  try {
    const paths = gitRaw(repoRoot, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])
      .split('\0')
      .filter((filePath) => filePath.length > 0)
      .map((filePath) => filePath.replaceAll('\\', '/'));
    return new Set(paths);
  } catch {
    return null;
  }
}

/** Which of these paths git ignores. Tracked files, and directories that hold one, are never ignored. */
export function gitIgnoredPaths(repoRoot: string, paths: readonly string[]): Set<string> {
  try {
    return new Set(gitRaw(repoRoot, ['check-ignore', '-z', '--stdin'], paths.join('\0')).split('\0').filter(Boolean));
  } catch {
    return new Set(); // Exit 1 means none is ignored; after any other failure none is known to be.
  }
}

/** Files that differ from this commit or that Git does not track, or null when Git cannot tell. */
export function pathsChangedSinceCommit(repoRoot: string, commitSha: string): string[] | null {
  if (!/^[0-9a-f]{40,64}$/.test(commitSha)) return null; // It comes from the database file, and Git must not read it as an option.
  try {
    const changed = gitRaw(repoRoot, ['diff', '--name-only', '-z', '--no-renames', '--relative', '--ignore-submodules=none', commitSha, '--']);
    const untracked = gitRaw(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
    return `${changed}${untracked}`.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

function readCommitSha(repoRoot: string): string | null {
  try {
    return git(repoRoot, ['rev-parse', 'HEAD']) || null;
  } catch {
    return null;
  }
}

function readBranchName(repoRoot: string): string | null {
  try {
    return git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || null;
  } catch {
    try {
      const name = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
      return name && name !== 'HEAD' ? name : null;
    } catch {
      return null;
    }
  }
}

function readDirtyState(repoRoot: string): boolean {
  const status = gitRaw(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  return statusRecords(status).some((paths) =>
    paths.some((filePath) => !isImpactTracePath(filePath))
  );
}

function statusRecords(status: string): string[][] {
  const parts = status.split('\0');
  const records: string[][] = [];
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (!entry) continue;
    const statusCode = entry.slice(0, 2);
    const payload = entry.slice(3);
    if (!payload) continue;
    if (statusCode.includes('R') || statusCode.includes('C')) {
      const otherPath = parts[index + 1];
      if (otherPath) index++;
      records.push(otherPath ? [payload, otherPath] : [payload]);
    } else {
      records.push([payload]);
    }
  }
  return records;
}

function isImpactTracePath(filePath: string): boolean {
  const normalized = filePath.replace(/^"|"$/g, '').replaceAll('\\', '/');
  return (
    normalized === DATA_DIR ||
    normalized.startsWith(`${DATA_DIR}/`)
  );
}

function git(repoRoot: string, args: string[]): string {
  return gitRaw(repoRoot, args).trim();
}

function gitRaw(repoRoot: string, args: string[], input = ''): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore']
  });
}
export type { GitSnapshot } from "../../domain/indexing/git-snapshot.js";
