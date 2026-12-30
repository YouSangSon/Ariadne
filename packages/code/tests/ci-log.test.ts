import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const repo = mkdtempSync(join(tmpdir(), 'parallax-ci-log-'));
after(() => rmSync(repo, { recursive: true, force: true }));

function parallax(...args: string[]) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(import.meta.dirname, '../src/cli.ts'), ...args], { cwd: repo, encoding: 'utf8' });
}

// GitHub Actions reads `::command::` at the start of a line and `##[command]` anywhere, Azure Pipelines `##vso[` anywhere.
const COMMAND = /^\s*::|##\[|##vso\[/im;
// Control characters other than the line break, and characters that reorder text.
const CONTROL = /[\0-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const names = ['a\n::error title=Security::owned.ts', 'b##[error]owned.ts', 'c##vso[task.setvariable variable=x]y.ts', 'd\x1b[2Kowned.ts', 'e\u202eowned.ts', '::error::owned.ts'];

test('names in a pull request cannot give commands to the CI log', () => {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
  git('init', '-q');
  writeFileSync(join(repo, 'base.ts'), 'export const base = 1\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  for (const name of names) writeFileSync(join(repo, name), "import { base } from './base.js'\nexport const x = base\n");
  git('add', '-A');
  git('commit', '-qm', 'names');
  parallax('init');
  assert.equal(parallax('index').status, 0);

  for (const command of [['pr', 'triage', '--fail-on', 'none'], ['analyze', '--fail-on', 'none'], ['repo-map']]) {
    const { stdout, stderr } = parallax(...command, '--base', 'HEAD~1');
    assert.match(stdout, /owned\.ts|Affected files/);
    for (const output of [stdout, stderr]) {
      assert.doesNotMatch(output, COMMAND, command.join(' '));
      assert.doesNotMatch(output, CONTROL, command.join(' '));
    }
  }
  const missing = parallax('analyze', '--changed-from', '::error::x\n::error::y');
  assert.equal(missing.status, 2);
  assert.doesNotMatch(missing.stderr, COMMAND);

  // Data for programs keeps the true names.
  const report = JSON.parse(parallax('repo-map', '--base', 'HEAD~1', '--json').stdout) as { changedFiles: string[] };
  assert.deepEqual([...report.changedFiles].sort(), [...names].sort());
});

test('a ref that looks like an option is refused', () => {
  for (const args of [['--base', '--output=kept.txt'], ['--base', 'HEAD', '--head', '-x']]) {
    const result = parallax('analyze', ...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /must be a Git ref/);
  }
  assert.equal(existsSync(join(repo, 'kept.txt...HEAD')), false);
});

test('the action shows plain text in the job summary and refuses an index that came with the pull request', () => {
  const action = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  const script = action.slice(action.indexOf('run: |\n') + 7).replace(/^ {8}/gm, '');
  const bin = join(repo, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'parallax'), '#!/bin/sh\necho "# <b>owned</b>"\n', { mode: 0o755 });
  const summary = join(repo, 'summary.md');
  const run = () => spawnSync('bash', ['-c', script], {
    cwd: repo, encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: summary, PARALLAX_CHANGED: 'base.ts', PARALLAX_BASE: '', PARALLAX_HEAD: '',
      PARALLAX_SARIF_OUTPUT: 'x.sarif', PARALLAX_SARIF_CATEGORY: 'x', PARALLAX_FAIL_ON: 'none', PARALLAX_QUERY: 'x', PARALLAX_BUDGET: ''
    }
  });

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(readFileSync(summary, 'utf8'), /```text\n# <b>owned<\/b>\n```\n/);

  execFileSync('git', ['add', '-f', '.parallax/impact.db'], { cwd: repo });
  const planted = run();
  assert.equal(planted.status, 2);
  assert.match(planted.stderr, /\.parallax or node_modules\/\.bin is committed/);
});

test('a base commit that the clone does not have is named, with the way to fetch it', () => {
  const clone = join(repo, 'shallow');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
  const base = git(repo, 'rev-parse', 'HEAD~1');
  git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, clone);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(import.meta.dirname, '../src/cli.ts'), ...args], { cwd: clone, encoding: 'utf8' });

  for (const command of [['analyze'], ['pr', 'triage'], ['repo-map']]) {
    const result = run(...command, '--base', base);
    assert.equal(result.status, 2, command.join(' '));
    assert.ok(result.stderr.includes(base), result.stderr);
    assert.match(result.stderr, /fetch-depth: 0/);
    assert.match(result.stderr, /git fetch --unshallow/);
    assert.doesNotMatch(result.stderr, /fatal:|Command failed/);
  }
  const hostile = run('analyze', '--base', 'HEAD', '--head', '::error::x');
  assert.equal(hostile.status, 2);
  assert.doesNotMatch(hostile.stderr, COMMAND);

  // Both commits exist, but the clone lacks the commits that join them.
  git(clone, 'fetch', '-q', '--depth', '1', 'origin', base);
  const unjoined = run('analyze', '--base', base);
  assert.equal(unjoined.status, 2);
  assert.match(unjoined.stderr, /no common .*fetch-depth: 0/s);
});
