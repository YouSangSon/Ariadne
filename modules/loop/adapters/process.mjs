import { spawn, spawnSync } from 'node:child_process'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

// lstart is text in the local time zone and language, so both are fixed to compare runs from different shells.
export function startedAt(pid) {
  const { error, stdout } = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' } })
  if (error) throw new Error(`cannot check processes with ps: ${error.message}`)
  return stdout.trim()
}
const signalGroup = (pid, signal) => { try { return process.kill(-pid, signal) } catch (error) { return error.code === 'EPERM' } }
/** The model leads its own process group, so a child left behind by a wrapper still counts as alive. */
export const alive = ({ pid, process_started }) => signalGroup(pid, 0) && ['', process_started].includes(startedAt(pid))
export const endGroup = ({ pid }) => signalGroup(pid, 'SIGKILL')

export const cleanEnv = () => Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))

/** Runs one command in its own process group until it ends, times out, is stopped or is interrupted. `ended` says which of the last three. */
export function runProcess(command, args, { cwd, env, input = '', stdout = 'pipe', stderr = 'ignore', timeout, stopped, onStart }) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(command, args, { cwd, env, stdio: ['pipe', stdout, stderr], detached: true }) } catch (error) { return resolve({ error, output: '' }) }
    let output = '', ended
    const end = (outcome, reason) => { ended ??= { outcome, reason }; if (child.pid) endGroup(child); child.stdout?.destroy() }
    const interrupt = () => end('stopped', 'interrupted')
    for (const signal of SIGNALS) process.on(signal, interrupt)
    const timer = setTimeout(() => end('failed', `no answer within ${timeout / 1000}s`), timeout)
    const poll = setInterval(() => { if (stopped()) end('stopped', 'stop requested') }, 300)
    let settled = false
    const settle = (error, code) => {
      if (settled) return
      settled = true
      clearTimeout(timer); clearInterval(poll); for (const signal of SIGNALS) process.off(signal, interrupt)
      if (child.pid) endGroup(child)
      resolve({ ended, error, code, output, pid: child.pid })
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.stdin.on('error', () => {})
    child.once('error', (error) => settle(error))
    child.once('close', (code) => settle(undefined, code))
    if (child.pid) onStart?.({ pid: child.pid, process_started: startedAt(child.pid) })
    child.stdin.end(input)
  })
}
