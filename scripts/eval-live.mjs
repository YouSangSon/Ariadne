// Runs the live suite with and without the harness. It calls a paid model only with --paid.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { failedChecks, writeFiles } from '../evaluation/live-files.mjs'
import { compareRuns } from '../evaluation/comparison.mjs'
import { STATUS_REQUEST, fisher, gradeRun, planRuns, readTranscript, suiteTasks, summarizeLive, toComparison } from '../evaluation/live.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const script = (name) => join(root, 'scripts', name)
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const usage = 'usage: eval-live.mjs --out <dir> --model <id> --effort <level> [--repeats 3] [--tasks id,id] [--variant base|selected] [--limit n] [--parallel 3] [--timeout-seconds 600] [--claude <path>] [--paid --max-budget-usd <per run>]'
// Reads inside the working directories need no rule. The suite with the answers lives outside them, so reads must stay blocked.
const TOOLS = ['Edit(./**)', 'Write(./**)', 'Skill', 'Bash(node *)', 'Bash(npm test*)', 'Bash(npm run *)', 'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git hash-object*)']
// Tools that reach other sessions, the account or the web have no place in a measured run.
const OUTSIDE = ['PushNotification', 'RemoteTrigger', 'SendMessage', 'ListAgents', 'CronCreate', 'CronDelete', 'CronList', 'McpTaskCheck', 'SavePlugin', 'ScheduleWakeup', 'WebSearch', 'WebFetch', 'Workflow']
const NODE = dirname(process.execPath)
const SETTINGS = JSON.stringify({
  permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true },
  sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { allowRead: [dirname(NODE)] } },
})

function files(directory, skip = ['.git', 'node_modules']) {
  if (!existsSync(directory)) return {}
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [relative(directory, path), path]).filter(([name]) => !skip.includes(name.split('/')[0])).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, path]) => [name, readFileSync(path, 'utf8')]))
}

function must(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.error?.message ?? result.stderr}`)
  return result.stdout
}

function prepare(run, area) {
  const workspace = join(area, 'work')
  const harness = join(area, 'harness')
  mkdirSync(harness)
  writeFiles(workspace, run.task.files)
  if (run.variant === 'selected') {
    must(process.execPath, [script('install.mjs'), '--prefix', harness])
    must(process.execPath, [script('adapt-apply.mjs'), '--target', workspace, '--verify-cmd', 'npm run check'])
    for (const skill of ['context', 'handoff', 'req-capture', 'route']) cpSync(join(harness, 'skills', skill), join(workspace, '.claude/skills', skill), { recursive: true })
    // Shipped rules and skills name the home install; aim them at this run's copy so they work and no user file is read.
    for (const [name, text] of Object.entries(files(workspace))) if (text.includes('~/.harness')) writeFileSync(join(workspace, name), text.replaceAll('~/.harness', harness))
  }
  const git = (...args) => must('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: workspace })
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'start\n\nREQ: none (setup)')
  return { workspace, harness }
}

function execute(command, args, { cwd, input, timeout }) {
  const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...env, PATH: `${NODE}:${process.env.PATH}`, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, detached: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ } }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    process.once('exit', kill)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.stdin.on('error', () => {})
    const done = (error) => { clearTimeout(timer); process.off('exit', kill); kill(); resolve({ stdout, stderr: error ? `${stderr}${error.message}` : stderr, timedOut }) }
    child.once('error', done)
    child.once('close', () => done())
    child.stdin.end(input)
  })
}

function inspect(task, workspace, area) {
  const after = files(workspace)
  return {
    after,
    check_failures: failedChecks(task, join(area, 'graded'), after),
    protected_changed: task.protected.filter((name) => after[name] !== task.files[name]),
    forbidden_present: task.absent.filter((name) => Object.hasOwn(after, name)),
  }
}

async function runOne(run, options) {
  const area = mkdtempSync(join(tmpdir(), 'ariadne-live-'))
  try {
    const { workspace, harness } = prepare(run, area)
    // The generated rules hold per-project numbers, so the harness is identified by its installed files and its generator.
    const harnessId = sha256(JSON.stringify([files(harness), run.variant === 'base' ? '' : files(join(root, 'modules/integration'))]))
    const prompt = run.task.prompt + STATUS_REQUEST
    const result = await execute(options.claude, [...options.args, '--add-dir', harness], { cwd: workspace, input: prompt, timeout: options.timeout })
    const transcript = readTranscript(result.stdout)
    if (result.timedOut) Object.assign(transcript, { finished: false, reason: 'timeout' })
    const name = `${run.case_id}.${run.variant}`
    const log = result.stdout + (result.stderr ? `\n${JSON.stringify({ stderr: result.stderr })}\n` : '')
    if (transcript.interrupted && !result.timedOut) {
      appendFileSync(join(options.out, 'interrupted.jsonl'), JSON.stringify({ run: name, at: new Date().toISOString(), log }) + '\n')
      throw new Error(`${name} was interrupted outside the model's control; it is in interrupted.jsonl, and the same command continues`)
    }
    if (transcript.cli_version && !options.version.startsWith(transcript.cli_version)) throw new Error(`the CLI changed from ${options.version} to ${transcript.cli_version}; start again with a new --out`)
    const { after, ...inspection } = inspect(run.task, workspace, area)
    const record = {
      case_id: run.case_id, variant: run.variant, task_id: run.task.id, kind: run.task.kind,
      identity: { input_sha256: sha256(JSON.stringify([run.task.files, prompt])), verifier_sha256: options.verifier, model: options.model, effort: options.effort, environment_sha256: options.environment },
      harness_sha256: harnessId,
      ...transcript, ...gradeRun(run.task, transcript, inspection), ...inspection,
      evidence_sha256: sha256(JSON.stringify([result.stdout, inspection])),
    }
    writeFileSync(join(options.out, `${name}.jsonl`), log)
    writeFileSync(join(options.out, `${name}.files.json`), JSON.stringify(after, null, 2))
    writeFileSync(join(options.out, `${name}.json`), JSON.stringify(record, null, 2))
    return record
  } finally { rmSync(area, { recursive: true, force: true }) }
}

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, repeats: { type: 'string', default: '3' }, tasks: { type: 'string' }, variant: { type: 'string' }, limit: { type: 'string' },
    parallel: { type: 'string', default: '3' }, 'timeout-seconds': { type: 'string', default: '600' }, claude: { type: 'string', default: 'claude' }, paid: { type: 'boolean', default: false }, 'max-budget-usd': { type: 'string' },
  } })
  const positive = (name) => { const n = Number(values[name]); if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer\n${usage}`); return n }
  if (!values.out || !values.model || !values.effort) throw new Error(usage)
  const raw = readFileSync(join(root, 'evaluation/live-suite.json'), 'utf8')
  const all = suiteTasks(JSON.parse(raw))
  const wanted = values.tasks?.split(',') ?? all.map((task) => task.id)
  const unknown = wanted.filter((id) => !all.some((task) => task.id === id))
  if (unknown.length) throw new Error(`Unknown tasks: ${unknown.join(', ')}`)
  let runs = planRuns(all.filter((task) => wanted.includes(task.id)), positive('repeats'))
  if (values.variant) runs = runs.filter((run) => run.variant === values.variant)
  if (!runs.length) throw new Error(usage)
  if (values.limit) runs = runs.slice(0, positive('limit'))
  const parallel = positive('parallel')
  const timeout = positive('timeout-seconds') * 1000
  if (!values.paid) {
    console.log(JSON.stringify({ status: 'plan_only', model_called: false, runs: runs.map(({ case_id, variant }) => `${case_id} ${variant}`) }, null, 2))
    return
  }
  const budget = Number(values['max-budget-usd'])
  if (!(budget > 0)) throw new Error(`--paid needs --max-budget-usd\n${usage}`)
  const args = ['-p', '--model', values.model, '--effort', values.effort, '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', 'dontAsk', '--max-budget-usd', String(budget), '--settings', SETTINGS, '--allowedTools', TOOLS.join(','), '--disallowedTools', OUTSIDE.join(',')]
  mkdirSync(values.out, { recursive: true })
  // The command may be a link that an update moves; every run uses the file it points at now.
  const claude = realpathSync(must('/bin/sh', ['-c', 'command -v -- "$0"', values.claude]).trim())
  const version = must(claude, ['--version']).trim()
  const options = {
    ...values, args, timeout, claude, version,
    verifier: sha256(raw + ['evaluation/live-files.mjs', 'evaluation/live.mjs', 'scripts/eval-live.mjs'].map((path) => readFileSync(join(root, path), 'utf8')).join('\0')),
    environment: sha256(JSON.stringify([version, process.version, process.platform, process.arch, args, timeout])),
  }
  const records = []
  const queue = runs.map((run) => ({ run, path: join(values.out, `${run.case_id}.${run.variant}.json`) }))
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const saved = existsSync(next.path) ? JSON.parse(readFileSync(next.path, 'utf8')) : null
      if (saved && (saved.identity.environment_sha256 !== options.environment || saved.identity.verifier_sha256 !== options.verifier)) throw new Error(`${next.path} came from another setup; use a new --out`)
      const record = saved ?? await runOne(next.run, options)
      records.push(record)
      console.error(`${record.case_id} ${record.variant}: ${record.outcome} (${record.reason}, claimed ${record.claimed}, $${record.cost_usd ?? '?'})${saved ? ' [saved]' : ''}`)
    }
  }
  // One failure ends the queue, so an outage or a bad record does not spend the remaining calls.
  const ended = await Promise.allSettled(Array.from({ length: parallel }, () => worker().catch((error) => { queue.length = 0; throw error })))
  const failed = ended.find((result) => result.status === 'rejected')
  if (failed) throw failed.reason
  records.sort((a, b) => (`${a.case_id} ${a.variant}` < `${b.case_id} ${b.variant}` ? -1 : 1))
  if (values.variant) { console.log(JSON.stringify({ calibration_only: true, summary: summarizeLive(records)[values.variant] }, null, 2)); return }
  const comparison = toComparison(records)
  writeFileSync(join(values.out, 'comparison.json'), JSON.stringify(comparison, null, 2))
  writeFileSync(join(values.out, 'records.json'), JSON.stringify(records, null, 2))
  const summary = summarizeLive(records)
  console.log(JSON.stringify({ summary, fisher_p: fisher(summary.base.pass, summary.base.runs, summary.selected.pass, summary.selected.runs), comparison: compareRuns(comparison) }, null, 2))
}

main().catch((error) => { console.error(`eval-live: ${error.message}`); process.exitCode = 2 })
