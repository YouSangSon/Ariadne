// The impact gate must not look clean when the tool knows, or could know, that its answer is incomplete.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { traverseImpact } from '../src/domain/impact/analysis.js';
import type { CanonicalImpactRow, FanoutCut } from '../src/domain/impact/analysis.js';
import { analyzeDiff, indexProject } from '../src/index.js';
import { contextForChange } from '../src/composition/context-for-change.js';
import { mayImport } from '../src/domain/impact/analysis.js';
import type { ImpactReport } from '../src/domain/model.js';
import { databasePath } from '../src/store.js';
import { cli, commit, git, withRepo, write } from './impact-repo.js';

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

for (const mode of [0o444, 0o000]) for (const dirty of [false, true]) {
  test(`a directory of mode ${mode.toString(8)} that this user cannot enter does not end the analysis (${dirty ? 'dirty' : 'clean'} tree)`, { skip: process.getuid?.() === 0 && 'root enters every directory' }, async () => {
    await withRepo({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': importing('./a.js'), 'priv/x.ts': 'export const x = 1;\n' }, async (root) => {
      if (dirty) {
        write(root, { 'src/c.ts': 'export const c = 1;\n' });
        await indexProject({ repoRoot: root });
      }
      chmodSync(path.join(root, 'priv'), mode);
      try {
        const run = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'proven', '--json');
        assert.equal(run.status, 1, run.stdout + run.stderr);
        const report = JSON.parse(run.stdout) as ImpactReport;
        assert.deepEqual(affected(report), [['src/b.ts', 1, 'proven']]);
        assert.match(JSON.stringify(report.unchecked), /"priv(\/x\.ts)?"/);
      } finally {
        chmodSync(path.join(root, 'priv'), 0o755);
      }
    });
  });
}

test('a new test or script that a fresh index would link does not pass the gate', async () => {
  await withRepo({ 'p/store.go': 'package p\n\nfunc Store() {}\n', 'tools/gen.py': 'print(1)\n' }, async (root) => {
    write(root, { 'p/store_test.go': 'package p\n\nimport "testing"\n\nfunc TestStore(t *testing.T) { Store() }\n', 'run.sh': 'python tools/gen.py\n' });
    commit(root, 'more');
    for (const [changed, level, file] of [['p/store.go', 'inferred', 'p/store_test.go'], ['tools/gen.py', 'heuristic', 'run.sh']] as const) {
      const run = cli(root, 'analyze', '--changed', changed, '--fail-on', level);
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.ok(run.stdout.includes(`Impact unknown: ${file} `), run.stdout);
    }
  });
});

test('the text of a file tells which changed files it may import', () => {
  const aliases = (_source: string, specifier: string) => specifier === '@acme/shared-ui' ? ['libs/shared/ui/src/index.ts'] : [];
  const cases: Array<[source: string, text: string, imported: string[], other: string[]]> = [
    // A relative name is a path, so a file of the same name elsewhere does not count.
    ['src/pages/home.ts', "import { user } from '../api/user';", ['src/api/user.ts', 'src/api/user.tsx', 'src/api/user.d.ts', 'src/api/user/index.ts', 'src/api/user.json'], ['src/user.ts', 'src/api/user.service.ts', 'src/pages/user.ts']],
    ['src/a.ts', 'import"./user.service.js";export*from"./b"', ['src/user.service.ts', 'src/b.ts'], ['src/user.ts', 'b.ts']],
    ['src/a.js', 'const lazy = () => import(/* webpackChunkName: "x" */ `./lazy.js?v=1`); vi.mock("./mocked"); require("./c#/x")', ['src/lazy.js', 'src/mocked.ts', 'src/c#/x.js'], ['src/x.ts']],
    ['lib/sub/a.ts', "import { x } from '..'; import y from './';", ['lib/index.ts', 'lib/sub/index.js'], ['lib/a.ts', 'index.ts']],
    ['a.ts', "import { x } from '.';", ['index.ts'], ['lib/index.ts']],
    // Of a package or an alias, the parts behind the first one tell.
    ['src/a.ts', "import a from '@/api/user'; import b from '@acme/ui'; import c from '@acme/ui/button'; import d from '$lib';", ['src/api/user.ts', 'packages/ui/src/index.ts', 'packages/ui/src/button.ts', 'src/lib/index.ts'], ['src/models/user.ts', 'src/button.ts', 'src/ui.service.ts']],
    ['src/a.ts', "import { createRoot } from 'react-dom/client'; require('#lib/words.js'); import '@/logo.svg'; import '@/schema.json';", ['lib/words.ts', 'src/schema.json'], ['src/client.ts', 'lib/index.ts', 'src/logo.ts']],
    ['apps/web/a.ts', "import { x } from '@acme/shared-ui';", ['libs/shared/ui/src/index.ts'], ['libs/shared/data/src/index.ts']],
    // A name outside an import does not count, and neither does a file of a language that cannot be imported.
    ['src/a.ts', "const user = t('user'); fetch('/api/user'); // see user.ts", [], ['src/user.ts', 'src/api/user.ts']],
    ['src/a.ts', "import { user } from '@/user';", ['src/user.ts'], ['server/user.py', 'server/user.go']],
    ['app/main.py', 'from pkg.models import User\nfrom .views import (\n  home,\n  orders,\n)\nuser = 1\n', ['pkg/models.py', 'app/views.py', 'app/orders.py'], ['pkg/user.py', 'app/__init__.py', 'web/models.ts']],
    ['app/main.py', 'from . import thing\nfrom pkg import x', ['app/__init__.py', 'pkg/__init__.py', 'app/thing.py'], ['other/__init__.py']],
    ['src/Main.java', 'class Main { UserStore store; }', ['src/UserStore.java', 'src/UserStore.kt'], ['src/User.java', 'web/UserStore.ts']],
    ['cmd/main.go', 'import (\n\t"example.com/m/pkg/store"\n)\nvar web = "a web page"', ['pkg/store/db.go'], ['pkg/a.go', 'pkg/web/web.go', 'cmd/flags.go']],
    ['src/main.rs', 'mod api;\nuse crate::{user, config::Db};\nfn main() { queue::run(); let cache = 1; }', ['src/api.rs', 'src/user/mod.rs', 'src/config.rs', 'src/queue.rs'], ['src/cache.rs']],
    ['src/main.c', '#include "lib/user.h"\nint config;', ['lib/user.h', 'lib/user.c'], ['src/config.h']],
    ['api/order.proto', 'import "acme/user.proto";\nmessage Order { Item item = 1; }', ['acme/user.proto'], ['acme/item.proto']],
    ['bin/run.sh', 'source ./deploy-prod.sh', ['bin/deploy-prod.sh'], ['bin/deploy-test.sh']]
  ];
  for (const [source, text, imported, other] of cases) {
    assert.deepEqual([...imported, ...other].filter(mayImport(text, source, aliases)), imported, `${source}: ${text}`);
  }
});

test('a text made to be slow to search is searched in time', () => {
  const size = 400_000;
  const parts = ['from ', 'from/*', "'./", '"../', 'import(', "from'", "from'a/b'", '`', 'from (/* */', 'import (', 'use ', 'mod ', 'a', 'a::', '"/', '#', '# '];
  for (const source of ['a.ts', 'a.py', 'a.go', 'a.rs', 'a.c', 'a.proto', 'A.java', 'a.sh']) {
    const started = performance.now();
    for (const part of parts) mayImport(part.repeat(size / part.length), source, () => [])('lib/b.ts');
    assert.ok(performance.now() - started < 20_000, source);
  }
});

const A = 'export const a = 1;\n';
const unchecked = (report: ImpactReport) => report.unchecked?.map((file) => [file.path, file.blocksGate]);

test('the gate fails when a file that is newer than the index may import the change', async () => {
  await withRepo({ 'src/a.ts': A, 'src/z.ts': 'export const z = 1;\n' }, async (root) => {
    write(root, { 'src/new.ts': importing('./a.js') });
    commit(root, 'new importer');
    write(root, { 'src/a.ts': 'export const a = 2;\n' });
    commit(root, 'change a');

    const human = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'proven');
    assert.equal(human.status, 1, human.stdout + human.stderr);
    assert.match(human.stdout, /^Impact unknown: src\/new\.ts .*after index run 1.*`parallax index`/m);
    assert.match(human.stderr, /^warning: git HEAD changed since index run 1/m);
    assert.match(human.stderr, /^warning: stale index: src\/a\.ts differs/m);
    assert.doesNotMatch(human.stderr, /impact unknown: /, 'it is already on stdout');

    const triage = cli(root, 'pr', 'triage', '--base', 'HEAD~1', '--fail-on', 'proven');
    assert.equal(triage.status, 1, triage.stdout + triage.stderr);
    assert.match(triage.stdout, /^Impact unknown: src\/new\.ts /m);
    assert.match(triage.stderr, /^warning: git HEAD changed since index run 1/m);

    const json = cli(root, 'analyze', '--changed', 'src/a.ts', '--fail-on', 'none', '--json');
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(unchecked(JSON.parse(json.stdout)), [['src/new.ts', true]]);
    assert.match(json.stderr, /^warning: git HEAD changed since index run 1/m);

    await indexProject({ repoRoot: root });
    const fresh = await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts'] });
    assert.deepEqual([affected(fresh), fresh.unchecked, fresh.warnings], [[['src/new.ts', 1, 'proven']], undefined, undefined]);
  });
});

test('a stored context pack is not reused when a newer file may import the change', async () => {
  await withRepo({ 'src/a.ts': A }, async (root) => {
    write(root, { 'src/draft.ts': 'export const draft = 1;\n' });
    await indexProject({ repoRoot: root });
    const request = async () => (await contextForChange({ repoRoot: root, changedFiles: ['src/a.ts'] })).response;
    assert.deepEqual([(await request()).reused, (await request()).reused], [false, true]);

    write(root, { 'src/new.ts': importing('./a.js') });
    const pack = await request();
    assert.equal(pack.reused, false);
    assert.match(JSON.stringify(pack), /impact unknown: src\/new\.ts/);
  });
});

test('many cycles do not bury the other warnings', async () => {
  await withRepo({
    'src/a.ts': "import './c.js';\nexport const a = 1;\n",
    'src/b.ts': "import './c.js';\nexport const b = 1;\n",
    'src/c.ts': "import './a.js';\nimport './b.js';\n"
  }, async (root) => {
    const run = cli(root, 'analyze', '--changed', 'src/a.ts,src/b.ts', '--fail-on', 'none');
    assert.equal(run.stderr, 'warning: cycle avoided: src/a.ts already appears in the traversal path\nwarning: 1 more cycle avoided; the report lists them\n');
  });
});

for (const [name, { beforeIndex, afterIndex }] of Object.entries<Partial<Record<'beforeIndex' | 'afterIndex', (root: string) => void>>>({
  'a clean commit': {},
  'a dirty working tree': { beforeIndex: (root) => write(root, { 'src/draft.ts': 'export const draft = 1;\n' }) },
  'a folder without Git': { beforeIndex: (root) => rmSync(path.join(root, '.git'), { recursive: true }) },
  'a commit that Git no longer has': {
    afterIndex: (root) => {
      rmSync(path.join(root, '.git'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      commit(root, 'new history');
    }
  },
  'a commit that the database names like a Git option': {
    afterIndex: (root) => {
      const db = new DatabaseSync(databasePath(root));
      db.exec("UPDATE index_runs SET git_commit_sha = '--output=forged.ts'");
      db.close();
    }
  }
})) {
  test(`only files that changed after an index of ${name} can make it stale`, async () => {
    const files = {
      'src/a.ts': A, 'src/old.ts': 'export const old = 1;\n', 'src/other.ts': 'export const other = 1;\n',
      'src/latin.ts': Buffer.from('export const c = "caf\xe9";\n', 'latin1'), 'node_modules/dep/x.js': importing('../../src/a.js')
    };
    await withRepo(files, async (root) => {
      if (beforeIndex) {
        beforeIndex(root);
        await indexProject({ repoRoot: root });
      }
      afterIndex?.(root);
      const analyze = (...changedFiles: string[]) => analyzeDiff({ repoRoot: root, changedFiles });

      // The ordinary flow: edit a file, then analyze it.
      write(root, { 'src/a.ts': 'export const a = 2;\n' });
      assert.equal((await analyze('src/a.ts')).unchecked, undefined);
      const latin = await analyze('src/latin.ts');
      assert.doesNotMatch((latin.warnings ?? []).join('\n'), /stale index: src\/latin/, 'an unchanged file is not stale');

      // Touched, edited without an import, deleted, and in a directory that the index skips.
      utimesSync(path.join(root, 'src/old.ts'), new Date(), new Date());
      write(root, { 'src/other.ts': '// a is not imported here\nexport const other = 2;\n', 'node_modules/dep/y.js': importing('../../src/a.js') });
      rmSync(path.join(root, 'src/latin.ts'));
      const harmless = await analyze('src/a.ts');
      assert.equal(harmless.unchecked, undefined);
      assert.match(harmless.warnings!.join('\n'), /stale index: 1 other source file .*after index run/);

      // Two files of the same change: one now imports the other.
      write(root, { 'src/other.ts': importing('./a.js') });
      assert.deepEqual(unchecked(await analyze('src/a.ts', 'src/other.ts')), [['src/other.ts', true]]);
      assert.equal((await analyze('src/other.ts')).unchecked, undefined, 'its own content does not matter');

      write(root, { 'src/added.ts': importing('./a.js') });
      assert.deepEqual(unchecked(await analyze('src/a.ts')), [['src/added.ts', true], ['src/other.ts', true]]);
      assert.equal(existsSync(path.join(root, 'forged.ts')), false);

      await indexProject({ repoRoot: root });
      const fresh = await analyze('src/a.ts');
      assert.deepEqual([affected(fresh).map(([file]) => file), fresh.unchecked], [['src/added.ts', 'src/other.ts'], undefined]);
    });
  });
}

test('the gate fails when a file that is newer than the index may import a file that the change reaches', async () => {
  await withRepo({
    'api/openapi.yaml': 'openapi: 3.0.0\nx-handler: src/routes/users.ts\n',
    'src/routes/users.ts': 'export const a = 1;\n'
  }, async (root) => {
    write(root, { 'src/app.ts': importing('./routes/users.js') });
    const analyze = (maxDepth: number) => analyzeDiff({ repoRoot: root, changedFiles: ['api/openapi.yaml'], maxDepth });
    const stale = await analyze(2);
    assert.deepEqual([affected(stale)[0], unchecked(stale)], [['src/routes/users.ts', 1, 'heuristic'], [['src/app.ts', true]]]);
    assert.equal((await analyze(1)).unchecked, undefined, 'at this depth a new index would not list it either');

    await indexProject({ repoRoot: root });
    assert.deepEqual(affected(await analyze(2))[0], ['src/app.ts', 2, 'proven']);
  });
});

test('a newer file that git ignores does not fail the gate', async () => {
  await withRepo({ '.gitignore': '.parallax\n*.gen.ts\n', 'src/a.ts': A }, async (root) => {
    write(root, { 'src/draft.ts': 'export const draft = 1;\n' });
    await indexProject({ repoRoot: root });
    write(root, { 'src/x.gen.ts': importing('./a.js') });
    assert.deepEqual(unchecked(await analyzeDiff({ repoRoot: root, changedFiles: ['src/a.ts'] })), [['src/x.gen.ts', false]]);
  });
});
