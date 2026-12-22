import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { scrub } from '../../lib/scrub.mjs'
import { alive, claudeText } from './adapters/claude-text.mjs'
import { runReport } from './report-task.mjs'
import { nextCalls, openAttempts, taskState, usage } from './report.mjs'
import { openJournal } from './task-journal.mjs'

const USAGE = `Usage:
  Ariadne task run --workspace <dir> --goal <text> --source <file> [--source <file> ...]
                   --model <id> --max-budget-usd <total> [--effort medium]
  Ariadne task status|stop --workspace <dir>
  Ariadne task resume --workspace <dir> [--max-budget-usd <total>]

run and resume send the source files to the model provider and use paid calls.`
const MOVED = 'this task was created in another folder; start a new one with run'
const MAX_SOURCE = 256 * 1024
const hash = (text) => createHash('sha256').update(text).digest('hex')

function readSource(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  let raw
  try {
    const stat = fstatSync(fd)
    if (stat.isFile() && stat.size <= MAX_SOURCE) raw = readFileSync(fd)
  } finally { closeSync(fd) }
  if (!raw || raw.length > MAX_SOURCE) throw new Error(`${path} must be a file of at most 256 KiB`)
  return { name: basename(path), sha256: hash(raw), text: scrub(new TextDecoder('utf-8', { fatal: true }).decode(raw)).text }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    workspace: { type: 'string' }, goal: { type: 'string' }, source: { type: 'string', multiple: true }, model: { type: 'string' }, effort: { type: 'string' },
    'max-budget-usd': { type: 'string' }, 'timeout-seconds': { type: 'string', default: '300' }, claude: { type: 'string', default: 'claude' }, help: { type: 'boolean', short: 'h' },
  } })
  const [action, ...rest] = positionals
  if (values.help || !action) { console.log(USAGE); return 0 }
  if (!['run', 'status', 'stop', 'resume'].includes(action) || rest.length || !values.workspace?.trim()) throw new Error(USAGE)
  if (action !== 'run' && (values.goal || values.source || values.model || values.effort)) throw new Error('goal, sources, model and effort are fixed by run; use a new workspace to change them')
  const budget = values['max-budget-usd'] === undefined ? undefined : Number(values['max-budget-usd'])
  if (budget !== undefined && !(budget > 0 && Number.isFinite(budget))) throw new Error('--max-budget-usd must be a positive number')
  const timeout = Number(values['timeout-seconds']) * 1000
  if (!(timeout > 0 && timeout <= 3_600_000)) throw new Error('--timeout-seconds must be between 1 and 3600')

  const workspace = resolve(values.workspace), state = join(workspace, '.ariadne-task'), output = join(workspace, 'report.md')
  let configured
  if (action === 'run') {
    if (!values.goal?.trim() || !values.source?.length || !values.model || budget === undefined) throw new Error(USAGE)
    const sources = values.source.map((path) => resolve(path))
    if (new Set(sources).size !== sources.length) throw new Error('a source is listed twice')
    sources.forEach(readSource)
    configured = { goal: values.goal, sources, model: values.model, effort: values.effort ?? 'medium', budget_usd: budget }
    if (existsSync(output)) throw new Error(`${output} already exists; choose another workspace`)
  } else if (!existsSync(join(state, 'task.sqlite'))) throw new Error(`no task in ${workspace}`)

  const journal = openJournal(state)
  // A copied or received folder is a new folder, so the source paths recorded in it are never sent on its word.
  const folder = () => { const { ino, birthtimeNs } = statSync(state, { bigint: true }); return `${ino}:${birthtimeNs}` }
  const current = () => {
    const done = journal.events().findLast((event) => event.type === 'completed'), config = journal.events().findLast((event) => event.type === 'configured')
    try { return hash(readFileSync(output)) === done.report_sha256 && config.sources.every((path, index) => readSource(path).sha256 === done.sources[index]) } catch { return false }
  }
  const lock = action === 'stop' ? null : journal.lock()
  try {
    if (action === 'stop') {
      journal.add('stop')
      const idle = journal.lock()
      if (idle) { try { if (taskState(journal.events(), { running: false, current: true }) !== 'completed') journal.add('stopped', { reason: 'stop requested' }) } finally { idle.release() } }
      const orphan = idle && openAttempts(journal.events()).find((attempt) => attempt.pid && alive(attempt))
      console.log(orphan ? `no run is active, but its model process is still alive (pid ${orphan.pid})` : idle ? 'no run is active; nothing was interrupted' : 'stop requested')
      return 0
    }
    if (action === 'status') {
      const events = journal.events(), last = events.at(-1)
      const task = taskState(events, { running: !lock, current: current() })
      const config = events.findLast((event) => event.type === 'configured')
      const next = () => {
        if (!lock || !config) return {}
        if (config.folder !== folder()) return { next_blocked: MOVED }
        const orphan = openAttempts(events).find((attempt) => attempt.pid && alive(attempt))
        if (orphan) return { next_blocked: `the model process of an earlier run is still alive (pid ${orphan.pid})` }
        try { return { next_calls: nextCalls(events, { goal: config.goal, sources: config.sources.map(readSource), hash }) } } catch (error) { return { next_blocked: `cannot read a source: ${error.message}` } }
      }
      console.log(JSON.stringify({ state: task, reason: ['blocked', 'stopped'].includes(last?.type) ? last.reason : undefined, report: ['completed', 'stale'].includes(task) ? output : undefined, ...next(), ...usage(events) }, null, 2))
      return 0
    }
    if (!lock) throw new Error('another process is running this task')
    const previous = journal.events().findLast((event) => event.type === 'configured')
    if (action === 'run' && previous) throw new Error('this workspace already holds a task; use resume')
    if (action === 'resume' && !previous) throw new Error('the task was never configured; use run')
    if (action === 'resume' && previous.folder !== folder()) throw new Error(MOVED)
    if (configured || budget !== undefined) journal.add('configured', configured ? { ...configured, folder: folder() } : { ...previous, budget_usd: budget })
    const { model, effort } = configured ?? previous
    journal.add('opened')
    const finished = await runReport({
      journal, readSource, alive, hash, report: (line) => console.error(scrub(line).text), ask: claudeText({ command: values.claude, model, effort, timeout }),
      writeReport: (text) => {
        const temporary = join(state, `report-${randomUUID()}.tmp`)
        try { writeFileSync(temporary, text, { flag: 'wx' }); renameSync(temporary, output) } finally { rmSync(temporary, { force: true }) }
      },
    })
    const result = finished === 'completed' && !current() ? 'stale' : finished
    console.log(JSON.stringify({ state: result, report: finished === 'completed' ? output : undefined, ...usage(journal.events()) }, null, 2))
    return result === 'completed' ? 0 : 1
  } finally { lock?.release(); journal.close() }
}

main().then((code) => { process.exitCode = code }, (error) => { console.error(`Ariadne task: ${scrub(error.message).text}`); process.exitCode = 2 })
