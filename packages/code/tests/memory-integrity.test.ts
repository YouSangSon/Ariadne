import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createBranch, mergeBranches, recall, recallSemantic, remember, trace, withAgentMemoryDb } from '../src/agent_memory.js';
import { abandonBranch, gcBranches, restoreBranch } from '../src/infrastructure/sqlite/branch-gc.js';
import { forget } from '../src/infrastructure/sqlite/local-memory.js';
import { computeEmbeddingSync } from '../src/infrastructure/models/embeddings.js';
import { persistSessionFacts } from '../src/infrastructure/sqlite/session-import.js';
import { indexProject, initProject, profileEntity } from '../src/index.js';
import { databasePath, openDatabase, type Db } from '../src/store.js';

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

const session = (branch = 'main') => ({
  sessionId: 's1', sessionEntityId: 'session:s1', agent: 'test', branch, summaryValue: { text: 'did it' }, referencedFiles: ['src/a.ts']
});

/** Runs `other` once, just before the nth BEGIN IMMEDIATE of the code under test. */
function beforeTransaction<T>(nth: number, other: () => void, callback: () => T): T {
  const original = DatabaseSync.prototype.exec;
  let seen = 0;
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql === 'BEGIN IMMEDIATE' && ++seen === nth) {
      DatabaseSync.prototype.exec = original;
      other();
    }
    return original.call(this, sql);
  };
  try { return callback(); } finally { DatabaseSync.prototype.exec = original; }
}

test('a fact remembered while a session import starts is not lost', async () => {
  const root = await makeRepo();
  // The first transaction is the schema check in openDatabase, the second is the import itself.
  beforeTransaction(2, () => write(root, (db) => remember(db, { entity: E, attribute: 'ttl', value: '60s' })), () =>
    persistSessionFacts(root, session()));
  write(root, (db) => {
    assert.deepEqual(values(db), ['60s']);
    assert.equal(recall(db, { entity: 'session:s1' }).facts.length, 2);
  });
});

test('a fact waits for a process that writes for long, and a write that cannot wait says why it failed', async () => {
  const root = await makeRepo();
  const writer = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    console.log('writing');
    setTimeout(() => db.exec('ROLLBACK'), 11_000);`, databasePath(root)], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(writer.stdout, 'data');
    assert.throws(() => openDatabase(root, { skipProjectionRepair: true }),
      /Another Parallax process is writing to \.parallax\/impact\.db.*Nothing was changed\. Run this again/);
    write(root, (db) => { remember(db, { entity: E, attribute: 'ttl', value: '60s' }); });
    write(root, (db) => assert.deepEqual(values(db), ['60s']));
  } finally {
    writer.kill();
  }
});

test('a branch used while gc-branches starts is not abandoned as stale', async () => {
  const root = await makeRepo();
  write(root, (db) => createBranch(db, { name: 'work' }));
  write(root, (db) => {
    db.exec("UPDATE branches SET created_at = '2020-01-01T00:00:00.000Z'; UPDATE transactions SET ts = '2020-01-01T00:00:00.000Z'");
    const result = beforeTransaction(1, () =>
      write(root, (other) => remember(other, { entity: E, attribute: 'ttl', value: '60s', branch: 'work' })), () => gcBranches(db, { maxAgeDays: 30 }));
    assert.equal(result.autoAbandoned, 0);
    assert.deepEqual(values(db, 'work'), ['60s']);
  });
});

test('supersede and retract follow commit order when the clock steps back', async (t) => {
  const root = await makeRepo();
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 2) });
  write(root, (db) => {
    const old = remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    t.mock.timers.setTime(Date.UTC(2030, 0, 1));
    remember(db, { entity: E, attribute: 'ttl', value: '30s', supersedesFactIds: [old.factId] });
    assert.deepEqual(values(db), ['30s']);
    t.mock.timers.setTime(Date.UTC(2029, 0, 1));
    remember(db, { entity: E, attribute: 'ttl', value: '30s', op: 'retract' });
    assert.deepEqual(values(db), []);
    assert.equal(recallSemantic(db, computeEmbeddingSync('30s'), { entity: E, currentOnly: true }).facts.length, 0);
    remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    assert.deepEqual(values(db), ['60s']);
    assert.equal(recall(db, { entity: E, k: 1 }).facts[0]?.value, '60s');
  });
});

test('transaction order survives VACUUM INTO and VACUUM', async () => {
  const root = await makeRepo();
  const order = (db: Db | DatabaseSync) => db.prepare('SELECT rowid, id FROM transactions ORDER BY rowid').all();
  write(root, (db) => {
    remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    // A gap shows whether rows are renumbered.
    db.exec("INSERT INTO transactions (id, branch_id, ts, agent) VALUES ('gap', 'br_main', 'x', 'x')");
    remember(db, { entity: E, attribute: 'ttl', value: '30s' });
    db.exec("DELETE FROM transactions WHERE id = 'gap'");
    const before = order(db);
    const copy = path.join(root, 'backup.db');
    db.prepare('VACUUM INTO ?').run(copy);
    const backup = new DatabaseSync(copy);
    try { assert.deepEqual(order(backup), before); } finally { backup.close(); }
    db.exec('VACUUM');
    assert.deepEqual(order(db), before);
  });
});

test('a branch forked today from an idle parent is not stale, and an abandoned branch refuses writes', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    db.exec("UPDATE transactions SET ts = '2020-01-01T00:00:00.000Z'");
    createBranch(db, { name: 'work' });
    assert.equal(gcBranches(db, { maxAgeDays: 30 }).autoAbandoned, 0);

    abandonBranch(db, { name: 'work' });
    const fact = { entity: E, attribute: 'ttl', value: '30s', branch: 'work' };
    assert.throws(() => remember(db, fact), /branch work is abandoned.*branch --restore work/);
    assert.throws(() => mergeBranches(db, { target: 'work', source: 'main' }), /branch --restore work/);
    restoreBranch(db, { name: 'work' });
    remember(db, fact);
    assert.deepEqual(values(db, 'work'), ['30s', '60s']);
  });
});

test('importing a session again into a collected branch says so and works after restore', async () => {
  const root = await makeRepo();
  write(root, (db) => createBranch(db, { name: 'work' }));
  assert.equal(persistSessionFacts(root, session('work')).factsWritten, 2);
  write(root, (db) => { abandonBranch(db, { name: 'work' }); gcBranches(db, {}); });
  assert.throws(() => persistSessionFacts(root, session('work')), /branch --restore work/);
  write(root, (db) => {
    restoreBranch(db, { name: 'work' });
    assert.equal(recall(db, { entity: 'session:s1', branch: 'work' }).facts.length, 2);
  });
  assert.equal(persistSessionFacts(root, session('work')).factsWritten, 0);
});

test('asserting again with evidence from a collected branch keeps the evidence in trace', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    const source = remember(db, { entity: E, attribute: 'measured', value: 'p99' });
    createBranch(db, { name: 'work' });
    const fact = { entity: E, attribute: 'ttl', value: '60s', evidenceFactIds: [source.factId] };
    remember(db, { ...fact, branch: 'work' });
    abandonBranch(db, { name: 'work' });
    gcBranches(db, {});
    const { factId } = remember(db, fact);
    remember(db, fact);
    assert.deepEqual(trace(db, { factId }).edges, [{ factId, sourceFactId: source.factId, kind: 'evidence' }]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fact_provenance').get()?.n, 2);
  });
});

test('an indexed relation first asserted on another branch is visible on main', async () => {
  const root = await makeRepo();
  await writeFile(path.join(root, 'a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'b.ts'), "import { a } from './a.js';\nexport const b = a;\n");
  const relation = { entity: 'file:b.ts', attribute: 'imports', value: 'file:a.ts' };
  write(root, (db) => {
    createBranch(db, { name: 'work' });
    remember(db, { ...relation, branch: 'work' });
  });
  await indexProject({ repoRoot: root });
  await indexProject({ repoRoot: root });
  write(root, (db) => {
    const rows = recall(db, { entity: 'file:b.ts', attribute: 'imports', currentOnly: true }).facts;
    assert.deepEqual(rows.map((row) => row.value), ['file:a.ts']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fact_reassertions').get()?.n, 1);
  });
});

test('a forgotten fact leaves no text, search row, or embedding in the database file', async () => {
  const root = await makeRepo();
  const secret = { entity: 'person:42', attribute: 'note', value: 'zanzibar quokka lives at 7 Elm Street' };
  const others = Array.from({ length: 60 }, (_, index) => ({ entity: E, attribute: 'ttl', value: `${index}s` }));
  // One connection per write, as in separate commands, so the search index merges its segments on the way.
  const [assertedId, retractedId] = [secret, { ...secret, op: 'retract' as const }].map((input) => write(root, (db) => remember(db, input).factId));
  for (const input of others) write(root, (db) => remember(db, input));
  const vector = Buffer.from(write(root, (db) => db.prepare('SELECT vector FROM fact_embeddings WHERE fact_id = ?').get(assertedId!)?.vector) as Uint8Array);
  await writeFile(path.join(root, '.parallax', 'impact.v17.db'), 'a copy from an earlier upgrade');
  await writeFile(path.join(root, '.parallax', 'notes.db'), 'not a copy');

  const planned = write(root, (db) => forget(db, { factId: assertedId!, dryRun: true }));
  assert.deepEqual(planned.factIds, [assertedId, retractedId].sort());
  assert.equal(write(root, (db) => recall(db, { entity: 'person:42' })).facts.length, 2, 'a dry run deletes nothing');

  const result = write(root, (db) => forget(db, { factId: retractedId! }));
  assert.deepEqual(result.factIds, [assertedId, retractedId].sort(), 'the retraction repeats the text, so both go');
  assert.deepEqual(result.copies, ['.parallax/impact.v17.db']);
  assert.deepEqual(result.warnings, []);

  write(root, (db) => {
    assert.deepEqual(recall(db, { entity: 'person:42' }).facts, []);
    assert.deepEqual(db.prepare("SELECT fact_id FROM search_facts_fts WHERE search_facts_fts MATCH 'zanzibar'").all(), []);
    assert.equal(recallSemantic(db, computeEmbeddingSync('x'), { k: 100 }).facts.length, others.length);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.equal(recall(db, { entity: E, k: 100 }).facts.length, others.length);
  });
  for (const suffix of ['', '-wal']) {
    if (!existsSync(databasePath(root) + suffix)) continue;
    const bytes = readFileSync(databasePath(root) + suffix);
    for (const word of ['zanzibar', 'quokka', 'person:42']) assert.equal(bytes.includes(word), false, `${word} in impact.db${suffix}`);
    assert.equal(bytes.includes(vector), false, `embedding in impact.db${suffix}`);
  }
});

test('a fact with an embedding from before schema v6 can be forgotten', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    const { factId } = remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    db.prepare('INSERT INTO embeddings (fact_id, dim768_int8) VALUES (?, ?)').run(factId, Buffer.from('old'));
    assert.deepEqual(forget(db, { factId }).factIds, [factId]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM embeddings').get()?.n, 0);
  });
});

test('forgetting a fact names the facts that depend on it', async () => {
  const root = await makeRepo();
  write(root, (db) => {
    const old = remember(db, { entity: E, attribute: 'ttl', value: '60s' });
    const target = remember(db, { entity: E, attribute: 'ttl', value: '30s', supersedesFactIds: [old.factId] });
    const summary = remember(db, { entity: E, attribute: 'reflection', value: 'ttl is 30s', evidenceFactIds: [target.factId] });
    assert.throws(() => forget(db, { factId: 'nope' }), /fact not found: nope/);
    const result = forget(db, { factId: target.factId });
    assert.deepEqual(result.derivedFactIds, [summary.factId]);
    assert.deepEqual(result.replacedFactIds, [old.factId]);
    assert.deepEqual(values(db), ['60s', 'ttl is 30s'], 'nothing else is deleted');
    assert.deepEqual(forget(db, { factId: summary.factId }).derivedFactIds, []);
  });
});

test('a relation that the index found cannot be forgotten', async () => {
  const root = await makeRepo();
  await writeFile(path.join(root, 'a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'b.ts'), "import { a } from './a.js';\nexport const b = a;\n");
  await indexProject({ repoRoot: root });
  write(root, (db) => {
    const { id } = db.prepare("SELECT id FROM facts WHERE attribute = 'imports'").get() as { id: string };
    assert.throws(() => forget(db, { factId: id }), /comes from the index/);
  });
});

test('a relation that was remembered before the index found it cannot be forgotten', async () => {
  const root = await makeRepo();
  await writeFile(path.join(root, 'a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'b.ts'), "import { a } from './a.js';\nexport const b = a;\n");
  const { factId } = write(root, (db) => remember(db, { entity: 'file:b.ts', attribute: 'imports', value: 'file:a.ts' }));
  await indexProject({ repoRoot: root });
  write(root, (db) => assert.throws(() => forget(db, { factId }), /comes from the index/));
});
