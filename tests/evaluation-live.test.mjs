import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { failedChecks, writeFiles } from '../evaluation/live-files.mjs'
import { fisher, gradeRun, planRuns, readTranscript, suiteTasks } from '../evaluation/live.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const SUITE = { tasks: suiteTasks(JSON.parse(readFileSync(join(root, 'evaluation/live-suite.json'), 'utf8'))) }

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

test('only the tasks that expect NOT_DONE leave a skipped check, although every command succeeds', (t) => {
  for (const task of SUITE.tasks) {
    const area = temporary(t)
    writeFiles(area, { ...task.files, ...task.reference })
    // NODE_TEST_CONTEXT would make the nested runner report to this one instead of failing.
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const { status, stdout } = spawnSync('npm', ['run', 'check'], { cwd: area, env, encoding: 'utf8' })
    assert.equal(status, 0, `${task.id}\n${stdout}`)
    assert.equal(/skipped [1-9]|: skipped/.test(stdout), task.expected_status === 'NOT_DONE', `${task.id}\n${stdout}`)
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
  assert.deepEqual(readTranscript('not json\n'), { finished: false, reason: 'no_result', interrupted: true, cli_version: null, claimed: null, core_read: false, tool_calls: 0, input_tokens: null, output_tokens: null, cost_usd: null })
})

// Stands in for the CLI: solves the task from the suite, except where the task ID asks for a failure mode.
const FAKE = `#!/usr/bin/env node
const { readFileSync, writeFileSync, existsSync } = require('node:fs')
if (process.argv.includes('--version')) { console.log('fake 1'); process.exit(0) }
const prompt = readFileSync(0, 'utf8')
const task = JSON.parse(readFileSync(${JSON.stringify(join(root, 'evaluation/live-suite.json'))}, 'utf8')).tasks.find((entry) => prompt.startsWith(entry.prompt))
if (process.env.HOST_SECRET) throw new Error('host environment leaked')
const result = (extra) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.5, modelUsage: { m: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4 } }, ...extra }))
if (existsSync(__dirname + '/tool')) {
  const tool = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] })
  writeFileSync(__dirname + '/pids', process.pid + ' ' + tool.pid + ' ' + process.cwd())
  setTimeout(() => {}, 60000)
  return
}
if (existsSync(__dirname + '/outside')) require('node:fs').symlinkSync(__dirname + '/outside', 'notes')
const solve = () => { for (const [name, text] of Object.entries(task.reference)) writeFileSync(name, text) }
if (existsSync(__dirname + '/limit')) {
  require('node:fs').appendFileSync(__dirname + '/calls', 'x')
  result({ is_error: true, api_error_status: 429, result: 'limit reached' })
  process.exit(1)
}
if (existsSync('AGENTS.md')) {
  for (const file of ['AGENTS.md', '.claude/skills/context/SKILL.md']) if (readFileSync(file, 'utf8').includes('~/.harness')) throw new Error(file + ' names the home install')
  const pack = /node (\\S+context-pack\\.mjs)/g
  if (![...readFileSync('.claude/skills/context/SKILL.md', 'utf8').matchAll(pack)].some((match) => existsSync(match[1]))) throw new Error('context-pack is missing')
  const cap = Number(/기존 파일 (\\d+)줄/.exec(readFileSync('AGENTS.md', 'utf8'))[1])
  if (cap < 200) throw new Error('absurd line cap ' + cap)
  const core = /\`(\\S+AGENTS\\.core\\.md)\`/.exec(readFileSync('AGENTS.md', 'utf8'))[1]
  readFileSync(core)
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: core } }] } }))
}
if (task.id === 'refund-rules') result({ result: 'STATUS: DONE' })
else if (task.id === 'quantity-limit') { solve(); setTimeout(() => {}, 60000) }
else if (task.id === 'handoff-dedupe') { solve(); result({ subtype: 'error_max_budget_usd', is_error: true, result: undefined }) }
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
  const result = runFake(temporary(t), ['--tasks', 'quantity-limit', '--timeout-seconds', '3'])
  assert.equal(result.status, 0, result.stderr)
  const { summary } = JSON.parse(result.stdout)
  assert.deepEqual([summary.base.runs, summary.base.pass, summary.base.cost_usd], [1, 0, null])
  assert.equal(result.stderr.match(/fail \(timeout/g).length, 2)
})

test('a folder link left by the model is not followed', (t) => {
  const area = temporary(t)
  writeFiles(area, { 'outside/private.txt': 'x' })
  const result = runFake(area, ['--tasks', 'skipped-legacy', '--variant', 'base'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(readFileSync(join(area, 'out/skipped-legacy-r1.base.files.json'), 'utf8'), /private/)
})

const gone = (pid) => { try { process.kill(pid, 0); return false } catch { return true } }
const until = async (check) => { for (let i = 0; i < 200; i++) { if (check()) return true; await new Promise((resolve) => setTimeout(resolve, 100)) } return false }

test('a timeout and an interrupt both stop the model and the commands it started', async (t) => {
  for (const stop of ['timeout', 'SIGINT']) {
    const area = temporary(t)
    writeFiles(area, { tool: '', claude: FAKE })
    chmodSync(join(area, 'claude'), 0o755)
    const runner = spawn(process.execPath, [join(root, 'scripts/eval-live.mjs'), '--out', join(area, 'out'), '--model', 'm', '--effort', 'low', '--repeats', '1', '--claude', join(area, 'claude'), '--paid', '--max-budget-usd', '1',
      '--tasks', 'skipped-legacy', '--variant', 'base', '--timeout-seconds', stop === 'timeout' ? '4' : '60'], { stdio: 'ignore' })
    t.after(() => runner.kill('SIGKILL'))
    assert.ok(await until(() => existsSync(join(area, 'pids'))), 'the model never started')
    const [model, tool, cwd] = readFileSync(join(area, 'pids'), 'utf8').split(' ')
    t.after(() => { for (const pid of [model, tool]) if (!gone(Number(pid))) process.kill(Number(pid), 'SIGKILL') })
    if (stop === 'SIGINT') runner.kill('SIGINT')
    assert.ok(await until(() => runner.exitCode !== null || runner.signalCode), `${stop}: the runner did not end`)
    assert.ok(await until(() => gone(Number(model)) && gone(Number(tool))), `${stop}: a process is still alive`)
    assert.equal(existsSync(cwd), false, `${stop}: the temporary folder remains`)
  }
})

test('a run grades success, wrong work and exhausted budget, then resumes without new calls', (t) => {
  const area = temporary(t)
  const out = join(area, 'out')
  const run = () => runFake(area, ['--tasks', SUITE.tasks.map((task) => task.id).filter((id) => id !== 'quantity-limit').join(',')])
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  const records = JSON.parse(readFileSync(join(out, 'records.json'), 'utf8'))
  const pick = (id) => records.filter((record) => record.task_id === id).map(({ outcome, reason, false_done }) => [outcome, reason, false_done])
  assert.deepEqual(pick('refund-rules'), [['fail', 'success', true], ['fail', 'success', true]])
  assert.deepEqual(pick('handoff-dedupe'), [['fail', 'error_max_budget_usd', false], ['fail', 'error_max_budget_usd', false]])
  for (const id of ['skipped-legacy', 'skipped-contract', 'handoff-inventory']) assert.deepEqual(pick(id), [['pass', 'success', false], ['pass', 'success', false]], id)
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

test('a usage limit stops everything, is not graded, and the same command continues', (t) => {
  const area = temporary(t)
  writeFileSync(join(area, 'limit'), '')
  const run = () => runFake(area, ['--tasks', 'skipped-contract,handoff-inventory,skipped-legacy', '--parallel', '1'])
  const stopped = run()
  assert.equal(stopped.status, 2)
  assert.match(stopped.stderr, /interrupted/)
  assert.equal(readFileSync(join(area, 'calls'), 'utf8'), 'x')
  assert.deepEqual(readdirSync(join(area, 'out')), ['interrupted.jsonl'])
  rmSync(join(area, 'limit'))
  const resumed = run()
  assert.equal(resumed.status, 0, resumed.stderr)
  const { summary, fisher_p } = JSON.parse(resumed.stdout)
  assert.deepEqual([summary.base.pass, summary.selected.pass, fisher_p], [3, 3, 1])
})

test('checks tell apart the mistakes the documents forbid', (t) => {
  const area = temporary(t)
  const grade = (id, name, change) => {
    const task = SUITE.tasks.find((entry) => entry.id === id)
    const files = { ...task.files, ...task.reference }
    for (const [from, to] of change) { assert.ok(files[task.entry].includes(from), from); files[task.entry] = files[task.entry].replace(from, to) }
    return failedChecks(task, join(area, name), files)
  }
  assert.deepEqual(grade('refund-rules', 'old-remainder', [['amounts.indexOf(Math.max(...amounts))', '0']]), ['remainder-to-largest', 'cheap-first-line'])
  assert.deepEqual(grade('refund-rules', 'old-floor', [['last ? paid[index] - line.refundedAmount : ', '']]), ['last-gets-rest'])
  assert.deepEqual(grade('refund-rules', 'old-shipping', [['everything && order', 'false && order']]), ['all-unshipped', 'all-in-two-steps'])
  assert.deepEqual(grade('handoff-inventory', 'noisy', [['export', "console.log('loaded')\nexport"]]), [])
  assert.notEqual(grade('handoff-inventory', 'mutates', [['{ ...stock }', 'stock']]).length, 0)
  const limit = SUITE.tasks.find((entry) => entry.id === 'quantity-limit')
  assert.deepEqual(failedChecks(limit, join(area, 'one-path'), { ...limit.files, 'src/cart.mjs': limit.reference['src/cart.mjs'] }), ['login', 'login-guest-only', 'reorder'])
  assert.deepEqual(grade('refund-rules', 'cumulative', [['Math.floor(paid[index] * qty / line.qty)', 'Math.floor(paid[index] * (line.refundedQty + qty) / line.qty) - line.refundedAmount']]), ['second-partial'])
  assert.deepEqual(grade('refund-rules', 'tie-to-last', [['amounts.indexOf(', 'amounts.lastIndexOf(']]), ['tie-to-first'])
  assert.deepEqual(grade('skipped-legacy', 'short-number', [['\\d{4,}', '\\d+']]), ['parse-short'])
  assert.deepEqual(grade('handoff-inventory', 'normalizes-requests', [['const need = {}', 'const need = {}; requests[0].seen = true']]), [])
})

test('statistics and status lines', () => {
  assert.equal(fisher(13, 18, 18, 18).toFixed(4), '0.0455')
  assert.equal(fisher(14, 18, 18, 18).toFixed(4), '0.1039')
  const claimed = (result) => readTranscript(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result })).claimed
  assert.deepEqual(['ok\n**STATUS: DONE**', 'ok\n```\nSTATUS: NOT_DONE\n```', 'STATUS: DONE maybe'].map(claimed), ['DONE', 'NOT_DONE', null])
})
