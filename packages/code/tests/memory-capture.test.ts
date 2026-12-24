import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { recallOnRepo, reembedFacts, rememberOnRepo, withAgentMemoryDb } from '../src/agent_memory.js';
import { rememberOnRepo as rememberWithPorts } from '../src/application/local-memory/operations.js';
import { redactSecretPatterns } from '../src/domain/security/redaction.js';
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

test('private keys and AWS secrets are refused in every common spelling, at any length', async () => {
  const root = await makeRepo();
  const key = ['wJalrXUtnFEMI', 'K7MDENGbPxRfiCYEXAMPLEKEY12'].join('/');
  const pem = (label: string) => `-----${'BEGIN'} ${label}-----\nMIIsecret\n-----${'END'} ${label}-----`;
  const secrets = [
    pem('ENCRYPTED PRIVATE KEY'), pem('RSA PRIVATE KEY'), pem('PGP PRIVATE KEY BLOCK'),
    `AWS_SECRET_ACCESS_KEY="${key}"`, `export AWS_SECRET_ACCESS_KEY='${key}'`, `aws_secret_access_key = ${key}`,
    `SecretAccessKey: ${key}`, JSON.stringify({ secretAccessKey: key }), `<SecretAccessKey>${key}</SecretAccessKey>`,
    JSON.stringify({ aws_secret_access_key: key }), JSON.stringify(`AWS_SECRET_ACCESS_KEY="${key}"`)
  ];
  for (const [index, secret] of secrets.entries()) {
    for (const value of [secret, `${'x '.repeat(600)}${secret}`]) {
      await rememberOnRepo(root, { entity: `e:${index}`, attribute: 'note', value });
      assert.equal((await recallOnRepo(root, { entity: `e:${index}` })).facts[0]?.value, '[REDACTED]', secret.slice(0, 40));
    }
  }
  const harmless = 'set AWS_SECRET_ACCESS_KEY in the environment; the PRIVATE KEY lives in the vault';
  await rememberOnRepo(root, { entity: E, attribute: 'note', value: harmless });
  assert.equal((await recallOnRepo(root, { entity: E })).facts[0]?.value, harmless);
});

test('redaction stays linear on 1 MB of repeated or unterminated markers', () => {
  const begin = `-----${'BEGIN'} PRIVATE KEY-----`;
  const fill = (unit: string) => unit.repeat(Math.ceil(1_000_000 / unit.length));
  const inputs = [
    begin, `${begin}\n`, `-----${'BEGIN'} `, `-----${'BEGIN'} A PRIVATE `, 'PRIVATE KEY ', '-----END ', '-', 'A ',
    'aws_secret_access_key', 'aws_secret_access_key"', 'aws_secret_access_key= ', 'secretAccessKey'
  ].flatMap((unit) => [fill(unit), `-----${'BEGIN'} ${fill(unit)}`, `${begin}${fill(unit)}`, `aws_secret_access_key${fill(unit)}`]);
  for (const space of [' ', '"', '\\', '=']) inputs.push(`aws_secret_access_key${fill(space)}`);
  const started = performance.now();
  for (const input of inputs) redactSecretPatterns(input);
  assert.ok(performance.now() - started < 30_000, `${Math.round(performance.now() - started)} ms`);

  const body = 'MIIsecret';
  const end = `-----${'END'} PRIVATE KEY-----`;
  assert.doesNotMatch(redactSecretPatterns(`${begin}\n${body}\n${begin}\n${body}\n${end}`), /MIIsecret/);
  assert.equal(redactSecretPatterns(`grep for ${begin} in the logs`), `grep for ${begin} in the logs`);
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
