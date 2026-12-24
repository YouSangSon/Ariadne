import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { analyzeDiff, doctorProject, indexProject, initProject } from '../src/index.js';
import { openDatabase } from '../src/store.js';

async function withRepo(callback: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'parallax-skips-')));
  try {
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
    writeFileSync(path.join(root, 'src/b.ts'), "import { a } from './a.js';\nexport const b = a;\n");
    await initProject({ repoRoot: root });
    await callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const affected = async (root: string, file: string) =>
  (await analyzeDiff({ repoRoot: root, changedFiles: [file] })).affectedFiles.map((row) => row.path).sort();

test('an unreadable file and directory are recorded as skipped instead of aborting the index', {
  skip: process.getuid?.() === 0 || process.platform === 'win32'
}, async () => {
  await withRepo(async (root) => {
    const file = path.join(root, 'src/locked.ts');
    const dir = path.join(root, 'locked');
    writeFileSync(file, 'export const l = 1;\n');
    mkdirSync(dir);
    chmodSync(file, 0);
    chmodSync(dir, 0);
    try {
      const result = await indexProject({ repoRoot: root });
      assert.deepEqual(result.coverage?.skipped?.map(({ path: name, reason }) => [name, reason]).sort(), [
        ['locked', 'directory could not be read (EACCES)'],
        ['src/locked.ts', 'file could not be read (EACCES)']
      ]);
      assert.deepEqual(await affected(root, 'src/a.ts'), ['src/b.ts']);
    } finally {
      chmodSync(file, 0o644);
      chmodSync(dir, 0o755);
    }
  });
});

test('a file nested too deeply to parse is reported and other files keep their relations', async () => {
  await withRepo(async (root) => {
    const deep = `[`.repeat(20_000) + `]`.repeat(20_000);
    writeFileSync(path.join(root, 'src/deep.ts'), `export const deep = ${deep};\n`);
    writeFileSync(path.join(root, 'src/c.ts'), "import { deep } from './deep.js';\nimport { b } from './b.js';\nexport const c = [deep, b, deep.at(0)];\n");
    await indexProject({ repoRoot: root });
    assert.deepEqual(await affected(root, 'src/a.ts'), ['src/b.ts', 'src/c.ts']);
    assert.deepEqual(await affected(root, 'src/deep.ts'), ['src/c.ts']);
    assert.equal((await doctorProject({ repoRoot: root })).findings.some((finding) => finding.code === 'coverage_skipped_paths'), true);
    const db = openDatabase(root, { readOnly: true });
    try {
      const gaps = db.prepare("SELECT path FROM index_coverage WHERE status = 'skipped' AND reason LIKE '%nested too deeply%'").all();
      assert.ok(gaps.some((row) => String(row.path).startsWith('src/deep.ts')));
    } finally { db.close(); }
  });
});
