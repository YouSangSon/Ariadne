import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createBranch, mergeBranches, recall, recallSemantic, remember, trace, withAgentMemoryDb } from '../src/agent_memory.js';
import { abandonBranch, gcBranches, restoreBranch } from '../src/infrastructure/sqlite/branch-gc.js';
import { computeEmbeddingSync } from '../src/infrastructure/models/embeddings.js';
import { initProject, profileEntity } from '../src/index.js';
import type { Db } from '../src/store.js';

process.env.PARALLAX_EMBEDDING_MODEL = 'stub-sha256';

const E = 'decision:cache';

async function makeRepo(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'parallax-integrity-')));
  await initProject({ repoRoot: root });
  return root;
}

const write = <T>(root: string, callback: (db: Db) => T): T => withAgentMemoryDb(root, false, callback);
const values = (db: Db, branch = 'main') =>
  recall(db, { entity: E, branch, currentOnly: true }).facts.map((fact) => fact.value).sort();

test('asserting a retracted fact again makes it current again', async () => {
  const root = await makeRepo();
  const fact = { entity: E, attribute: 'ttl', value: '60s' };
  write(root, (db) => {
    const first = remember(db, fact);
    remember(db, { ...fact, op: 'retract' });
    assert.deepEqual(values(db), []);
    const again = remember(db, fact);
    assert.equal(again.factId, first.factId);
    assert.deepEqual(values(db), ['60s']);
    assert.equal(recallSemantic(db, computeEmbeddingSync('60s'), { entity: E, currentOnly: true }).facts.length, 1);
    assert.equal(trace(db, { factId: first.factId }).chain[0]?.txId, again.txId);
    // History is unchanged: before the second assertion the fact was retracted.
    assert.deepEqual(recall(db, { entity: E, currentOnly: true, asOfTx: first.txId }).facts.map((row) => row.value), ['60s']);
    remember(db, { ...fact, op: 'retract' });
    assert.deepEqual(values(db), []);
  });
});

test('asserting a superseded fact again makes it current again', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    const old = remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    remember(db, { entity: E, attribute: 'ttl', value: '30s', supersedesFactIds: [old.factId] });
    assert.deepEqual(values(db), ['30s']);
    remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    assert.deepEqual(values(db), ['30s', '60s']);
  });
  assert.equal((await profileEntity(root, { entity: E })).dynamicFacts.length, 2);
});

test('a value known on one branch can be remembered on another', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    createBranch(db, { name: 'work' });
    remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    assert.deepEqual(values(db, 'work'), []);
    remember(db, { entity: E, attribute: 'ttl', value: '60s', branch: 'work' });
    assert.deepEqual(values(db, 'work'), ['60s']);
    remember(db, { entity: E, attribute: 'ttl', value: '60s', op: 'retract', branch: 'work' });
    assert.deepEqual(values(db, 'work'), []);
    assert.deepEqual(values(db), ['60s']);
  });
});

test('merged facts are visible on the target and survive branch GC', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    createBranch(db, { name: 'work' });
    const fact = remember(db, { entity: E, attribute: 'owner', value: 'platform', branch: 'work' });
    assert.deepEqual(values(db), []);
    mergeBranches(db, { target: 'main', source: 'work' });
    assert.deepEqual(values(db), ['platform']);
    assert.equal(recallSemantic(db, computeEmbeddingSync('owner'), { entity: E }).facts.length, 1);
    // Unmerged work done after the merge must not leak.
    remember(db, { entity: E, attribute: 'owner', value: 'draft', branch: 'work' });
    assert.deepEqual(values(db), ['platform']);

    abandonBranch(db, { name: 'work' });
    assert.equal(gcBranches(db, { dryRun: true }).archivedTransactions, 1);
    assert.equal(gcBranches(db, {}).archivedTransactions, 1);
    assert.deepEqual(values(db), ['platform']);
    assert.equal(trace(db, { factId: fact.factId }).chain.length, 1);
    restoreBranch(db, { name: 'work' });
    assert.deepEqual(values(db, 'work'), ['draft', 'platform']);
  });
  assert.equal((await profileEntity(root, { entity: E })).dynamicFacts.length, 1);
});

test('a fork keeps the facts it started from after its parent is collected', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    createBranch(db, { name: 'a' });
    remember(db, { entity: E, attribute: 'owner', value: 'platform', branch: 'a' });
    createBranch(db, { name: 'b', from: 'a' });
    abandonBranch(db, { name: 'a' });
    gcBranches(db, {});
    assert.deepEqual(values(db, 'b'), ['platform']);
  });
});
