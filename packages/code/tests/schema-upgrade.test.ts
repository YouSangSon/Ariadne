import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';

import { recall, withAgentMemoryDb } from '../src/agent_memory.js';
import { ensureRepo, openDatabase } from '../src/store.js';
import type { Db } from '../src/store.js';

// Written by the v17 build: `ttl` 60s -> 30s -> 60s again, `owner` merged from an
// abandoned and collected branch, `idea` on an abandoned branch that was never merged.
const V17_FIXTURE = new URL('./fixtures/parallax-schema-v17.db.gz', import.meta.url);

function withRepo(callback: (root: string, dbPath: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'parallax-upgrade-')));
  try {
    mkdirSync(path.join(root, '.parallax'));
    callback(root, path.join(root, '.parallax', 'impact.db'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function withV17(callback: (root: string, dbPath: string) => void): void {
  withRepo((root, dbPath) => {
    writeFileSync(dbPath, gunzipSync(readFileSync(V17_FIXTURE)));
    raw(dbPath, (db) => db.prepare('UPDATE repos SET root = ?').run(root));
    callback(root, dbPath);
  });
}

function raw<T>(dbPath: string, callback: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try { return callback(db); } finally { db.close(); }
}

function rows(db: Db): Record<string, unknown[]> {
  return Object.fromEntries(
    ['repos', 'index_runs', 'entities', 'relations', 'relation_evidence', 'branches', 'transaction_parents', 'facts', 'fact_provenance', 'fact_embeddings', 'reflections']
      .map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()])
  );
}

const copies = (dbPath: string) => readdirSync(path.dirname(dbPath)).filter((name) => /^impact\.v/.test(name)).sort();
const schemaVersion = (dbPath: string) => raw(dbPath, (db) => db.prepare('SELECT max(version) AS v FROM schema_versions').get()?.v);

const current = (root: string, branch = 'main') => withAgentMemoryDb(root, true, (db) =>
  recall(db, { entity: 'decision:cache', branch, currentOnly: true }).facts.map((fact) => `${fact.attribute}=${fact.value}`).sort());

test('upgrading a v17 database keeps every row and restores hidden memory', () => {
  withV17((root, dbPath) => {
    const before = raw(dbPath, rows);
    openDatabase(root).close();
    openDatabase(root).close();
    raw(dbPath, (db) => {
      assert.deepEqual(rows(db), before);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.equal(db.prepare('SELECT max(version) AS v FROM schema_versions').get()?.v, 19);
      for (const [table, id] of [['entities', 'entity_id'], ['relation_evidence', 'evidence_id'], ['facts', 'fact_id']]) {
        const fts = db.prepare(`SELECT rowid, ${id} AS id FROM search_${table}_fts ORDER BY rowid`).all();
        assert.ok(fts.length > 0);
        assert.deepEqual(fts, db.prepare(`SELECT rowid, id FROM ${table} ORDER BY rowid`).all());
      }
    });
    assert.deepEqual(current(root), ['owner=platform team', 'ttl=60s']);
  });
});

test('an upgrade first keeps a copy of the database as it was', (t) => {
  withV17((root, dbPath) => {
    chmodSync(dbPath, 0o600);
    const before = raw(dbPath, rows);
    const remembered = current(root);
    const notices = t.mock.method(console, 'error', () => {}).mock;
    openDatabase(root).close();
    openDatabase(root).close();
    assert.deepEqual(copies(dbPath), ['impact.v17.db'], 'only the upgrade makes a copy');
    assert.equal(notices.calls.length, 1);
    assert.match(String(notices.calls[0]?.arguments[0]), /schema v17 to v\d+\b.*\.parallax\/impact\.v17\.db/s);

    const copy = path.join(root, '.parallax', 'impact.v17.db');
    assert.equal(statSync(copy).mode & 0o777, 0o600, 'the copy is as private as the database');
    assert.equal(schemaVersion(copy), 17);
    raw(copy, (db) => {
      assert.deepEqual(rows(db), before);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    });
    copyFileSync(copy, dbPath);
    assert.deepEqual(current(root), remembered, 'an older build can go on with the copy');
  });
  withRepo((root, dbPath) => {
    openDatabase(root).close();
    assert.deepEqual(copies(dbPath), [], 'a new database has nothing to copy');
  });
});

test('a later upgrade from the same version does not touch the earlier copy', () => {
  withV17((root, dbPath) => {
    const earlier = path.join(root, '.parallax', 'impact.v17.db');
    writeFileSync(earlier, 'an earlier copy with other facts');
    openDatabase(root).close();
    assert.equal(readFileSync(earlier, 'utf8'), 'an earlier copy with other facts');
    assert.deepEqual(copies(dbPath), ['impact.v17.2.db', 'impact.v17.db']);
    assert.equal(schemaVersion(path.join(root, '.parallax', 'impact.v17.2.db')), 17);
  });
});

test('without a complete copy the upgrade does not start', () => {
  withV17((root, dbPath) => {
    const before = raw(dbPath, rows);
    const obstacle = path.join(root, '.parallax', 'impact.v17.db.partial');
    mkdirSync(obstacle);
    assert.throws(() => openDatabase(root), /impact\.v17\.db.*Nothing was changed/s);
    assert.equal(schemaVersion(dbPath), 17);
    assert.deepEqual(raw(dbPath, rows), before);
    assert.deepEqual(current(root), ['ttl=60s'], 'reading needs no upgrade');

    rmSync(obstacle, { recursive: true });
    writeFileSync(obstacle, 'left by a process that was killed while it copied');
    writeFileSync(`${obstacle}-journal`, 'left as well');
    openDatabase(root).close();
    assert.deepEqual(copies(dbPath), ['impact.v17.db']);
    assert.equal(schemaVersion(path.join(root, '.parallax', 'impact.v17.db')), 17);
  });
});

test('a v17 database stays readable without being upgraded', () => {
  withV17((root, dbPath) => {
    // `owner` was hidden by the old branch GC and returns with the first write.
    assert.deepEqual(current(root), ['ttl=60s']);
    assert.equal(raw(dbPath, (db) => db.prepare('SELECT max(version) AS v FROM schema_versions').get()?.v), 17);
  });
});

// The v17 session import could move the head past concurrent remembers, whose last transaction then had no child.
function strandFact(dbPath: string): void {
  raw(dbPath, (db) => db.exec(`
    CREATE TEMP TABLE old AS SELECT b.id AS branch, b.head_tx_id AS head FROM branches b WHERE b.name = 'main';
    INSERT INTO transactions (id, parent_tx_id, branch_id, ts, agent)
      SELECT value ->> 0, coalesce(value ->> 1, old.head), old.branch, '2026-01-01T00:00:00.000Z', 'test'
      FROM json_each('[["tx:raced", null], ["tx:next", "tx:raced"], ["tx:import", null], ["tx:later", "tx:import"]]'), old;
    INSERT INTO transaction_parents (tx_id, parent_tx_id) SELECT id, parent_tx_id FROM transactions WHERE id LIKE 'tx:%';
    INSERT INTO branches (id, name, head_tx_id, created_at) VALUES ('br_fork', 'fork', 'tx:import', '2026-01-01T00:00:00.000Z');
    UPDATE branches SET head_tx_id = 'tx:later' WHERE name = 'main';
    INSERT INTO attribute_defs (name, value_type, is_code_relation, description) VALUES ('raced', 'json', 0, '');
    INSERT INTO facts (id, entity_id, attribute, value_blob, op, tx_id, redacted)
      VALUES ('fact:lost', 'decision:cache', 'raced', '"kept"', 'assert', 'tx:raced', 0);
  `));
}

test('a v17 fact stranded outside the branch head stays visible, read-only and upgraded', () => {
  withV17((root, dbPath) => {
    strandFact(dbPath);
    assert.deepEqual(current(root), ['raced=kept', 'ttl=60s']);
    // Forked after the import and before the upgrade, so it needs the link at the import, not at the head.
    assert.deepEqual(current(root, 'fork'), ['raced=kept', 'ttl=60s']);
    assert.equal(raw(dbPath, (db) => db.prepare('SELECT max(version) AS v FROM schema_versions').get()?.v), 17);
    openDatabase(root).close();
    assert.deepEqual(current(root), ['owner=platform team', 'raced=kept', 'ttl=60s']);
    assert.deepEqual(current(root, 'fork'), ['owner=platform team', 'raced=kept', 'ttl=60s']);
    const parents = () => raw(dbPath, (db) => db.prepare('SELECT * FROM transaction_parents ORDER BY 1, 2').all());
    const linked = parents();
    assert.deepEqual(linked.filter((row) => row.parent_tx_id === 'tx:next').map((row) => row.tx_id), ['tx:import']);
    openDatabase(root).close();
    assert.deepEqual(parents(), linked);
  });
});

test('an upgrade that fails part-way leaves the database as it was', () => {
  withV17((root, dbPath) => {
    const snapshot = () => raw(dbPath, (db) => [
      rows(db),
      db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
      db.prepare('SELECT version FROM schema_versions ORDER BY version').all()
    ]);
    raw(dbPath, (db) => db.exec(`
      ALTER TABLE index_runs DROP COLUMN input_snapshot_hash;
      DELETE FROM schema_versions WHERE version = 17;
      CREATE TRIGGER crash BEFORE INSERT ON schema_versions WHEN NEW.version = 17
      BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;
    `));
    const before = snapshot();
    assert.throws(() => openDatabase(root), /simulated crash/);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(copies(dbPath), [], 'the copy of an unchanged database is not kept');

    raw(dbPath, (db) => db.exec('DROP TRIGGER crash'));
    openDatabase(root).close();
    assert.deepEqual(current(root), ['owner=platform team', 'ttl=60s']);
  });
});

test('provenance stranded by an interrupted older upgrade is recovered', () => {
  withV17((root, dbPath) => {
    const before = raw(dbPath, (db) => {
      const edges = db.prepare('SELECT * FROM fact_provenance ORDER BY id').all();
      db.exec(`
        CREATE TABLE fact_provenance_before_kind_unique AS SELECT * FROM fact_provenance;
        DELETE FROM fact_provenance;
      `);
      return edges;
    });
    assert.ok(before.length > 0);
    openDatabase(root).close();
    raw(dbPath, (db) => {
      assert.deepEqual(db.prepare('SELECT * FROM fact_provenance ORDER BY id').all(), before);
      assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'fact_provenance_before_kind_unique'").get(), undefined);
    });
  });
});

test('FTS maintenance and the writable-open check never scan the projection per row', () => {
  withRepo((root) => {
    const db = openDatabase(root);
    try {
      ensureRepo(db, root);
      const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join('\n');
      const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_%_fts_%'").all();
      assert.equal(triggers.length, 9);
      for (const { sql } of triggers) {
        for (const match of String(sql).matchAll(/DELETE FROM (\w+) WHERE (\w+) =/g)) {
          assert.match(plan(`DELETE FROM ${match[1]} WHERE ${match[2]} = 1`), /VIRTUAL TABLE INDEX \d+:=/);
        }
      }
    } finally { db.close(); }
  });
});

test('memory writes are fsynced on commit', () => {
  withRepo((root) => {
    const db = openDatabase(root);
    try {
      ensureRepo(db, root);
      assert.equal(db.prepare('PRAGMA synchronous').get()?.synchronous, 2);
    } finally { db.close(); }
  });
});
