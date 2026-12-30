import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const cli = path.resolve('src/cli.ts');

function runCli(repoRoot: string, args: string[]) {
  return spawnSync(process.execPath, ['--import', require.resolve('tsx'), cli, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    // Each invocation includes a cold TypeScript loader and CLI startup.
    timeout: 30_000,
    env: { ...process.env, PARALLAX_EMBEDDING_MODEL: 'stub-sha256' }
  });
}

test('CLI help exits before command side effects', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-help-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  await writeFile(path.join(repoRoot, 'sentinel.txt'), 'unchanged\n');

  const cases = [
    [], ['--help'], ['-h'], ['index', '--help'], ['index', '-h'], ['init', '-h'],
    ['ui', '--help'], ['workspace', '--help'], ['workspace', 'init', '--help'],
    ['workspace', 'init', '-h'], ['install-agent', '--help'], ['install-hook', '-h'],
    ['scip', 'export', '--help'], ['pr', 'triage', '-h'], ['graph', 'export', '--help'],
    ['mcp', 'serve', '--help'], ['analyze', '--changed', 'sentinel.txt', '--help'], ['analyze', '-h'],
    ['index', '--max-file-bytes', '10', '--help'], ['install-agent', '--config', 'x.json', '-h'],
    ['remember', '--entity', 'e', '--attribute', 'a', '--value', 'v', '--help'], ['gc-branches', '--dry-run', '-h']
  ];
  for (const args of cases) {
    const result = runCli(repoRoot, args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}; error=${(result.error as NodeJS.ErrnoException | undefined)?.code}: ${result.error?.message}; signal=${result.signal}`);
    assert.match(result.stdout, /Commands:\n/, args.join(' '));
    assert.deepEqual(await readdir(repoRoot), ['sentinel.txt'], args.join(' '));
    assert.equal(await readFile(path.join(repoRoot, 'sentinel.txt'), 'utf8'), 'unchanged\n');
  }
});

test('CLI --version prints the package version and nothing else', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-version-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const result = runCli(repoRoot, ['--version']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), JSON.parse(await readFile(path.resolve('package.json'), 'utf8')).version);
  assert.deepEqual(await readdir(repoRoot), []);
});

test('CLI words after -- are never read as a help request', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-help-end-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const result = runCli(repoRoot, ['analyze', '--', '--help']);
  assert.equal(result.status, 2);
  assert.doesNotMatch(result.stdout, /Commands:/);
});

test('a changed file named like a help flag does not turn the gate green', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-help-gate-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  for (const files of [['-h', 'a.ts'], ['a.ts', '--help']]) {
    const result = runCli(repoRoot, ['analyze', '--fail-on', 'proven', ...files]);
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /after --/);
  }
});

test('forget refuses words it does not know before it deletes anything', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-forget-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  assert.equal(runCli(repoRoot, ['init']).status, 0);
  const [a, b] = ['aa', 'bb'].map((value) =>
    JSON.parse(runCli(repoRoot, ['remember', '--entity', 'e', '--attribute', 'x', '--value', value]).stdout).factId as string) as [string, string];
  for (const args of [['--fact-id', a, '--dryrun'], ['--fact-id', a, '--fact-id', b], ['--fact-id', a, b], ['--fact-id'], []]) {
    const result = runCli(repoRoot, ['forget', ...args]);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}`);
  }
  assert.equal(JSON.parse(runCli(repoRoot, ['recall', '--entity', 'e']).stdout).facts.length, 2);
  assert.equal(runCli(repoRoot, ['forget', '--fact-id', a, '--dry-run']).status, 0);
  assert.equal(runCli(repoRoot, ['forget', '--fact-id', a]).status, 0);
  const again = runCli(repoRoot, ['forget', '--fact-id', a]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /VACUUM/); // an interrupted run can have deleted the fact but not its old copies
});

test('forget does not report success while the text can still be in the file', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-forget-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  assert.equal(runCli(repoRoot, ['init']).status, 0);
  const { factId } = JSON.parse(runCli(repoRoot, ['remember', '--entity', 'e', '--attribute', 'x', '--value', 'v']).stdout);
  const reader = new DatabaseSync(path.join(repoRoot, '.parallax/impact.db'));
  t.after(() => reader.close());
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM facts').get();
  const result = runCli(repoRoot, ['forget', '--fact-id', factId]);
  assert.match(result.stderr, /another process is using/);
  assert.deepEqual(JSON.parse(result.stdout).factIds, [factId]);
  assert.equal(result.status, 1);
});

test('CLI help-looking option values remain data or validation errors', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-help-values-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const init = runCli(repoRoot, ['init']);
  assert.equal(init.status, 0, `${init.stderr}; error=${(init.error as NodeJS.ErrnoException | undefined)?.code}: ${init.error?.message}; signal=${init.signal}`);

  const remember = runCli(repoRoot, [
    'remember', '--entity', 'file:example.ts', '--attribute', 'flag', '--value', '-h',
    '--agent', '--help'
  ]);
  assert.equal(remember.status, 0, remember.stderr);
  assert.equal(typeof JSON.parse(remember.stdout).factId, 'string');

  const recall = runCli(repoRoot, ['recall', '--entity', 'file:example.ts']);
  assert.equal(recall.status, 0, recall.stderr);
  assert.equal(JSON.parse(recall.stdout).facts[0].value, '-h');

  const query = runCli(repoRoot, ['recall', '--query', '--help']);
  assert.equal(query.status, 0, query.stderr);
  assert.ok(Array.isArray(JSON.parse(query.stdout).facts));

  const invalid = runCli(repoRoot, [
    'remember', '--entity', 'file:example.ts', '--attribute', 'flag', '--value', '--help'
  ]);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /missing value for --value/);

  for (const [args, message] of [
    [['workspace', '--name', '--help'], /workspace requires/],
    [['scip', '--file', '-h'], /scip requires/],
    [['workspace', 'init', '--name', '--service', '--help'], /missing value for --name/],
    [['scip', 'import', '--file', '--help'], /missing value for --file/],
    [['index', '--max-file-bytes', '--help'], /--max-file-bytes must be a non-negative integer/]
  ] as const) {
    const result = runCli(repoRoot, [...args]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
  }
});

test('CLI forget deletes a remembered fact, and its dry run does not write', async (t) => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'parallax-cli-forget-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const json = (args: string[]) => {
    const result = runCli(repoRoot, args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(runCli(repoRoot, ['init']).status, 0);
  const { factId } = json(['remember', '--entity', 'e:1', '--attribute', 'note', '--value', 'gone soon']);
  const database = path.join(repoRoot, '.parallax', 'impact.db');
  const before = await readFile(database);

  assert.deepEqual(json(['forget', '--fact-id', factId, '--dry-run']).factIds, [factId]);
  assert.deepEqual(await readFile(database), before);
  assert.equal(json(['recall', '--entity', 'e:1']).facts.length, 1);

  assert.deepEqual(json(['forget', '--fact-id', factId]).factIds, [factId]);
  assert.deepEqual(json(['recall', '--entity', 'e:1']).facts, []);

  const again = runCli(repoRoot, ['forget', '--fact-id', factId]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /fact not found/);
});
