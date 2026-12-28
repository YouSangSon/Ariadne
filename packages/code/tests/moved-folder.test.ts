// The index belongs to the folder that made it. Moving or sharing that folder must not hide dependents.
import assert from 'node:assert/strict';
import { cpSync, renameSync, rmSync } from 'node:fs';
import { test } from 'node:test';

import { analyzeDiff, doctorProject, indexProject } from '../src/index.js';
import { withRepo } from './impact-repo.js';

const chain: Record<string, string> = {
  'a.ts': 'export const a = 1;\n',
  'b.ts': "import { a } from './a.js';\nexport const b = a;\n",
  'c.ts': "import { b } from './b.js';\nexport const c = b;\n"
};
const affected = async (repoRoot: string) =>
  (await analyzeDiff({ repoRoot, changedFiles: ['a.ts'] })).affectedFiles.map((file) => [file.path, file.depth]);
const all = [['b.ts', 1], ['c.ts', 2]];

test('an index moved with its folder finds every dependent after a new index', async () => {
  await withRepo(chain, async (root) => {
    const moved = `${root}-moved`;
    try {
      renameSync(root, moved);
      await assert.rejects(affected(moved), /index/);
      assert.equal((await indexProject({ repoRoot: moved })).mode, 'full');
      assert.deepEqual(await affected(moved), all);
      await indexProject({ repoRoot: moved });
      assert.deepEqual(await affected(moved), all);
    } finally {
      rmSync(moved, { recursive: true, force: true });
    }
  });
});

test('two folders that take turns with one index are never answered from the other one', async () => {
  await withRepo(chain, async (root) => {
    const other = `${root}-other`;
    try {
      cpSync(root, other, { recursive: true });
      await indexProject({ repoRoot: other });
      cpSync(`${other}/.parallax`, `${root}/.parallax`, { recursive: true });

      await assert.rejects(affected(root), /another folder/);
      assert.equal(doctorProject({ repoRoot: root }).index.latestCompletedRun, null);
      assert.equal((await indexProject({ repoRoot: root })).mode, 'full');
      assert.deepEqual(await affected(root), all);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
