import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { recall, remember, trace, withAgentMemoryDb } from '../src/agent_memory.js';
import { analyzeDiff, indexProject, initProject } from '../src/index.js';
import { databasePath } from '../src/store.js';

process.env.PARALLAX_EMBEDDING_MODEL = 'stub-sha256';

const FILES = {
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': "import { a } from './a.js';\nexport const b = a;\n",
  'src/c.ts': "import { b } from './b.js';\nexport const c = b;\n",
  'src/other.ts': 'export const other = 1;\n',
  'contracts/openapi.yaml': 'openapi: 3.0.0\ninfo: { title: api, version: 1.0.0 }\npaths:\n  /users:\n    get:\n      responses: {}\n'
};

async function withIndexedRepo(callback: (root: string, write: (name: string, content: string) => void) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'parallax-retention-')));
  const write = (name: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  };
  try {
    for (const [name, content] of Object.entries(FILES)) write(name, content);
    await initProject({ repoRoot: root });
    await indexProject({ repoRoot: root });
    await callback(root, write);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function rowCounts(root: string): Record<string, number> {
  const db = new DatabaseSync(databasePath(root), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'vec_%'").all();
    return Object.fromEntries(tables.map(({ name }) => [String(name), Number(db.prepare(`SELECT count(*) AS n FROM "${name}"`).get()?.n)]));
  } finally {
    db.close();
  }
}

test('ten index runs of the same project leave only a few rows about each run', async () => {
  await withIndexedRepo(async (root, write) => {
    // Every run moves the import to another line, so its evidence changes too.
    const change = async (lines: number) => {
      write('src/b.ts', '\n'.repeat(lines) + FILES['src/b.ts']);
      assert.equal((await indexProject({ repoRoot: root })).mode, 'full');
    };
    await change(1);
    const before = rowCounts(root);
    assert.ok(before.contract_versions && before.relation_evidence && before.symbols && before.edges);
    for (let run = 2; run <= 11; run += 1) await change(run);
    const after = rowCounts(root);
    const grown = Object.fromEntries(Object.keys(after).filter((table) => after[table] !== before[table]).map((table) => [table, after[table]! - before[table]!]));
    const adapters = grown.adapter_runs ?? 0;
    assert.ok(adapters > 0 && adapters <= 40, `adapter runs: ${adapters}`);
    assert.deepEqual(grown, { index_runs: 10, adapter_runs: adapters, transactions: 10, transaction_parents: 10 });

    const unchanged = await indexProject({ repoRoot: root });
    assert.equal(unchanged.mode, 'incremental');
    const afterUnchanged = rowCounts(root);
    for (const table of ['entity_versions', 'index_coverage', 'contract_versions', 'relations', 'relation_evidence']) {
      assert.equal(afterUnchanged[table], after[table], table);
    }
  });
});

test('a file deleted several runs ago is still analysed', async () => {
  await withIndexedRepo(async (root, write) => {
    write('src/late.ts', "import { other } from './other.js';\nexport const late = other;\n");
    await indexProject({ repoRoot: root });
    rmSync(path.join(root, 'src/a.ts'));
    await indexProject({ repoRoot: root });
    write('src/b.ts', `// moved\n${FILES['src/b.ts']}`);
    await indexProject({ repoRoot: root });
    rmSync(path.join(root, 'src/other.ts'));
    for (let run = 0; run < 4; run += 1) {
      write('src/c.ts', `// ${run}\n${FILES['src/c.ts']}`);
      await indexProject({ repoRoot: root });
    }

    assert.equal(rowCounts(root).contract_versions, 1, 'a kept run does not keep versions of contracts that still exist');

    const first = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts'] });
    assert.deepEqual(first.affectedFiles.map((file) => [file.path, file.confidence, file.depth]), [['src/b.ts', 'proven', 1], ['src/c.ts', 'proven', 2]]);
    assert.ok(first.evidence.some((item) => item.file === 'src/b.ts' && item.snippet.includes("import { a } from './a.js'")));
    const second = await analyzeDiff({ repoRoot: root, changedFiles: ['src/other.ts'] });
    assert.deepEqual(second.affectedFiles.map((file) => file.path), ['src/late.ts']);

    // Once both files are back, no old run is needed any more.
    write('src/a.ts', FILES['src/a.ts']);
    write('src/other.ts', FILES['src/other.ts']);
    const { indexRunId } = await indexProject({ repoRoot: root });
    const back = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts'] });
    assert.deepEqual(back.affectedFiles.map((file) => file.path), ['src/b.ts', 'src/c.ts']);
    const db = new DatabaseSync(databasePath(root), { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT DISTINCT index_run_id AS run FROM relations').all().map((row) => row.run), [indexRunId]);
    } finally {
      db.close();
    }
  });
});

test('remembered facts keep evidence that comes from an old index run', async () => {
  await withIndexedRepo(async (root, write) => {
    const memory = withAgentMemoryDb(root, false, (db) => {
      const snippet = recall(db, { entity: 'file:src/b.ts', attribute: 'evidence_snippet' }).facts.find((fact) => String(fact.value).includes('a.js'));
      assert.ok(snippet);
      return { ...remember(db, { entity: 'decision:a', attribute: 'reason', value: 'b needs a', evidenceFactIds: [snippet.id] }), snippetId: snippet.id };
    });
    // The import, its relation and its evidence leave the project.
    write('src/b.ts', 'export const b = 1;\n');
    for (let run = 0; run < 10; run += 1) {
      write('src/a.ts', `export const a = ${run};\n`);
      await indexProject({ repoRoot: root });
    }
    withAgentMemoryDb(root, true, (db) => {
      assert.deepEqual(recall(db, { entity: 'decision:a' }).facts.map((fact) => fact.id), [memory.factId]);
      const { chain, edges } = trace(db, { factId: memory.factId });
      assert.deepEqual(edges.map((edge) => [edge.sourceFactId, edge.kind]), [[memory.snippetId, 'evidence']]);
      assert.equal(chain.find((fact) => fact.id === memory.snippetId)?.value, "import { a } from './a.js';");
      const before = recall(db, { entity: 'file:src/b.ts', attribute: 'imports', asOfTx: memory.txId }).facts;
      assert.deepEqual(before.map((fact) => fact.value), ['file:src/a.ts']);
    });
  });
});

test('replacing a relation finds its evidence with an index', async () => {
  await withIndexedRepo(async (root) => {
    const db = new DatabaseSync(databasePath(root), { readOnly: true });
    try {
      // SQLite runs this lookup for the foreign key of every relation that a run replaces.
      const plan = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM relation_evidence WHERE relation_id = ?').all('x').map((row) => row.detail).join('\n');
      assert.match(plan, /SEARCH relation_evidence USING (COVERING )?INDEX/);
    } finally {
      db.close();
    }
  });
});

test('an index run costs the same however much agents remembered before', async () => {
  await withIndexedRepo(async (root, write) => {
    for (let n = 0; n < 60; n += 1) write(`src/many${n}.ts`, `import { a } from './a.js';\nimport { b } from './b.js';\nexport const m${n} = a + b;\n`);
    // CPU time, because other processes on the machine change the wall time.
    const cost = async () => {
      write('src/other.ts', `export const other = ${Math.random()};\n`);
      const start = process.cpuUsage();
      await indexProject({ repoRoot: root });
      return process.cpuUsage(start).user / 1000;
    };
    await cost();
    const before = await cost();
    const db = new DatabaseSync(databasePath(root));
    try {
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
        INSERT INTO transactions (id, branch_id, ts, agent) SELECT 'tx' || i, 'br_main', '2026-01-01T00:00:00.000Z', 'agent' FROM n`);
    } finally {
      db.close();
    }
    const after = await cost();
    assert.ok(after < before + 1500, `${before.toFixed(0)} ms of CPU before, ${after.toFixed(0)} ms with 50,000 more memory transactions`);
  });
});
