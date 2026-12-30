import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { scrub } from '../../lib/scrub.mjs'
import { changeFolders, repositoryRoot, uncommitted } from './adapters/change-folders.mjs'
import { almostFull, claudeEdit, quoted, sandboxedCheck, SHARED } from './adapters/change-sandbox.mjs'
import { claudeText } from './adapters/claude-text.mjs'
import { alive, endRecorded } from './adapters/process.mjs'
import { changeResult, nextChangeCalls, SRT_VERSION } from './change.mjs'
import { runChange } from './change-task.mjs'
import { runReport } from './report-task.mjs'
import { nextCalls, openAttempts, taskState, usage } from './report.mjs'
import { openJournal } from './task-journal.mjs'

const USAGE = `Usage:
  Ariadne task run --workspace <dir> --goal <text> --source <file> [--source <file> ...]
                   --model <id> --max-budget-usd <total> [--effort medium] [--timeout-seconds <n>]
  Ariadne task run --workspace <dir> --goal <text> --repo <dir> --check <command>
                   --model <id> --max-budget-usd <total> [--effort medium] [--timeout-seconds <n>]
                   [--include <path> ...] [--protect <path> ...] [--allow-change <path> ...]
  Ariadne task status|stop --workspace <dir>
  Ariadne task resume --workspace <dir> [--max-budget-usd <total>] [--timeout-seconds <n>] [--allow-change <path> ...]

run and resume send the source files, or the repository files that the model opens, to the model provider and use paid calls.
With --repo the result is change.patch. The model and the check work in sandboxed copies; the repository is not changed.
--timeout-seconds limits each model call and each check: 300 for a report, 1800 with --repo, at most 3600. resume keeps it.`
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
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw) } catch { throw new Error(`${path} must be UTF-8 text`) }
  return { name: basename(path), sha256: hash(raw), text: scrub(text).text }
}

// Paths below the repository, as Git names them.
const inside = (path) => {
  const clean = posix.normalize(path).replace(/\/$/, '')
  if (isAbsolute(path) || !path.trim() || /^\.{1,2}(\/|$)|(^|\/)\.git(\/|$)/i.test(clean)) throw new Error(`${path} must be a path inside the repository`)
  return clean
}
// The programs start in a folder that the model wrote, so a relative path must not be looked up there.
const program = (command) => command.includes('/') ? resolve(command) : command
const contains = (folder, path) => { const rest = relative(folder, path); return !rest || !(rest.startsWith('..') || isAbsolute(rest)) }

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    workspace: { type: 'string' }, goal: { type: 'string' }, source: { type: 'string', multiple: true }, model: { type: 'string' }, effort: { type: 'string' },
    repo: { type: 'string' }, check: { type: 'string' }, include: { type: 'string', multiple: true }, protect: { type: 'string', multiple: true }, 'allow-change': { type: 'string', multiple: true }, srt: { type: 'string', default: 'srt' },
    'max-budget-usd': { type: 'string' }, 'timeout-seconds': { type: 'string' }, claude: { type: 'string', default: 'claude' }, help: { type: 'boolean', short: 'h' },
  } })
  const [action, ...rest] = positionals
  if (values.help || !action) { console.log(USAGE); return 0 }
  if (!['run', 'status', 'stop', 'resume'].includes(action) || rest.length || !values.workspace?.trim()) throw new Error(USAGE)
  if (action !== 'run' && ['goal', 'source', 'repo', 'check', 'include', 'protect', 'model', 'effort'].some((name) => values[name])) throw new Error('goal, sources, repository, check, model and effort are fixed by run; use a new workspace to change them')
  const budget = values['max-budget-usd'] === undefined ? undefined : Number(values['max-budget-usd'])
  if (budget !== undefined && !(budget > 0 && Number.isFinite(budget))) throw new Error('--max-budget-usd must be a positive number')
  const seconds = values['timeout-seconds'] === undefined ? undefined : Number(values['timeout-seconds'])
  if (seconds !== undefined && !(seconds > 0 && seconds <= 3600)) throw new Error('--timeout-seconds must be between 1 and 3600')
  const allow = (values['allow-change'] ?? []).map(inside)
  if (allow.length && !['run', 'resume'].includes(action)) throw new Error(USAGE)
  // The only settings that resume can change.
  const given = { ...(budget !== undefined && { budget_usd: budget }), ...(seconds !== undefined && { timeout_seconds: seconds }) }

  const workspace = resolve(values.workspace), state = join(workspace, '.ariadne-task')
  let configured
  if (action === 'run') {
    if (!values.goal?.trim() || !values.model || budget === undefined || !values.source?.length === !values.repo) throw new Error(USAGE)
    if (values.repo ? !values.check?.trim() : ['check', 'include', 'protect', 'allow-change'].some((name) => values[name])) throw new Error(USAGE)
    configured = { goal: values.goal, model: values.model, effort: values.effort ?? 'medium' }
  } else if (!existsSync(join(state, 'task.sqlite'))) throw new Error(`no task in ${workspace}`)
  if (values.repo) {
    const repo = realpathSync(repositoryRoot(resolve(values.repo)))
    Object.assign(configured, { repo, check: values.check, include: (values.include ?? []).map(inside), protect: (values.protect ?? []).map(inside), allow })
    if (contains(repo, workspace)) throw new Error('--workspace must be outside the repository')
  } else if (configured) {
    const sources = values.source.map((path) => resolve(path))
    if (new Set(sources).size !== sources.length) throw new Error('a source is listed twice')
    sources.forEach(readSource)
    configured.sources = sources
  }
  const outputOf = (config) => join(workspace, config?.repo ? 'change.patch' : 'report.md')
  // From the top: in a folder below it, Git leaves out the files of a patch that lie outside that folder and still reports success.
  // JSON doubles a backslash, and quoting a path with an apostrophe needs one, so the command is also printed as it is.
  const applyOf = (config) => {
    const command = `git -C ${quoted(config.repo)} apply ${quoted(outputOf(config))}`
    if (command.includes('\\')) console.error(`apply the patch with: ${command}`)
    return command
  }
  if (configured && existsSync(outputOf(configured))) throw new Error(`${outputOf(configured)} already exists; choose another workspace`)

  const journal = openJournal(state)
  // A copied or received folder is a new folder, so the source paths recorded in it are never sent on its word.
  const folder = () => { const { ino, birthtimeNs } = statSync(state, { bigint: true }); return `${ino}:${birthtimeNs}` }
  const configuration = () => journal.events().findLast((event) => event.type === 'configured')
  const current = () => {
    const done = journal.events().findLast((event) => event.type === 'completed'), config = configuration(), output = outputOf(config)
    try { if (config.repo) return hash(readFileSync(output)) === done.patch_sha256 } catch { return false }
    try { return hash(readFileSync(output)) === done.report_sha256 && config.sources.every((path, index) => readSource(path).sha256 === done.sources[index]) } catch { return false }
  }
  const lock = action === 'stop' ? null : journal.lock()
  try {
    if (action === 'stop') {
      const before = journal.lock()
      before?.release()
      journal.add('stop')
      const idle = journal.lock()
      if (idle) { try { if (taskState(journal.events(), { running: false, current: true }) !== 'completed') journal.add('stopped', { reason: 'stop requested' }) } finally { idle.release() } }
      const orphan = idle && openAttempts(journal.events()).find((attempt) => attempt.pid && alive(attempt))
      console.log(orphan ? `no run is active, but its model process is still alive (pid ${orphan.pid})` : before && idle ? 'no run is active; nothing was interrupted' : 'stop requested')
      return 0
    }
    if (action === 'status') {
      const events = journal.events(), last = events.at(-1)
      const task = taskState(events, { running: !lock, current: current() })
      const config = configuration(), output = outputOf(config), shown = ['completed', 'stale'].includes(task) ? output : undefined
      const next = () => {
        if (!lock || !config) return {}
        if (config.folder !== folder()) return { next_blocked: MOVED }
        if (config.repo) return { next_calls: nextChangeCalls(events) }
        const orphan = openAttempts(events).find((attempt) => attempt.pid && alive(attempt))
        if (orphan) return { next_blocked: `the model process of an earlier run is still alive (pid ${orphan.pid})` }
        try { return { next_calls: nextCalls(events, { goal: config.goal, sources: config.sources.map(readSource), hash }) } } catch (error) { return { next_blocked: `cannot read a source: ${error.message}` } }
      }
      console.log(JSON.stringify({ state: task, reason: ['blocked', 'stopped'].includes(last?.type) ? last.reason : undefined, ...(config?.repo ? { patch: shown, apply: task === 'completed' && config.folder === folder() ? applyOf(config) : undefined, ...changeResult(events) } : { report: shown }), ...next(), ...usage(events) }, null, 2))
      return 0
    }
    if (!lock) throw new Error('another process is running this task')
    const previous = configuration()
    if (action === 'run' && previous) throw new Error('this workspace already holds a task; use resume')
    if (action === 'resume' && !previous) throw new Error('the task was never configured; use run')
    if (action === 'resume' && previous.folder !== folder()) throw new Error(MOVED)
    if (action === 'resume' && allow.length) {
      if (!previous.repo) throw new Error('--allow-change needs a task with --repo')
      given.allow = [...previous.allow, ...allow]
    }
    const task = { ...previous, ...configured, ...given, folder: folder() }, { model, effort, repo } = task, output = outputOf(task)
    const hide = (text) => scrub(text).text, report = (line) => console.error(hide(line))
    const timeout = (task.timeout_seconds ?? (repo ? 1800 : 300)) * 1000
    const start = () => {
      if (configured || Object.keys(given).length) journal.add('configured', task)
      journal.add('opened')
    }
    let finished
    if (repo) {
      const real = realpathSync(workspace), place = { workspace: real, state: join(real, '.ariadne-task'), include: task.include }
      if (SHARED.some((path) => contains(path, real))) throw new Error(`the sandboxes close ${real}; choose a --workspace outside the shared temporary folders`)
      if (contains(repo, real)) throw new Error('--workspace must be outside the repository')
      const ask = claudeEdit({ command: program(values.claude), model, effort, timeout, workspace: real, repo })
      const check = sandboxedCheck({ command: program(values.srt), version: SRT_VERSION, timeout, workspace: real, repo, scrub: hide })
      if (configured) {
        task.base = changeFolders(place).prepare(repo)
        const count = uncommitted(repo)
        if (count) report(`${count} changes are not committed, so they are not in the copy`)
      }
      report('the model\'s commands and the check have no outside network, but they can reach local services on this computer, such as a database without a password')
      start()
      finished = await runChange({ journal, folders: changeFolders({ ...place, base: task.base }), ask, check, diskFull: () => almostFull(real), endRecorded, report, scrub: hide })
    } else {
      start()
      finished = await runReport({
        journal, readSource, alive, hash, report, ask: claudeText({ command: values.claude, model, effort, timeout }),
        writeReport: (text) => {
          const temporary = join(state, `report-${randomUUID()}.tmp`)
          try { writeFileSync(temporary, text, { flag: 'wx' }); renameSync(temporary, output) } finally { rmSync(temporary, { force: true }) }
        },
      })
    }
    const result = finished === 'completed' && !current() ? 'stale' : finished
    console.log(JSON.stringify({ state: result, ...(repo ? { patch: finished === 'completed' ? output : undefined, apply: result === 'completed' ? applyOf(task) : undefined, ...changeResult(journal.events()) } : { report: finished === 'completed' ? output : undefined }), ...usage(journal.events()) }, null, 2))
    return result === 'completed' ? 0 : 1
  } finally { lock?.release(); journal.close() }
}

main().then((code) => { process.exitCode = code }, (error) => { console.error(`Ariadne task: ${scrub(error.message).text}`); process.exitCode = 2 })
