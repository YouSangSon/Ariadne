import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { recallOnRepo, reembedFacts, rememberOnRepo, withAgentMemoryDb } from '../src/agent_memory.js';
import { rememberOnRepo as rememberWithPorts } from '../src/application/local-memory/operations.js';
import { remember as rememberRow } from '../src/infrastructure/sqlite/local-memory.js';
import { initProject } from '../src/index.js';

process.env.PARALLAX_EMBEDDING_MODEL = 'stub-sha256';

const E = 'decision:cache';

async function makeRepo(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'parallax-capture-')));
  await initProject({ repoRoot: root });
  return root;
}

function cli(root: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args], {
    cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.json', import.meta.url)), ...env }
  });
}

test('a remembered value longer than 500 characters is stored in full', async () => {
  const root = await makeRepo();
  const value = 'why we cache '.repeat(200);
  await rememberOnRepo(root, { entity: E, attribute: 'note', value });
  assert.equal((await recallOnRepo(root, { entity: E })).facts[0]?.value, value);
});

test('a secret after character 500 is still redacted', async () => {
  const root = await makeRepo();
  await rememberOnRepo(root, { entity: E, attribute: 'note', value: `${'x '.repeat(600)}sk-1234567890ABCDEFGHIJKLMNOPQ` });
  assert.equal((await recallOnRepo(root, { entity: E })).facts[0]?.value, '[REDACTED]');
});

test('remember keeps the fact when the embedding model cannot load, and reembed fills it in', async () => {
  const root = await makeRepo();
  const input = { entity: E, attribute: 'note', value: 'keep me' };
  const result = await rememberWithPorts(root, input, {
    repository: { remember: (repo: string, fact: never, embedding: never) => withAgentMemoryDb(repo, false, (db) => rememberRow(db, fact, embedding)) },
    embed: async () => { throw new Error('model offline'); }
  } as never);
  assert.match(result.warning ?? '', /model offline/);
  assert.equal((await recallOnRepo(root, { entity: E })).facts[0]?.value, 'keep me');
  assert.equal((await recallOnRepo(root, { query: 'keep me', semantic: true })).facts.length, 0);
  assert.equal((await reembedFacts(root, {})).embedded, 1);
  assert.equal((await recallOnRepo(root, { query: 'keep me', semantic: true })).facts.length, 1);
});

test('CLI remember warns on stderr when the embedding model cannot load', async () => {
  const root = await makeRepo();
  const offline = `data:text/javascript,${encodeURIComponent('globalThis.fetch=()=>Promise.reject(new Error("offline"))')}`;
  const run = cli(root, ['remember', '--entity', E, '--attribute', 'note', '--value', 'keep me'], {
    PARALLAX_EMBEDDING_MODEL: 'example/does-not-exist', NODE_OPTIONS: `--import=${offline}`
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /Warning: saved without an embedding/);
  assert.ok(JSON.parse(run.stdout).factId);
  assert.equal((await recallOnRepo(root, { entity: E })).facts[0]?.value, 'keep me');
});

test('CLI remember rejects an unknown --op instead of asserting', async () => {
  const root = await makeRepo();
  const run = cli(root, ['remember', '--entity', E, '--attribute', 'note', '--value', 'x', '--op', 'retrct']);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /invalid --op: retrct/);
  assert.equal((await recallOnRepo(root, { entity: E })).facts.length, 0);
});
