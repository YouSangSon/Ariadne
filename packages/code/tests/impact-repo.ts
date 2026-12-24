import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { indexProject, initProject } from '../src/index.js';

export const NODE_ARGS = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/cli.ts', import.meta.url))];
export const ENV = { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.json', import.meta.url)) };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete (ENV as NodeJS.ProcessEnv)[name];

/** A Git repository with these files in one commit, indexed. */
export async function withRepo(files: Record<string, string | Buffer>, callback: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'parallax-visibility-')));
  try {
    git(root, 'init', '-q', '-b', 'main');
    write(root, { '.gitignore': '.parallax\n', ...files });
    commit(root, 'base');
    await initProject({ repoRoot: root });
    await indexProject({ repoRoot: root });
    await callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function write(root: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
}

export function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', env: ENV });
}

export function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
}

export function cli(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [...NODE_ARGS, ...args], { cwd: root, encoding: 'utf8', env: ENV, timeout: 60_000 });
}

export const IMPORTER = "import { a } from './a.js';\nexport const b = a;\n";
