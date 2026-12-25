// The impact gate must not look clean when the tool knows, or could know, that its answer is incomplete.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { traverseImpact } from '../src/domain/impact/analysis.js';
import type { CanonicalImpactRow, FanoutCut } from '../src/domain/impact/analysis.js';
import { analyzeDiff, indexProject } from '../src/index.js';
import type { ImpactReport } from '../src/domain/model.js';
import { cli, withRepo } from './impact-repo.js';

const importing = (specifier: string) => `import { a } from '${specifier}';\nexport const b = a;\n`;
const affected = (report: ImpactReport) => report.affectedFiles.map((file) => [file.path, file.depth, file.confidence]);

test('the fan-out limit drops mentions before importers, at every depth', async () => {
  const mentions = (folder: string, word: string) =>
    Object.fromEntries([1, 2, 3, 4].map((i) => [`${folder}/note${i}.md`, `# Note ${i}\n\nEdit the ${word} first.\n`]));
  await withRepo({
    ...mentions('docs/a', 'settings'), ...mentions('docs/b', 'client'),
    'src/settings.ts': 'export const a = 1;\n',
    'src/zone/client.ts': importing('../settings.js'),
    'src/zone/page.ts': importing('./client.js')
  }, async (root) => {
    const run = cli(root, 'analyze', '--changed', 'src/settings.ts', '--max-fanout', '3', '--fail-on', 'proven', '--json');
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.deepEqual(affected(JSON.parse(run.stdout)), [
      ['src/zone/client.ts', 1, 'proven'], ['src/zone/page.ts', 2, 'proven'],
      ['docs/a/note1.md', 1, 'heuristic'], ['docs/a/note2.md', 1, 'heuristic'],
      ['docs/b/note1.md', 2, 'heuristic'], ['docs/b/note2.md', 2, 'heuristic']
    ]);

    rmSync(path.join(root, 'src/zone'), { recursive: true });
    await indexProject({ repoRoot: root });
    const mentionsOnly = await analyzeDiff({ repoRoot: root, changedFiles: ['src/settings.ts'], maxFanout: 3 });
    assert.deepEqual(affected(mentionsOnly).map(([, , confidence]) => confidence), ['heuristic', 'heuristic', 'heuristic']);
    assert.match(mentionsOnly.warnings!.join('\n'), /fanout limit: src\/settings\.ts/);
    assert.equal(mentionsOnly.unchecked, undefined, 'only mentions were cut, and mentions are listed');
  });
});

test('dependents deleted in the same change do not use up the fan-out limit', async () => {
  const old = ['old/types.ts', 'old/a.ts', 'old/b.ts', 'old/c.ts'];
  await withRepo({
    ...Object.fromEntries(old.map((file) => [file, importing('./types.js')])),
    'old/types.ts': 'export const a = 1;\n',
    'src/z.ts': importing('../old/types.js')
  }, async (root) => {
    rmSync(path.join(root, 'old'), { recursive: true });
    await indexProject({ repoRoot: root });
    assert.deepEqual(affected(await analyzeDiff({ repoRoot: root, changedFiles: old, maxFanout: 2 })), [['src/z.ts', 1, 'proven']]);

    rmSync(path.join(root, 'src'), { recursive: true });
    await indexProject({ repoRoot: root });
    const clean = await analyzeDiff({ repoRoot: root, changedFiles: [...old, 'src/z.ts'], maxFanout: 2 });
    assert.deepEqual([clean.affectedFiles, clean.unchecked], [[], undefined]);
  });
});

test('the gate fails when the fan-out limit cut a stronger dependent than those that are listed', async () => {
  await withRepo({
    'src/a.ts': 'export const a = 1;\n',
    'src/b1.ts': importing('./a.js'), 'src/b2.ts': importing('./a.js'), 'src/b3.ts': importing('./a.js')
  }, async (root) => {
    // The index still has b1 and b2, so they use up the limit.
    for (const file of ['src/b1.ts', 'src/b2.ts']) rmSync(path.join(root, file));
    const run = cli(root, 'analyze', '--changed', 'src/a.ts,src/b1.ts,src/b2.ts', '--max-fanout', '2', '--fail-on', 'proven');
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /Impact unknown: src\/a\.ts .*more than 2 dependents.*--max-fanout/);
  });
});

test('a weak dependent that the limit cut may hide a proven one behind it, except at the last depth', () => {
  const row = (source: string, confidence: string) => ({
    relation_id: `${source}-relation`, relation_kind: 'DEPENDS_ON', relation_confidence: confidence,
    source_entity_id: source, source_kind: 'file', source_path: source, source_display_name: source
  }) as unknown as CanonicalImpactRow;
  const dependents: Record<string, CanonicalImpactRow[]> = {
    changed: [row('kept', 'heuristic'), row('cut', 'heuristic')], cut: [row('behind', 'proven')]
  };
  const confidenceOfCut = (maxDepth: number) => {
    const cuts: FanoutCut[] = [];
    traverseImpact({
      inboundRelations: (id, limit) => (dependents[id] ?? []).slice(0, limit < 0 ? undefined : limit)
    }, 'changed', 'changed', maxDepth, 1, [], cuts);
    return cuts.map((cut) => cut.confidence);
  };
  assert.deepEqual(confidenceOfCut(2), ['proven']);
  assert.deepEqual(confidenceOfCut(1), ['heuristic']);
});
