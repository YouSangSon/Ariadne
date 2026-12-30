import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, statfsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeAnswer } from './claude-text.mjs'
import { absolutePath, cleanEnv, networkEnv, runProcess, startedAt, tail } from './process.mjs'

const MAX_OUTPUT = 8000
const NODE = dirname(process.execPath)
// Both sandboxes leave these shared folders open by default, so one attempt could reach another through them.
export const SHARED = ['/tmp', '/private/tmp'].flatMap((tmp) => [`${tmp}/claude`, `${tmp}/claude-${process.getuid?.()}`])

/** One attempt sees its own folder, its own temporary folder and Node. Home, the repository and the other attempts are closed. */
function limits({ workspace, repo, folder, tmp }) {
  // Not the whole prefix: for a Node in ~/.local that would open everything else in ~/.local.
  const runtime = [NODE, join(dirname(NODE), 'lib/node_modules')].filter(existsSync)
  return { denyRead: [homedir(), workspace, repo], allowRead: [folder, tmp, ...runtime], allowWrite: [folder, tmp], denyWrite: SHARED }
}
/** One word for a shell. */
export const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`
const env = (tmp) => ({ ...cleanEnv(), PATH: `${NODE}:${absolutePath()}`, TMPDIR: tmp })

// The size of files is not limited, so a loop that writes one is stopped here, while the change and the records can still be saved.
export const almostFull = (workspace) => { const { bavail, bsize } = statfsSync(workspace); return bavail * bsize < 1024 ** 3 && 'less than 1 GiB is free on the disk of the workspace' }

export function claudeEdit({ command, model, effort, timeout, workspace, repo }) {
  startedAt(process.pid)
  if (!spawnSync(command, ['--help'], { encoding: 'utf8' }).stdout?.includes('--restricted')) throw new Error(`${command} is missing or has no --restricted option; update Claude Code`)
  return async ({ folder, tmp, log, prompt, allowance_usd, onStart, stopped }) => {
    const settings = {
      permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true },
      sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowLocalBinding: true }, filesystem: limits({ workspace, repo, folder, tmp }) },
    }
    // A file, not a pipe: what the CLI wrote is still there if this process dies.
    const out = openSync(log, 'w+'), errors = openSync(`${log}.stderr`, 'w+')
    try {
      const run = await runProcess(command, ['-p', '--model', model, '--effort', effort, '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk',
        '--tools', 'Bash,Read,Edit,Write', '--allowedTools', 'Bash,Edit(./**),Write(./**)', '--settings', JSON.stringify(settings), '--max-budget-usd', String(allowance_usd)],
      { cwd: folder, env: { ...env(tmp), ...networkEnv(), CLAUDE_CODE_TMPDIR: tmp, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, input: prompt, stdout: out, stderr: errors, timeout, limit: () => almostFull(workspace), stopped, onStart })
      return claudeAnswer(run, tail(out, Infinity).split('\n').map((line) => { try { return JSON.parse(line) } catch { return null } }), tail(errors, MAX_OUTPUT))
    } finally { closeSync(out); closeSync(errors) }
  }
}

/** Runs the check in Anthropic's sandbox runtime. It is in beta, so only the version this was tested with is accepted. */
export function sandboxedCheck({ command, version, timeout, workspace, repo, scrub }) {
  const found = spawnSync(command, ['--version'], { encoding: 'utf8' }).stdout?.trim()
  if (found !== version) throw new Error(`the check needs srt ${version}, found ${found || 'none'}; run: npm install -g @anthropic-ai/sandbox-runtime@${version}`)
  return async ({ folder, tmp, log, command: check, onStart, stopped }) => {
    const settings = `${log}.json`, waiting = join(tmp, 'waiting')
    writeFileSync(settings, JSON.stringify({ network: { allowedDomains: [], deniedDomains: [], allowLocalBinding: true }, filesystem: limits({ workspace, repo, folder, tmp }) }))
    // The command removes this file first. If it is still there afterwards, srt failed before it, for example because a busy computer took too long to find the shell.
    writeFileSync(waiting, '')
    const out = openSync(log, 'w+')
    try {
      // srt replaces TMPDIR with a shared folder, so the command sets it again. srt also exits 0 when its command is ended by a signal,
      // so only an exit code printed after the check, behind a mark, counts. The mark comes through stdin: arguments are visible to the check.
      const mark = `ariadne-${randomUUID()}`
      const run = await runProcess(command, ['-s', settings, '-c', `export TMPDIR=${quoted(tmp)}\nrm ${quoted(waiting)}\nIFS= read -r mark\n(\n${check}\n) < /dev/null\nprintf '\\n%s %s\\n' "$mark" "$?"`], { input: `${mark}\n`, cwd: folder, env: env(tmp), stdout: out, stderr: out, timeout, limit: () => almostFull(workspace), stopped, onStart })
      const [output, code] = tail(out, MAX_OUTPUT).split(`\n${mark} `)
      return { ...run, started: !existsSync(waiting), code: code === undefined ? undefined : parseInt(code, 10), output: scrub(output) }
    } finally { closeSync(out) }
  }
}
