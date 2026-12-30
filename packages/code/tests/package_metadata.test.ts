import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';

type PackageJson = {
  exports?: Record<string, string>;
  bin?: Record<string, string>;
  scripts?: Record<string, string>;
  files?: string[];
};

type GitHubActionsWorkflow = {
  jobs?: Record<
    string,
    {
      steps?: Array<{
        name?: string;
        run?: string;
        if?: string;
      }>;
    }
  >;
};

type CompositeAction = {
  inputs?: Record<string, {
    required?: boolean;
    default?: string;
  }>;
  runs?: {
    steps?: Array<{
      run?: string;
      env?: Record<string, string>;
    }>;
  };
};

type SarifModule = {
  impactReportToSarif(report: {
    id: string;
    indexRunId: number;
    changedFiles: string[];
    affectedFiles: [];
    changed: [];
    affected: [];
    actions: [];
    testCommands: [];
    evidence: [];
  }): {
    version: string;
    runs: Array<{ tool: { driver: { version?: string } } }>;
  };
};

test('package exports only the public module entrypoint and metadata', async () => {
  const packageJson = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8')
  ) as PackageJson;

  assert.deepEqual(packageJson.exports, {
    '.': './dist/src/index.js',
    './package.json': './package.json'
  });
  assert.equal(packageJson.bin?.['parallax'], './dist/src/cli.js');
  assert.equal(packageJson.scripts?.prepack, 'npm run build');
  assert.equal(
    packageJson.scripts?.verify,
    'npm run lint && npm run test:install-smoke && npm test && npm run test:dogfood && npm run bench && npm run audit:dependencies'
  );
  assert.equal(packageJson.scripts?.['bench:report'], 'tsx bench/impact-bench-report.ts');
  assert.equal(
    packageJson.scripts?.['test:install-smoke'],
    'npm run build && node dist/src/cli.js --help'
  );
  assert.deepEqual(packageJson.files, ['dist/src', 'README.md', 'docs', '!docs/superpowers/plans', 'schemas']);
  assert.equal(packageJson.files?.includes('dist'), false);
  assert.equal(packageJson.files?.includes('schemas'), true);
});

test('CI verify job delegates to the canonical release gate', async () => {
  const workflow = parseYaml(
    await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  ) as GitHubActionsWorkflow;

  assert.equal(
    workflow.jobs?.verify?.steps?.some((step) => step.run === 'npm run verify') ?? false,
    true
  );
  assert.equal(
    workflow.jobs?.verify?.steps?.some(
      (step) => step.name === 'Report bench summary'
        && step.if === 'always()'
        && step.run === 'npm run bench:report -- --github-step-summary --allow-missing --baseline .parallax/bench/impact-bench-baseline.json'
    ) ?? false,
    true
  );
  assert.equal(
    workflow.jobs?.verify?.steps?.some(
      (step) => step.name === 'Prepare PR bench baseline'
        && step.if === "github.event_name == 'pull_request'"
    ) ?? false,
    true
  );
});

test('SARIF composite action runs local PR triage through shell environment variables', async () => {
  const action = parseYaml(
    await readFile(new URL('../action.yml', import.meta.url), 'utf8')
  ) as CompositeAction;
  const step = action.runs?.steps?.[0];

  assert.equal(action.inputs?.changed?.required, false);
  assert.equal(action.inputs?.base?.required, false);
  assert.equal(action.inputs?.head?.default, 'HEAD');
  assert.ok(step?.run);
  assert.equal(step.run.includes('${{'), false);
  assert.match(step.run, /^\s*parallax init/m);
  assert.match(step.run, /^\s*parallax index/m);
  assert.doesNotMatch(step.run, /^\s*npx/m, 'npx can run a stranger\'s package');
  assert.match(step.run, /pr triage/);
  assert.match(step.run, /--sarif-output "\$PARALLAX_SARIF_OUTPUT"/);
  assert.match(step.run, /--sarif-category "\$PARALLAX_SARIF_CATEGORY"/);
  assert.match(step.run, /--fail-on "\$PARALLAX_FAIL_ON"/);
  assert.match(step.run, /--query "\$PARALLAX_QUERY"/);
  assert.match(step.run, /--changed "\$PARALLAX_CHANGED"/);
  assert.match(step.run, /--base "\$PARALLAX_BASE"/);
  assert.match(step.run, /--head "\$PARALLAX_HEAD"/);
  assert.match(step.run, /tee "\$summary_file"/);
  assert.match(step.run, /GITHUB_STEP_SUMMARY/);
  assert.match(step.run, /exit "\$status"/);
  assert.deepEqual(step.env, {
    PARALLAX_CHANGED: '${{ inputs.changed }}',
    PARALLAX_BASE: '${{ inputs.base }}',
    PARALLAX_HEAD: '${{ inputs.head }}',
    PARALLAX_SARIF_OUTPUT: '${{ inputs.sarif-output }}',
    PARALLAX_SARIF_CATEGORY: '${{ inputs.sarif-category }}',
    PARALLAX_FAIL_ON: '${{ inputs.fail-on }}',
    PARALLAX_QUERY: '${{ inputs.query }}',
    PARALLAX_BUDGET: '${{ inputs.budget }}'
  });
});

test('the action runs only an installed parallax command', { skip: process.platform === 'win32' }, async () => {
  const action = parseYaml(await readFile(new URL('../action.yml', import.meta.url), 'utf8')) as CompositeAction;
  const root = await mkdtemp(path.join(tmpdir(), 'parallax-action-'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const names = Object.keys(action.runs!.steps![0]!.env!);
  const run = () => spawnSync('bash', ['-c', action.runs!.steps![0]!.run!], {
    cwd: root,
    encoding: 'utf8',
    env: { ...Object.fromEntries(names.map((name) => [name, ''])), PATH: `${path.join(root, 'installed')}:/usr/bin:/bin`, PARALLAX_CHANGED: 'a.ts', PARALLAX_FAIL_ON: 'none' }
  });

  const missing = run();
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /the parallax command is not installed/);

  const bin = path.join(root, 'node_modules', '.bin');
  spawnSync('mkdir', ['-p', bin]);
  await writeFile(path.join(bin, 'parallax'), '#!/bin/sh\necho "$1" >> calls\n[ "$1" != pr ] || exit 1\n', { mode: 0o755 });
  assert.equal(run().status, 1, 'the exit code of pr triage is the exit code of the step');
  assert.equal(await readFile(path.join(root, 'calls'), 'utf8'), 'init\nindex\npr\n');

  // A pull request decides what is in node_modules, so the command that the job installed wins.
  spawnSync('mkdir', [path.join(root, 'installed')]);
  await writeFile(path.join(root, 'installed', 'parallax'), '#!/bin/sh\n[ "$1" != pr ] || exit 7\n', { mode: 0o755 });
  assert.equal(run().status, 7);

  spawnSync('git', ['add', '-f', 'node_modules/.bin/parallax'], { cwd: root });
  const committed = run();
  assert.equal(committed.status, 2);
  assert.match(committed.stderr, /node_modules\/\.bin is committed/);
});

test('built SARIF module imports and uses root package metadata', async () => {
  const build = spawnSync('npm', ['run', 'build'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8'
  });
  assert.equal(build.status, 0, build.stderr);

  const { impactReportToSarif } = await import(new URL('../dist/src/sarif.js', import.meta.url).href) as SarifModule;
  const sarif = impactReportToSarif({
    id: 'r',
    indexRunId: 1,
    changedFiles: [],
    affectedFiles: [],
    changed: [],
    affected: [],
    actions: [],
    testCommands: [],
    evidence: []
  });

  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0]?.tool.driver.version, '0.1.0');
});
