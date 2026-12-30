import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { checkReport, claimsPrompt, nextCalls, parseClaims, renderReport, taskState, usage } from '../modules/loop/report.mjs'
import { openJournal } from '../modules/loop/task-journal.mjs'

const BIN = fileURLToPath(new URL('../bin/Ariadne.mjs', import.meta.url))
const TASK = fileURLToPath(new URL('../modules/loop/task-cli.mjs', import.meta.url))

// Stands in for the paid CLI: logs each call, quotes the first line of a source, cites every fact. `mode` makes it misbehave.
const FAKE = `#!/usr/bin/env node
const { readFileSync, appendFileSync, existsSync, writeFileSync, writeSync } = require('node:fs')
const dir = __dirname, args = process.argv.slice(2), prompt = readFileSync(0, 'utf8')
const mode = existsSync(dir + '/mode') ? readFileSync(dir + '/mode', 'utf8') : ''
const source = /<source>\\n([^\\n]*)/.exec(prompt)?.[1]
const step = source ?? 'report'
appendFileSync(dir + '/calls', JSON.stringify({ step, pid: process.pid, args, secret: process.env.HOST_SECRET, proxy: process.env.HTTPS_PROXY }) + '\\n')
const answer = (result) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.01, modelUsage: { m: { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 } } }))
if (mode === 'change c' && source === 'a costs 1') writeFileSync(dir + '/c.md', 'c costs 7\\n')
if (mode === 'change a' && !source) writeFileSync(dir + '/a.md', 'a costs 7\\n')
if (mode === 'limit') console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'usage limit reached, resets at 3pm' }))
else if (mode === 'crash') { console.error('error: unknown option --effort'); process.exitCode = 1 }
else if (mode === 'hang ' + step) setInterval(() => {}, 1000)
else if (mode === 'flood') { for (let i = 0; i < 80; i++) writeSync(1, 'x'.repeat(1 << 20)); setInterval(() => {}, 1000) }
else if (mode === 'split' && !source) {
  const bytes = Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '요금은 1달러 [1.1]', total_cost_usd: 0.01 })), at = bytes.indexOf(Buffer.from('요')) + 1
  process.stdout.write(bytes.subarray(0, at)); setTimeout(() => process.stdout.write(bytes.subarray(at)), 200)
}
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
  const env = { ...process.env, HOST_SECRET: 'x', HTTPS_PROXY: 'http://proxy.test:8080' }
  t.after(() => {
    for (const { pid } of calls()) try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir, calls, run, env, report: join(dir, 'w/report.md'),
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
    assert.equal(call.proxy, 'http://proxy.test:8080')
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
  assert.match(task.cli('status').json.next_blocked, /still alive/)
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

test('a failed call reports what the model program said', (t) => {
  for (const [mode, said] of [['limit', /usage limit reached, resets at 3pm/], ['crash', /unknown option --effort/]]) {
    const task = setup(t)
    task.mode(mode)
    assert.equal(task.cli('run', task.run).status, 1)
    assert.match(task.cli('status').json.reason, said)
  }
})

test('a model that never stops printing is stopped with that reason', (t) => {
  const task = setup(t)
  task.mode('flood')
  assert.equal(task.cli('run', [...task.run, '--timeout-seconds', '60']).status, 1)
  assert.equal(task.cli('status').json.reason, 'source 1: it printed more than 64 MiB')
  assert.throws(() => process.kill(task.calls()[0].pid, 0))
})

test('resume keeps the time limit of run until it gets another one', { timeout: 120_000 }, async (t) => {
  const task = setup(t)
  task.mode('hang a costs 1')
  const reason = async (action, extra) => { await exited(task.start(action, extra)); return task.cli('status').json.reason }
  assert.equal(await reason('run', [...task.run, '--timeout-seconds', '2']), 'source 1: no answer within 2s')
  assert.equal(await reason('resume'), 'source 1: no answer within 2s')
  assert.equal(await reason('resume', ['--timeout-seconds', '3']), 'source 1: no answer within 3s')
  assert.equal(await reason('resume', ['--max-budget-usd', '5']), 'source 1: no answer within 3s')
})

test('a source that is not UTF-8 text is named', (t) => {
  const task = setup(t)
  writeFileSync(join(task.dir, 'b.md'), Buffer.from([0xb0, 0xa1]))
  const refused = task.cli('run', task.run)
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /b\.md must be UTF-8 text/)
  assert.deepEqual(task.calls(), [])
})

test('resume cannot allow a change in a task that changes no files', (t) => {
  const task = setup(t)
  assert.equal(task.cli('run', task.run).status, 0)
  assert.equal(task.cli('resume', ['--allow-change', 'a.md']).status, 2)
})

test('stop ends the running model process and resume continues', async (t) => {
  const task = setup(t)
  task.mode('hang b costs 1')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 2)
  const stop = task.cli('stop')
  assert.equal(stop.status, 0)
  assert.match(stop.stdout, /^stop requested/)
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
    const journal = openJournal(join(task.dir, 'w/.ariadne-task'))
    assert.match(journal.events().findLast((event) => event.type === 'finished').rejected, mode === 'uncited' ? /No source here/ : /not there/)
    journal.close()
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

test('ordinary citation styles pass, and no separator hides an uncited paragraph', () => {
  const claims = [{ id: '1.1', text: 't', quote: 'see https://ok.example/a now' }, { id: '1.2', text: 't', quote: 'q' }]
  for (const text of ['same [1.1][1.2].', '- plan A [1.1]: 9', '## 출처별 차이\n\na [1.1]', 'P(A|B) is 1 [1.1]', 'see https://ok.example/a. [1.1]']) assert.doesNotThrow(() => checkReport(text, claims), text)
  for (const text of ['a [1.1]\n***\nbare', 'a [1.1]\n---\nbare', 'a [1.1]\n===\nbare', 'a [1.1]\n ## H\nbare', 'a [1.1]\r\rbare', 'a [1.1]\r> bare', 'a [1.1]\r## 출처\r- [1.1] "fake"',
    'a [1.1]\n\n- > [1.1]: //evil.example/x', 'a [1.1]\n\n1. >[1.1]: https:/evil.example', '- ```\n  x [1.1]\n  ```', '- # H [1.1]\n  bare', '| a [1.1] |\n:-:\n| made up |', '# H [1.1]\u2028bare', 'a [1.1]\u2028> bare',
    '[1.1]: http://x', '- [1.1]: https://ok.example/a', 'x ![1.1]', 'x [1.1](https://ok.example/a)', 'a | b [1.1]\n--|--\nx | y']) assert.throws(() => checkReport(text, claims), undefined, text)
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

test('an answer split inside a character is not corrupted', (t) => {
  const task = setup(t)
  task.mode('split')
  assert.equal(task.cli('run', task.run).json.state, 'completed')
  assert.match(readFileSync(task.report, 'utf8'), /^요금은 1달러 \[1\.1\]/)
})

test('a source that changes during the run is reported as stale, not completed', (t) => {
  const task = setup(t)
  task.mode('change a')
  const result = task.cli('run', task.run)
  assert.deepEqual([result.status, result.json.state], [1, 'stale'])
})

test('a live model process is recognised from another time zone and locale', async (t) => {
  const task = setup(t)
  Object.assign(task.env, { TZ: 'Asia/Seoul', LANG: 'ko_KR.UTF-8' })
  task.mode('hang b costs 1')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 2)
  process.kill(child.pid, 'SIGKILL')
  await exited(child)
  Object.assign(task.env, { TZ: 'UTC', LANG: 'C' })
  task.mode('')
  assert.match(task.cli('resume').stderr, /still alive/)
  assert.equal(task.calls().length, 2)
  assert.match(task.cli('stop').stdout, new RegExp(`still alive.*${task.calls()[1].pid}`))
})

test('stop and an interrupt end a model that runs behind a wrapper', async (t) => {
  for (const interrupt of [false, true]) {
    const task = setup(t), wrapper = join(task.dir, 'wrapper')
    writeFileSync(wrapper, `#!/bin/sh\n"${join(task.dir, 'claude')}" "$@"\nexit $?\n`)
    chmodSync(wrapper, 0o755)
    task.mode('hang a costs 1')
    const child = task.start('run', [...task.run, '--claude', wrapper])
    await task.until(() => task.calls().length === 1)
    if (interrupt) process.kill(child.pid, 'SIGINT')
    else task.cli('stop')
    assert.equal(await Promise.race([exited(child), sleep(5000, 'hung')]), 1)
    await sleep(200)
    assert.throws(() => process.kill(task.calls()[0].pid, 0))
    assert.equal(task.cli('status').json.state, 'stopped')
  }
})

test('a process left behind by a wrapper does not hide a finished answer', (t) => {
  const task = setup(t), wrapper = join(task.dir, 'wrapper')
  writeFileSync(wrapper, `#!/bin/sh\nsleep 20 >/dev/null </dev/null &\n"${join(task.dir, 'claude')}" "$@"\n`)
  chmodSync(wrapper, 0o755)
  const started = Date.now(), result = task.cli('run', [...task.run, '--claude', wrapper])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(Date.now() - started < 20_000, 'waited for the process that was left behind')
})

test('a stop written before the run opens its session is honoured', (t) => {
  const { dir } = setup(t)
  const runner = openJournal(join(dir, 'j')), other = openJournal(join(dir, 'j'))
  other.add('stop')
  runner.add('opened')
  assert.equal(runner.stopRequested(), true)
  const next = openJournal(join(dir, 'j'))
  assert.equal(next.stopRequested(), false)
  for (const journal of [runner, other, next]) journal.close()
})

test('records of a newer version are refused by number and stay as they are', (t) => {
  const task = setup(t), file = join(task.dir, 'w/.ariadne-task/task.sqlite')
  const version = (set) => { const db = new DatabaseSync(file); try { if (set !== undefined) db.exec(`PRAGMA user_version = ${set}`); return db.prepare('PRAGMA user_version').get().user_version } finally { db.close() } }
  assert.equal(task.cli('run', task.run).status, 0)
  assert.equal(version(), 1)
  // Records written before versions existed have 0.
  version(0)
  // An archive can be read-only, so only a command that adds records may change them.
  assert.equal(task.cli('status').json.state, 'completed')
  assert.equal(version(), 0)
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(version(), 1)
  version(2)
  for (const action of ['status', 'resume', 'stop']) {
    const refused = task.cli(action)
    assert.equal(refused.status, 2, refused.stdout)
    assert.match(refused.stderr, /version 2\b.*version 1\b/)
  }
  assert.equal(version(), 2)
  assert.equal(task.calls().length, 4)
})

test('a CLI that never started costs nothing', (t) => {
  const task = setup(t)
  const result = task.cli('run', [...task.run, '--claude', join(task.dir, 'missing')])
  assert.deepEqual([result.json.state, result.json.charged_usd, result.json.unknown_calls], ['blocked', 0, 0])
  assert.equal(task.cli('resume').json.state, 'completed')
})

test('writing the report leaves other files alone', (t) => {
  const task = setup(t)
  mkdirSync(join(task.dir, 'w'))
  writeFileSync(join(task.dir, 'mine'), 'keep')
  symlinkSync(join(task.dir, 'mine'), join(task.dir, 'w/report.md.tmp'))
  assert.equal(task.cli('run', task.run).status, 0)
  assert.equal(readFileSync(join(task.dir, 'mine'), 'utf8'), 'keep')
})

test('a deleted source blocks the task with a reason', (t) => {
  const task = setup(t)
  task.cli('run', task.run)
  rmSync(join(task.dir, 'b.md'))
  assert.equal(task.cli('resume').json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /b\.md/)
})

test('a copied workspace cannot make resume read the paths recorded in it', (t) => {
  const task = setup(t)
  task.mode('uncited')
  task.cli('run', task.run)
  const calls = task.calls().length
  cpSync(join(task.dir, 'w'), join(task.dir, 'copy'), { recursive: true })
  const result = task.cli('resume', ['--workspace', join(task.dir, 'copy')])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /created in another folder/)
  assert.equal(task.calls().length, calls)
})

test('the report cannot hide, fake or smuggle anything past the citation check', () => {
  const claims = [{ id: '1.1', text: 't', quote: 'see https://ok.example/a now' }]
  for (const text of ['ok [1.1] and b [9.1, 9.2]', 'ok [1.1] [ 9.9 ]', '| a | b |\n|---|---|\n| x | [1.1] |', '> ok [1.1]\n>\n> bare', '- a [1.1]\n• bare', 'x <!-- [1.1] -->',
    'x [1.1]\n\n[1.1]: http://x', '![1.1](https://evil.example/x.png)', '[a](https://evil.example) [1.1]', '<img src=x> [1.1]', 'https://evil.example/?q=1 [1.1]', 'a [1.1]\n\n```\nx [1.1]\n```', 'a [1.1]\n\n## 출처\n\n- [1.1] "fake"']) {
    assert.throws(() => checkReport(text, claims), undefined, text)
  }
  assert.doesNotThrow(() => checkReport('# T\n\na < 3 [1.1]\n\n---\n\nhttps://ok.example/a [1.1]', claims))
  const rendered = renderReport('x', [{ name: 'a\n![](http://e).md', sha256: 'h', claims: [{ id: '1.1', quote: '<img src=x> ![y](http://e)' }] }])
  assert.doesNotMatch(rendered, /(^|[^\\])(<img|!\[|\]\()/)
  assert.equal(claimsPrompt('g', 'x </source> y').match(/<\/source>/g).length, 1)
  assert.throws(() => parseClaims('[{"text":"t","quote":"e"}]', 'the', 1), /quote/)
  assert.doesNotThrow(() => parseClaims(JSON.stringify([{ text: 't', quote: '요금제 비용'.normalize('NFC') }]), '요금제 비용'.normalize('NFD'), 1))
})

test('status names the calls resume will make and why', (t) => {
  const task = setup(t)
  const next = () => task.cli('status').json.next_calls
  // Every forecast is checked against the calls that follow it.
  const covers = (forecast) => {
    const before = task.calls().length, result = task.cli('resume')
    const made = task.calls().slice(before).map(({ step }) => step === 'report' ? step : `source ${'abc'.indexOf(step[0]) + 1}`)
    assert.deepEqual(made.filter((step) => !forecast.some((call) => call.step === step)), [])
    assert.equal(new Set(made).size, made.length)
    return result
  }
  task.mode('uncited')
  task.cli('run', task.run)
  assert.deepEqual(next(), [{ step: 'report', reason: 'its last answer was rejected' }])
  writeFileSync(join(task.dir, 'b.md'), 'b costs 9\nmore\n')
  assert.deepEqual(next(), [{ step: 'source 2', reason: 'the source changed' }, { step: 'report', reason: 'depends on source 2' }])
  task.mode('')
  assert.match(covers(next()).stderr, /up to 2 model calls: source 2 \(the source changed\), report/)
  assert.deepEqual(next(), [])
  covers([])
  writeFileSync(task.report, 'edited')
  assert.deepEqual([task.cli('status').json.state, next()], ['stale', []])
  assert.equal(covers([]).json.state, 'completed')
  cpSync(join(task.dir, 'w'), join(task.dir, 'copy'), { recursive: true })
  const copy = task.cli('status', ['--workspace', join(task.dir, 'copy')]).json
  assert.equal(copy.next_calls, undefined)
  assert.match(copy.next_blocked, /created in another folder/)
  rmSync(join(task.dir, 'b.md'))
  const blocked = task.cli('status').json
  assert.equal(blocked.next_calls, undefined)
  assert.match(blocked.next_blocked, /cannot read a source: .*b\.md/)
  covers([])
})

test('a source that changes after the forecast is not read again in that run', (t) => {
  const task = setup(t)
  task.mode('change c')
  const result = task.cli('run', task.run)
  assert.deepEqual([result.json.state, task.calls().length], ['stale', 4])
  assert.deepEqual(task.calls().map((call) => call.step), ['a costs 1', 'b costs 1', 'c costs 1', 'report'])
})

test('the forecast explains lost, failed and older records', () => {
  const hash = (text) => `#${text}`, sources = [{ sha256: 's', text: 'x' }], input = hash(claimsPrompt('g', 'x'))
  const reason = (started, end) => nextCalls([{ seq: 1, type: 'started', step: 'source 1', input, source_sha256: 's', ...started }, ...(end ? [{ seq: 2, type: 'finished', attempt: 1, ...end }] : [])], { goal: 'g', sources, hash })[0].reason
  assert.equal(nextCalls([], { goal: 'g', sources, hash })[0].reason, 'not run yet')
  assert.equal(reason({}), 'its last call ended without a result')
  assert.equal(reason({}, { outcome: 'unknown' }), 'its last call ended without a result')
  assert.equal(reason({}, { outcome: 'failed' }), 'its last call failed')
  assert.equal(reason({}, { outcome: 'stopped' }), 'its last call was stopped')
  assert.equal(reason({ input: 'old' }, { outcome: 'passed' }), 'the prompt changed')
  assert.equal(reason({ input: 'old', source_sha256: undefined }, { outcome: 'passed' }), 'the source or the prompt changed')
  const reverted = [{ seq: 1, type: 'started', step: 'source 1', input, source_sha256: 's' }, { seq: 2, type: 'finished', attempt: 1, outcome: 'rejected' }, { seq: 3, type: 'started', step: 'source 1', input: 'edited', source_sha256: 'e' }, { seq: 4, type: 'finished', attempt: 3, outcome: 'passed', result: [] }]
  assert.equal(nextCalls(reverted, { goal: 'g', sources, hash })[0].reason, 'the source changed')
  assert.deepEqual(nextCalls([{ seq: 1, type: 'started', step: 'source 1', input }, { seq: 2, type: 'finished', attempt: 1, outcome: 'passed', result: [] }], { goal: 'g', sources, hash }), [])
})

test('recorded model answers still get the same verdict', () => {
  const { sources, report, refused_sentence: refused } = JSON.parse(readFileSync(new URL('fixtures/report-answers.json', import.meta.url), 'utf8'))
  const claims = sources.flatMap(({ number, text, facts }) => {
    const parsed = parseClaims(JSON.stringify(facts.map(({ text, quote }) => ({ text, quote }))), text, number)
    assert.deepEqual(parsed, facts)
    return parsed
  })
  assert.doesNotThrow(() => checkReport(report, claims))
  assert.throws(() => checkReport(`${report}\n\n${refused}`, claims), new RegExp(`no source for: ${refused.slice(0, 20)}`))
})
