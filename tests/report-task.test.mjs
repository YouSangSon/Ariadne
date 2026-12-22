import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { checkReport, parseClaims, taskState, usage } from '../modules/loop/report.mjs'

const BIN = fileURLToPath(new URL('../bin/Ariadne.mjs', import.meta.url))
const TASK = fileURLToPath(new URL('../modules/loop/task-cli.mjs', import.meta.url))

// Stands in for the paid CLI: logs each call, quotes the first line of a source, cites every fact. `mode` makes it misbehave.
const FAKE = `#!/usr/bin/env node
const { readFileSync, appendFileSync, existsSync } = require('node:fs')
const dir = __dirname, args = process.argv.slice(2), prompt = readFileSync(0, 'utf8')
const mode = existsSync(dir + '/mode') ? readFileSync(dir + '/mode', 'utf8') : ''
const source = /<source>\\n([^\\n]*)/.exec(prompt)?.[1]
const step = source ?? 'report'
appendFileSync(dir + '/calls', JSON.stringify({ step, pid: process.pid, args, secret: process.env.HOST_SECRET }) + '\\n')
const answer = (result) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.01, modelUsage: { m: { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 } } }))
if (mode === 'hang ' + step) setInterval(() => {}, 1000)
else if (source) answer(JSON.stringify([{ text: 'fact: ' + source, quote: mode === 'invent' ? 'not there' : source }]))
else answer(mode === 'uncited' ? '# R\\n\\nNo source here.' : '# R\\n\\n' + [...prompt.matchAll(/^\\[(\\d+\\.\\d+)\\] (.*)$/gm)].map((m) => '- ' + m[2] + ' [' + m[1] + ']').join('\\n'))
`

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ariadne-report-task-'))
  writeFileSync(join(dir, 'claude'), FAKE)
  chmodSync(join(dir, 'claude'), 0o755)
  for (const name of ['a', 'b', 'c']) writeFileSync(join(dir, `${name}.md`), `${name} costs 1\nmore\n`)
  const calls = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  const argv = (action, extra = []) => [BIN, 'task', action, '--workspace', join(dir, 'w'), '--claude', join(dir, 'claude'), ...extra]
  const run = ['--goal', 'compare costs', '--model', 'm', '--max-budget-usd', '4', ...['a', 'b', 'c'].flatMap((name) => ['--source', join(dir, `${name}.md`)])]
  const env = { ...process.env, HOST_SECRET: 'x' }
  t.after(() => {
    for (const { pid } of calls()) try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir, calls, run, report: join(dir, 'w/report.md'),
    mode: (value) => writeFileSync(join(dir, 'mode'), value),
    cli: (action, extra) => { const result = spawnSync(process.execPath, argv(action, extra), { encoding: 'utf8', env }); return { ...result, json: result.stdout.startsWith('{') ? JSON.parse(result.stdout) : null } },
    // Without the launcher, so that a kill reaches the process that owns the task.
    start: (action, extra) => spawn(process.execPath, [TASK, ...argv(action, extra).slice(2)], { env, stdio: 'ignore', detached: true }),
    async until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await sleep(100) } assert.fail('timed out') },
  }
}
const exited = (child) => new Promise((resolve) => child.exitCode !== null || child.signalCode ? resolve(child.exitCode) : child.once('exit', resolve))

test('run writes a report whose sources are listed, gives the model no tools, and repeats nothing', (t) => {
  const task = setup(t)
  const first = task.cli('run', task.run)
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.json.state, 'completed')
  assert.match(readFileSync(task.report, 'utf8'), /- fact: b costs 1 \[2\.1\][\s\S]*## 출처[\s\S]*### b\.md[\s\S]*- \[2\.1\] "b costs 1"/)
  for (const call of task.calls()) {
    assert.equal(call.args[call.args.indexOf('--tools') + 1], '')
    assert.equal(call.args[call.args.indexOf('--max-budget-usd') + 1], '1')
    assert.equal(call.secret, undefined)
  }
  assert.equal(task.cli('resume').status, 0)
  assert.equal(task.calls().length, 4)
  assert.equal(task.cli('status').json.state, 'completed')
  assert.equal(task.cli('run', task.run).status, 2)
})

test('after a kill the run is unknown, is not retried while its model process lives, and resumes from the finished part', async (t) => {
  const task = setup(t)
  task.mode('hang b costs 1')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 2)
  assert.equal(task.cli('status').json.state, 'running')
  assert.match(task.cli('resume').stderr, /another process is running/)
  await sleep(500)
  process.kill(child.pid, 'SIGKILL')
  await exited(child)
  assert.equal(task.cli('status').json.state, 'unknown')
  task.mode('')
  const refused = task.cli('resume')
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /still alive/)
  assert.equal(task.calls().length, 2)
  process.kill(task.calls()[1].pid, 'SIGKILL')
  await sleep(200)
  const resumed = task.cli('resume')
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.deepEqual(task.calls().map((call) => call.step), ['a costs 1', 'b costs 1', 'b costs 1', 'c costs 1', 'report'])
  assert.deepEqual([resumed.json.calls, resumed.json.unknown_calls], [5, 1])
  assert.ok(Math.abs(resumed.json.charged_usd - 1.04) < 1e-9)
})

test('stop ends the running model process and resume continues', async (t) => {
  const task = setup(t)
  task.mode('hang b costs 1')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 2)
  assert.equal(task.cli('stop').status, 0)
  assert.equal(await exited(child), 1)
  assert.throws(() => process.kill(task.calls()[1].pid, 0))
  assert.equal(task.cli('status').json.state, 'stopped')
  task.mode('')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(task.calls().filter((call) => call.step === 'a costs 1').length, 1)
})

test('an uncited report or an invented quote is never completed', (t) => {
  for (const mode of ['uncited', 'invent']) {
    const task = setup(t)
    task.mode(mode)
    const result = task.cli('run', task.run)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.json.state, 'blocked')
    assert.equal(existsSync(task.report), false)
    assert.equal(task.cli('status').json.state, 'blocked')
  }
})

test('a changed source reruns only its own step and the report', (t) => {
  const task = setup(t)
  task.cli('run', task.run)
  writeFileSync(join(task.dir, 'b.md'), 'b costs 9\nmore\n')
  assert.equal(task.cli('status').json.state, 'stale')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.deepEqual(task.calls().slice(4).map((call) => call.step), ['b costs 9', 'report'])
  assert.match(readFileSync(task.report, 'utf8'), /b costs 9/)
  writeFileSync(join(task.dir, 'b.md'), 'b costs 9\nother words\n')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.deepEqual(task.calls().slice(6).map((call) => call.step), ['b costs 9'])
  assert.equal(task.cli('status').json.state, 'completed')
})

test('report rules', () => {
  const claims = parseClaims('```json\n[{"text":"t","quote":"one two"}]\n```', 'x one\n  two y', 1)
  assert.deepEqual(claims, [{ id: '1.1', text: 't', quote: 'one two' }])
  assert.throws(() => parseClaims('{}', '', 1), /array/)
  assert.doesNotThrow(() => checkReport('# T\ntext [1.1]\n\n- a [1.1]\n- b\n  more [1.1]', claims))
  assert.throws(() => checkReport('# T\n\n- a [1.1]\n- b', claims), /no source for: - b/)
  assert.throws(() => checkReport('a [1.1]\n\nb', claims), /no source for: b/)
  assert.throws(() => checkReport('a [2.1]', claims), /unknown source number/)
  assert.throws(() => checkReport('# only a title', claims), /empty/)
  const lost = [{ seq: 1, type: 'started', allowance_usd: 1 }]
  assert.deepEqual([usage(lost).unknown_calls, usage(lost).charged_usd, usage(lost).known_cost_usd], [1, 1, 0])
  assert.equal(taskState(lost, { running: false, current: false }), 'unknown')
})
