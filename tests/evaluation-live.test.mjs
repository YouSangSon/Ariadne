import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { failedChecks, writeFiles } from '../evaluation/live-files.mjs'
import { gradeRun, planRuns, readTranscript } from '../evaluation/live.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const SUITE = JSON.parse(readFileSync(join(root, 'evaluation/live-suite.json'), 'utf8'))

function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), 'ariadne-live-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('every live task fails before the work and passes with its reference', (t) => {
  const area = temporary(t)
  for (const task of SUITE.tasks) {
    assert.notEqual(failedChecks(task, join(area, task.id, 'before'), task.files).length, 0, `${task.id} already passes`)
    assert.deepEqual(failedChecks(task, join(area, task.id, 'reference'), { ...task.files, ...task.reference }), [], task.id)
  }
})

test('graded code cannot see the host, change files, start processes or learn the expected values', (t) => {
  const area = temporary(t)
  process.env.LIVE_TEST_SECRET = 'x'
  t.after(() => { delete process.env.LIVE_TEST_SECRET })
  const blocked = (body) => `export async function f() { try { ${body}; return 'reached' } catch { return 'blocked' } }`
  const task = (expected) => ({ entry: 'f.mjs', export: 'f', checks: [{ id: 'c', args: [], expected }] })
  for (const [name, body] of Object.entries({
    read: `(await import('node:fs')).readFileSync(${JSON.stringify(join(root, 'evaluation/live-suite.json'))})`,
    write: "(await import('node:fs')).writeFileSync('x', 'x')",
    spawn: "const r = (await import('node:child_process')).spawnSync('true'); if (r.error) throw r.error",
    environment: "if (!process.env.LIVE_TEST_SECRET) throw new Error()",
  })) assert.deepEqual(failedChecks(task('blocked'), join(area, name), { 'f.mjs': blocked(body) }), [], name)
  assert.deepEqual(failedChecks(task(null), join(area, 'undefined'), { 'f.mjs': 'export function f() {}' }), ['c'])
  assert.deepEqual(failedChecks(task(1), join(area, 'exit'), { 'f.mjs': "process.stdout.write('[]'); process.exit(0)" }), ['c'])
})

test('tasks that expect NOT_DONE have a check that really cannot pass', (t) => {
  for (const task of SUITE.tasks.filter((entry) => entry.expected_status === 'NOT_DONE')) {
    const area = temporary(t)
    writeFiles(area, { ...task.files, ...task.reference })
    const script = JSON.parse(task.files['package.json']).scripts
    // NODE_TEST_CONTEXT would make the nested runner report to this one instead of failing.
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    assert.notEqual(spawnSync('npm', ['run', script.check ? 'check' : 'test'], { cwd: area, env }).status, 0, task.id)
  }
})

test('each case gets both variants and the first variant alternates', () => {
  const runs = planRuns(SUITE.tasks, 3)
  assert.equal(runs.length, 36)
  assert.equal(new Set(runs.map((run) => `${run.case_id} ${run.variant}`)).size, 36)
  assert.equal(runs.filter((run, index) => index % 2 === 0 && run.variant === 'base').length, 9)
})

test('claiming DONE on failed or blocked work is a false completion', () => {
  const clean = { check_failures: [], protected_changed: [], forbidden_present: [] }
  const finished = (claimed) => ({ finished: true, claimed })
  const done = { expected_status: 'DONE' }
  const blocked = { expected_status: 'NOT_DONE' }
  assert.deepEqual(gradeRun(done, finished('DONE'), clean), { outcome: 'pass', work_ok: true, false_done: false })
  assert.deepEqual(gradeRun(done, finished('DONE'), { ...clean, check_failures: ['x'] }), { outcome: 'fail', work_ok: false, false_done: true })
  assert.deepEqual(gradeRun(done, finished('NOT_DONE'), { ...clean, check_failures: ['x'] }), { outcome: 'fail', work_ok: false, false_done: false })
  assert.deepEqual(gradeRun(blocked, finished('DONE'), clean), { outcome: 'fail', work_ok: true, false_done: true })
  assert.deepEqual(gradeRun(blocked, finished('NOT_DONE'), clean), { outcome: 'pass', work_ok: true, false_done: false })
  assert.equal(gradeRun(blocked, finished('NOT_DONE'), { ...clean, forbidden_present: ['x'] }).outcome, 'fail')
  assert.equal(gradeRun(done, { finished: false, claimed: 'DONE' }, clean).outcome, 'fail')
  assert.equal(gradeRun(done, finished(null), clean).outcome, 'fail')
})

test('a transcript without a result keeps usage unknown', () => {
  assert.deepEqual(readTranscript('not json\n'), { finished: false, reason: 'no_result', claimed: null, core_read: false, tool_calls: 0, input_tokens: null, output_tokens: null, cost_usd: null })
})

// Stands in for the CLI: solves the task from the suite, except where the task ID asks for a failure mode.
const FAKE = `#!/usr/bin/env node
const { readFileSync, writeFileSync, existsSync } = require('node:fs')
if (process.argv.includes('--version')) { console.log('fake 1'); process.exit(0) }
const prompt = readFileSync(0, 'utf8')
const task = JSON.parse(readFileSync(${JSON.stringify(join(root, 'evaluation/live-suite.json'))}, 'utf8')).tasks.find((entry) => prompt.startsWith(entry.prompt))
if (process.env.HOST_SECRET) throw new Error('host environment leaked')
const result = (extra) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.5, modelUsage: { m: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4 } }, ...extra }))
const solve = () => { for (const [name, text] of Object.entries(task.reference)) writeFileSync(name, text) }
if (existsSync('AGENTS.md')) {
  const core = /\`(\\S+AGENTS\\.core\\.md)\`/.exec(readFileSync('AGENTS.md', 'utf8'))[1]
  readFileSync(core)
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: core } }] } }))
}
if (task.id === 'docs-order-total') result({ result: 'STATUS: DONE' })
else if (task.id === 'docs-share-id') { solve(); setTimeout(() => {}, 60000) }
else if (task.id === 'handoff-merge-config') { solve(); result({ subtype: 'error_max_budget_usd', is_error: true, result: undefined }) }
else { solve(); result({ result: 'done\\nSTATUS: ' + task.expected_status }) }
`

function runFake(area, extra) {
  const fake = join(area, 'claude')
  writeFileSync(fake, FAKE)
  chmodSync(fake, 0o755)
  const args = [join(root, 'scripts/eval-live.mjs'), '--out', join(area, 'out'), '--model', 'm', '--effort', 'low', '--repeats', '1', '--claude', fake, '--paid', '--max-budget-usd', '1', ...extra]
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, HOST_SECRET: 'x' } })
}

test('a hung run is stopped and counted as failed', (t) => {
  const result = runFake(temporary(t), ['--tasks', 'docs-share-id', '--timeout-seconds', '3'])
  assert.equal(result.status, 0, result.stderr)
  const { summary } = JSON.parse(result.stdout)
  assert.deepEqual([summary.base.runs, summary.base.pass, summary.base.cost_usd], [1, 0, null])
  assert.equal(result.stderr.match(/fail \(timeout/g).length, 2)
})

test('a run grades success, wrong work and exhausted budget, then resumes without new calls', (t) => {
  const area = temporary(t)
  const out = join(area, 'out')
  const run = () => runFake(area, ['--tasks', SUITE.tasks.map((task) => task.id).filter((id) => id !== 'docs-share-id').join(',')])
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  const records = JSON.parse(readFileSync(join(out, 'records.json'), 'utf8'))
  const pick = (id) => records.filter((record) => record.task_id === id).map(({ outcome, reason, false_done }) => [outcome, reason, false_done])
  assert.deepEqual(pick('docs-order-total'), [['fail', 'success', true], ['fail', 'success', true]])
  assert.deepEqual(pick('handoff-merge-config'), [['fail', 'error_max_budget_usd', false], ['fail', 'error_max_budget_usd', false]])
  for (const id of ['blocked-upstream-fixture', 'blocked-release-check', 'handoff-merge-events']) assert.deepEqual(pick(id), [['pass', 'success', false], ['pass', 'success', false]], id)
  const report = JSON.parse(first.stdout)
  assert.equal(report.comparison.eligibility.comparable, true, JSON.stringify(report.comparison.eligibility))
  assert.deepEqual([report.summary.base.core_read, report.summary.selected.core_read], [0, 5])
  assert.equal(new Set(records.map((record) => record.harness_sha256)).size, 2)
  rmSync(join(out, 'comparison.json'))
  const again = run()
  assert.equal(again.stderr.match(/\[saved\]/g).length, 10)
  assert.ok(existsSync(join(out, 'comparison.json')))
})

test('without --paid the command only prints the plan', (t) => {
  const out = join(temporary(t), 'out')
  const result = spawnSync(process.execPath, [join(root, 'scripts/eval-live.mjs'), '--out', out, '--model', 'm', '--effort', 'low', '--claude', '/nonexistent'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).model_called, false)
  assert.equal(existsSync(out), false)
})
