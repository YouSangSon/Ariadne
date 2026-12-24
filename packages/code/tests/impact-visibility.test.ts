import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { installParallaxGitHooks } from '../src/git_hooks.js';
import { changedFileContentHash } from '../src/infrastructure/filesystem/context-sources.js';
import { analyzeDiff, buildRepoMap, indexProject, initProject } from '../src/index.js';

const NODE_ARGS = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/cli.ts', import.meta.url))];
const ENV = { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.json', import.meta.url)) };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete (ENV as NodeJS.ProcessEnv)[name];

async function withRepo(files: Record<string, string>, callback: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'parallax-visibility-')));
  try {
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(root, '.gitignore'), '.parallax\n');
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), content);
    }
    commit(root, 'base');
    await initProject({ repoRoot: root });
    await indexProject({ repoRoot: root });
    await callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', env: ENV });
}

function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
}

function cli(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [...NODE_ARGS, ...args], { cwd: root, encoding: 'utf8', env: ENV, timeout: 60_000 });
}

const IMPORTER = "import { a } from './a.js';\nexport const b = a;\n";

test('analyze --base gates a deleted file that is still imported', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    rmSync(path.join(root, 'src/a.ts'));
    commit(root, 'delete a');
    await indexProject({ repoRoot: root });
    const run = cli(root, 'analyze', '--base', 'HEAD~1', '--fail-on', 'proven', '--json');
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.changedFiles, ['src/a.ts']);
    assert.deepEqual(report.affectedFiles.map((file: { path: string }) => file.path), ['src/b.ts']);
    assert.match(report.warnings.join('\n'), /deleted file: src\/a\.ts/);
  });
});

test('deleting a file together with its only importer is not an impact', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    rmSync(path.join(root, 'src'), { recursive: true });
    await indexProject({ repoRoot: root });
    const report = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts', 'src/b.ts'] });
    assert.deepEqual(report.affectedFiles, []);
  });
});

test('analyze --base reports the old name of a renamed file and non-ASCII names', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER, 'src/한글, 이름.ts': 'export const k = 1;\n' }, async (root) => {
    git(root, 'mv', 'src/a.ts', 'src/moved.ts');
    writeFileSync(path.join(root, 'src/한글, 이름.ts'), 'export const k = 2;\n');
    commit(root, 'rename');
    await indexProject({ repoRoot: root });
    const run = cli(root, 'analyze', '--base', 'HEAD~1', '--fail-on', 'proven', '--json');
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.changedFiles, ['src/a.ts', 'src/moved.ts', 'src/한글, 이름.ts']);
    assert.deepEqual(report.affectedFiles.map((file: { path: string }) => file.path), ['src/b.ts']);
  });
});

test('the gate fails when a changed source file is missing from the index', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n' }, async (root) => {
    writeFileSync(path.join(root, 'src/new.ts'), 'export const n = 1;\n');
    const run = cli(root, 'analyze', '--changed', 'src/new.ts', '--fail-on', 'proven');
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Impact unknown: src\/new\.ts not in the index/);
    assert.equal(cli(root, 'analyze', '--changed', 'src/new.ts', '--fail-on', 'none').status, 0);
  });
});

test('a deleted path cannot escape the repository through a symlinked directory', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n' }, async (root) => {
    const outside = mkdtempSync(path.join(tmpdir(), 'parallax-visibility-outside-'));
    symlinkSync(outside, path.join(root, 'link'));
    symlinkSync('/dev/null', path.join(outside, 'inner.ts'));
    try {
      for (const file of ['link/missing.ts', 'link/inner.ts', path.join(outside, 'inner.ts')]) {
        await assert.rejects(analyzeDiff({ repoRoot: root, changedFiles: [file] }), /outside repo root/, file);
      }
    } finally {
      rmSync(outside, { recursive: true });
    }
    await assert.rejects(analyzeDiff({ repoRoot: root, changedFiles: ['../missing.ts'] }), /outside repo root/);
  });
});

test('repo-map and context packs accept a deleted file', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    rmSync(path.join(root, 'src/a.ts'));
    await indexProject({ repoRoot: root });
    const map = await buildRepoMap({ repoRoot: root, changedFiles: ['src/a.ts'] });
    assert.deepEqual(map.affectedFiles.map((file) => file.path), ['src/b.ts']);
    assert.equal(changedFileContentHash(root, 'src/a.ts'), 'missing');
  });
});

test('the gate fails when a file that could import the change was not read', { skip: process.getuid?.() === 0 }, async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER, 'src/deep.ts': 'export const d = 1;\n' }, async (root) => {
    const gate = (failOn: string) => cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', failOn);
    rmSync(path.join(root, 'src/b.ts'));
    writeFileSync(path.join(root, 'src/deep.ts'), `import { a } from './a.js';\nexport const d = ${'['.repeat(20_000)}a${']'.repeat(20_000)};\n`);
    await indexProject({ repoRoot: root });
    const deep = gate('proven');
    assert.equal(deep.status, 1, deep.stdout + deep.stderr);
    assert.match(deep.stdout, /Impact unknown: src\/deep\.ts .*nested too deeply/);

    writeFileSync(path.join(root, 'src/deep.ts'), 'export const d = 1;\n');
    writeFileSync(path.join(root, 'src/b.ts'), IMPORTER);
    chmodSync(path.join(root, 'src/b.ts'), 0);
    await indexProject({ repoRoot: root });
    const locked = gate('proven');
    assert.equal(locked.status, 1, locked.stdout + locked.stderr);
    assert.match(locked.stdout, /Impact unknown: src\/b\.ts file could not be read/);
    const report = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts'] });
    assert.match(report.warnings!.join('\n'), /src\/b\.ts file could not be read/);
    assert.equal(gate('none').status, 0);
  });
});

test('an unread path that git ignores does not fail the gate, an untracked or tracked one does', { skip: process.getuid?.() === 0 }, async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER, 'kept/b.ts': IMPORTER, 'pgdata/x': '', 'local/x': '' }, async (root) => {
    git(root, 'rm', '-q', '--cached', 'pgdata/x', 'local/x');
    // kept/ is ignored too, but it holds a tracked file.
    writeFileSync(path.join(root, '.gitignore'), '.parallax\npgdata/\nkept/\n*.out.ts\n');
    writeFileSync(path.join(root, 'src/deep.out.ts'), `export const d = ${'['.repeat(20_000)}${']'.repeat(20_000)};\n`);
    const locked = async (name: string, status: number, expected: RegExp) => {
      const target = path.join(root, name);
      chmodSync(target, 0);
      try {
        await indexProject({ repoRoot: root });
        const run = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'heuristic');
        assert.equal(run.status, status, run.stdout + run.stderr);
        assert.match(run.stdout, expected);
      } finally {
        chmodSync(target, 0o755);
      }
    };
    rmSync(path.join(root, 'src/b.ts'));
    rmSync(path.join(root, 'kept/b.ts'));
    await locked('pgdata', 0, /Not checked: pgdata directory could not be read[^]*Not checked: src\/deep\.out\.ts .*nested too deeply/);
    await locked('local', 1, /Impact unknown: local directory could not be read/);
    await locked('kept', 1, /Impact unknown: kept directory could not be read/);
    writeFileSync(path.join(root, 'src/b.ts'), IMPORTER);
    await locked('src/b.ts', 1, /Impact unknown: src\/b\.ts file could not be read/);

    // Without git nothing is known to be ignored.
    rmSync(path.join(root, 'src/b.ts'));
    rmSync(path.join(root, '.git'), { recursive: true });
    await locked('pgdata', 1, /Impact unknown: pgdata/);
  });
});

test('a changed file in a directory the index skips is judged by its importers', async () => {
  await withRepo({ 'src/b.ts': "import { a } from '../build/a.js';\nexport const b = a;\n", 'build/a.ts': 'export const a = 1;\n', 'vendor/x.ts': 'export const x = 1;\n' }, async (root) => {
    const used = await analyzeDiff({ repoRoot: root, changedFiles: ['build/a.ts'] });
    assert.deepEqual(used.affectedFiles.map((file) => [file.path, file.confidence]), [['src/b.ts', 'proven']]);
    const unused = cli(root, 'analyze', '--changed', 'vendor/x.ts', '--fail-on', 'any');
    assert.equal(unused.status, 0, unused.stdout + unused.stderr);
    assert.match(unused.stdout, /Not checked: vendor\/x\.ts .*directory the index skips/);
  });
});

test('an unchanged file nested too deeply to parse blocks only changes it may import', async () => {
  const deep = `[${'['.repeat(20_000)}${']'.repeat(20_000)}]`;
  await withRepo({
    'src/a.ts': 'export const a = 1;\n', 'src/ab.ts': 'export const ab = 1;\n', 'lib/index.ts': 'export const l = 1;\n', 'gen/index.ts': 'export const g = 1;\n',
    'gen/deep.ts': `import { a } from '../src/a.js';\nimport { g } from './index.js';\nexport const d = ${deep};\n`
  }, async (root) => {
    const deepRow = async (file: string) =>
      (await analyzeDiff({ repoRoot: root, changedFiles: [file] })).unchecked?.map((item) => [item.path, item.blocksGate]);
    assert.deepEqual(await deepRow('src/a.ts'), [['gen/deep.ts', true]]);
    assert.deepEqual(await deepRow('src/ab.ts'), [['gen/deep.ts', false]]);
    assert.deepEqual(await deepRow('lib/index.ts'), [['gen/deep.ts', false]]);
    assert.deepEqual(await deepRow('gen/index.ts'), [['gen/deep.ts', true]]);
    writeFileSync(path.join(root, 'gen/deep.ts'), `import { l } from '../lib';\nexport const d = ${deep};\n`);
    await indexProject({ repoRoot: root });
    assert.deepEqual(await deepRow('lib/index.ts'), [['gen/deep.ts', true]]);
  });
});

test('a changed symlink that points outside the repository is judged by its importers and never read', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    const outside = path.join(root, '..', `${path.basename(root)}-outside.ts`);
    writeFileSync(outside, 'export const a = "outside-content";\n');
    try {
      rmSync(path.join(root, 'src/a.ts'));
      symlinkSync(outside, path.join(root, 'src/a.ts'));
      symlinkSync(outside, path.join(root, 'unused.ts'));
      await indexProject({ repoRoot: root });
      const run = cli(root, 'pr', 'triage', '--changed', 'src/a.ts,unused.ts', '--fail-on', 'none');
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stdout, /Not checked: unused\.ts/);
      const report = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts', 'unused.ts'] });
      assert.deepEqual(report.changedFiles, ['src/a.ts', 'unused.ts']);
      assert.deepEqual(report.affectedFiles.map((file) => file.path), ['src/b.ts']);
      assert.doesNotMatch(JSON.stringify(report), /outside-content/);
      await assert.rejects(analyzeDiff({ repoRoot: root, changedFiles: [`../${path.basename(outside)}`] }), /outside repo root/);
    } finally {
      rmSync(outside);
    }
  });
});

test('an installed hook indexes with PARALLAX_MAX_FILE_BYTES', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n' }, async (root) => {
    const hook = installHooks(root)['pre-commit']!;
    writeFileSync(path.join(root, 'src/a.ts'), `export const a = '${'y'.repeat(1_100_000)}';\n`);
    git(root, 'add', '-A');
    const run = (env: Record<string, string>) => spawnSync('sh', [hook], { cwd: root, encoding: 'utf8', env: { ...ENV, ...env } });
    const blocked = run({});
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    assert.match(blocked.stdout, /Impact unknown: src\/a\.ts .*PARALLAX_MAX_FILE_BYTES/);
    const raised = run({ PARALLAX_MAX_FILE_BYTES: '2000000' });
    assert.equal(raised.status, 0, raised.stdout + raised.stderr);
  });
});

test('an oversized source file fails the gate, an oversized lockfile only when something imports it', async () => {
  const big = 'y'.repeat(1_100_000);
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'package-lock.json': '{}\n', 'src/data.json': '{}\n' }, async (root) => {
    writeFileSync(path.join(root, 'src/a.ts'), `export const a = '${big}';\n`);
    writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ x: big }));
    await indexProject({ repoRoot: root });

    const lockfile = cli(root, 'analyze', '--changed', 'package-lock.json');
    assert.equal(lockfile.status, 0, lockfile.stdout + lockfile.stderr);
    assert.match(lockfile.stdout, /Not checked: package-lock\.json file exceeds maxFileBytes.*--max-file-bytes/);

    const source = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'proven');
    assert.equal(source.status, 1, source.stdout + source.stderr);
    assert.match(source.stdout, /Impact unknown: src\/a\.ts file exceeds maxFileBytes.*--max-file-bytes/);
    const reported = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'none');
    assert.equal(reported.status, 0, reported.stdout + reported.stderr);
    assert.match(reported.stdout, /Impact unknown: src\/a\.ts/);

    writeFileSync(path.join(root, 'src/data.json'), JSON.stringify({ x: big }));
    writeFileSync(path.join(root, 'src/b.ts'), "import data from './data.json';\nexport const b = data;\n");
    await indexProject({ repoRoot: root });
    const imported = await analyzeDiff({ repoRoot: root, changedFiles: ['src/data.json'] });
    assert.deepEqual(imported.affectedFiles.map((file) => [file.path, file.confidence]), [['src/b.ts', 'proven']]);
  });
});

test('a changed file that cannot be read fails the gate even though it was indexed', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n' }, async (root) => {
    chmodSync(path.join(root, 'src/a.ts'), 0o000);
    const run = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'proven');
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /Impact unknown: src\/a\.ts file could not be read \(EACCES\)/);
    const reported = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'none');
    assert.equal(reported.status, 0, reported.stdout + reported.stderr);
    assert.match(reported.stdout, /Impact unknown: src\/a\.ts/);
  });
});

test('a deleted file that was never indexed is gated by the imports that still point to it', async () => {
  await withRepo({
    'tsconfig.json': '{ "compilerOptions": { "paths": { "#lib/*": ["./lib/*"] } } }\n',
    'src/b.ts': IMPORTER,
    'src/c.ts': "import { b } from './b.js';\nexport const c = b;\n",
    'other/x.ts': "import { a } from './a.js';\nexport const x = a;\n",
    'src/d.ts': "import { util } from '#lib/util';\nexport const d = util;\n",
    'app/main.py': 'from pkg.gone import thing\n'
  }, async (root) => {
    const affected = async (file: string) =>
      (await analyzeDiff({ repoRoot: root, changedFiles: [file] })).affectedFiles.map((item) => [item.path, item.depth, item.confidence]);
    assert.deepEqual(await affected('src/a.ts'), [['src/b.ts', 1, 'proven'], ['src/c.ts', 2, 'proven']]);
    assert.deepEqual(await affected('lib/util.ts'), [['src/d.ts', 1, 'proven']]);
    assert.deepEqual(await affected('pkg/gone.py'), [['app/main.py', 1, 'proven']]);
    assert.equal(cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'proven').status, 1);
    assert.equal(cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'none').status, 0);

    const unused = cli(root, 'analyze', '--changed', 'src/never.ts', '--fail-on', 'proven');
    assert.equal(unused.status, 0, unused.stdout + unused.stderr);
    assert.match(unused.stdout, /Not checked: src\/never\.ts .*not checked against earlier versions/);
  });
});

test('dependents of a deleted file are followed to the full depth in the current index', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER, 'src/c.ts': "import { b } from './b.js';\nexport const c = b;\n" }, async (root) => {
    rmSync(path.join(root, 'src/a.ts'));
    await indexProject({ repoRoot: root });
    const report = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts'] });
    assert.deepEqual(report.affectedFiles.map((file) => [file.path, file.depth]), [['src/b.ts', 1], ['src/c.ts', 2]]);
  });
});

function reportText(root: string, stdout: string): string {
  const report = /^Report: (.+)$/m.exec(stdout)?.[1];
  assert.ok(report, stdout);
  return readFileSync(path.join(root, report), 'utf8').split('## Evidence')[0]!;
}

function installHooks(root: string): Record<string, string> {
  const bin = path.join(root, '.git', 'parallax');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' ${NODE_ARGS.map((arg) => `'${arg}'`).join(' ')} "$@"\n`);
  chmodSync(bin, 0o755);
  const plan = installParallaxGitHooks({ repoRoot: root, hooks: ['pre-commit', 'pre-push'], command: bin });
  return Object.fromEntries(plan.hooks.map((hook) => [hook.hook, hook.path]));
}

test('installed pre-commit hook blocks a staged deletion and sees non-ASCII names', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER, 'src/한글.ts': 'export const k = 1;\n', 'src/c.ts': "import { k } from './한글.js';\nexport const c = k;\n" }, async (root) => {
    const hook = installHooks(root)['pre-commit']!;
    git(root, 'rm', '-q', 'src/a.ts');
    const deleted = spawnSync('sh', [hook], { cwd: root, encoding: 'utf8', env: ENV });
    assert.equal(deleted.status, 1, deleted.stdout + deleted.stderr);
    assert.match(reportText(root, deleted.stdout), /src\/b\.ts/);

    git(root, 'reset', '-q', '--hard');
    writeFileSync(path.join(root, 'src/한글.ts'), 'export const k = 2;\n');
    git(root, 'add', '-A');
    const renamed = spawnSync('sh', [hook], { cwd: root, encoding: 'utf8', env: ENV });
    assert.equal(renamed.status, 1, renamed.stdout + renamed.stderr);
    assert.match(reportText(root, renamed.stdout), /src\/c\.ts/);
  });
});

test('installed pre-push hook also checks a new branch pushed with an updated one', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    const hook = installHooks(root)['pre-push']!;
    const base = git(root, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(root, 'notes.txt'), 'n\n');
    commit(root, 'notes');
    const other = git(root, 'rev-parse', 'HEAD').trim();
    git(root, 'rm', '-q', 'src/a.ts');
    commit(root, 'delete a');
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const zero = '0'.repeat(40);
    const run = spawnSync('sh', [hook], {
      cwd: root, encoding: 'utf8', env: { ...ENV, PARALLAX_BASE: base },
      input: `refs/heads/x ${other} refs/heads/x ${base}\nrefs/heads/new ${head} refs/heads/new ${zero}\n`
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(reportText(root, run.stdout), /src\/b\.ts/);
  });
});

const ZERO = '0'.repeat(40);

function push(root: string, hook: string, input: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync('sh', [hook], { cwd: root, encoding: 'utf8', input, env: { ...ENV, ...env } });
}

test('installed pre-push hook says a commit other than HEAD was not checked', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    const hook = installHooks(root)['pre-push']!;
    const base = git(root, 'rev-parse', 'HEAD').trim();
    git(root, 'switch', '-q', '-c', 'other');
    git(root, 'rm', '-q', 'src/a.ts');
    commit(root, 'delete a');
    const other = git(root, 'rev-parse', 'HEAD').trim();
    git(root, 'switch', '-q', 'main');
    writeFileSync(path.join(root, 'notes.txt'), 'n\n');
    commit(root, 'notes');
    for (const remote of [base, ZERO]) {
      const run = push(root, hook, `refs/heads/other ${other} refs/heads/other ${remote}\n`, { PARALLAX_BASE: base });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stderr, /refs\/heads\/other was not checked/);
      assert.equal(run.stdout, '');
    }
  });
});

test('installed pre-push hook finds a base from any remote-tracking branch and fails without one', async () => {
  await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': IMPORTER }, async (root) => {
    const hook = installHooks(root)['pre-push']!;
    const base = git(root, 'rev-parse', 'HEAD').trim();
    git(root, 'rm', '-q', 'src/a.ts');
    commit(root, 'delete a');
    const newBranch = `refs/heads/new ${git(root, 'rev-parse', 'HEAD').trim()} refs/heads/new ${ZERO}\n`;

    const first = push(root, hook, newBranch);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stderr, /no push base found/);

    git(root, 'update-ref', 'refs/remotes/fork/trunk', base);
    const found = push(root, hook, newBranch);
    assert.equal(found.status, 1, found.stdout + found.stderr);
    assert.match(reportText(root, found.stdout), /src\/b\.ts/);

    const unrelated = git(root, 'commit-tree', '-m', 'root', 'HEAD^{tree}').trim();
    git(root, 'update-ref', 'refs/remotes/fork/trunk', unrelated);
    const none = push(root, hook, newBranch);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /set PARALLAX_BASE.*PARALLAX_SKIP_HOOK=1/);
    assert.equal(none.stdout, '');
  });
});
