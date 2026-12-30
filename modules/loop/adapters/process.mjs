import { spawn, spawnSync } from 'node:child_process'
import { fstatSync, ftruncateSync, readSync, writeSync } from 'node:fs'
import { delimiter, isAbsolute } from 'node:path'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
const MAX_PRINTED = 64 * 1024 * 1024, KEPT = 1024 * 1024, PRINTED_TOO_MUCH = 'it printed more than 64 MiB'

// lstart is text in the local time zone and language, so both are fixed to compare runs from different shells.
export function startedAt(pid) {
  const { error, stdout } = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' } })
  if (error) throw new Error(`cannot check processes with ps: ${error.message}`)
  return stdout.trim()
}
const signalGroup = (pid, signal) => { try { return process.kill(-pid, signal) } catch (error) { return error.code === 'EPERM' } }
/** The model leads its own process group, so a child left behind by a wrapper still counts as alive. */
export const alive = ({ pid, process_started }) => signalGroup(pid, 0) && ['', process_started].includes(startedAt(pid))
const endGroup = ({ pid }) => signalGroup(pid, 'SIGKILL')
/** Ends the group of a recorded process, but only while its leader is the same process: a number can be used again. */
export const endRecorded = ({ pid, process_started }) => { if (pid && process_started && startedAt(pid) === process_started) endGroup({ pid }) }
/**
 * Ends what a model or a check left running in its folder, such as a server that would answer the next check. One that moved to another folder is not found.
 * They have no terminal, so a process with one is the user's: it is left alone and returned, as are this process and those that started it.
 */
export function endInside(folder) {
  // Without a UTF-8 locale lsof prints other letters as codes, and the folder would never match.
  const env = { PATH: absolutePath(), LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }
  const { stdout } = spawnSync('lsof', ['-nP', '-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'], { encoding: 'utf8', env })
  const kept = [], own = []
  for (let up = process.pid; up > 1; up = Number(spawnSync('ps', ['-o', 'ppid=', '-p', String(up)], { encoding: 'utf8', env }).stdout)) own.push(up)
  let pid
  for (const line of (stdout ?? '').split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    else if (line[0] === 'n' && `${line.slice(1)}/`.startsWith(`${folder}/`)) {
      const tty = spawnSync('ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8', env }).stdout?.trim()
      if (own.includes(pid) || (tty && !/^[?-]+$/.test(tty))) kept.push(pid)
      else try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
  }
  return kept
}
/** A relative entry would find programs in the folder that the model wrote. */
export const absolutePath = () => (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter)

const pick = (names) => Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
export const cleanEnv = () => pick(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR'])
/** What the model program needs in a company network: addresses and paths of certificate files, no keys or passphrases. */
export const networkEnv = () => pick(['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'ANTHROPIC_BASE_URL'])

/** The end of an open file. */
export function tail(fd, max) {
  const { size } = fstatSync(fd), length = Math.min(size, max), bytes = Buffer.alloc(length)
  readSync(fd, bytes, 0, length, size - length)
  return bytes.toString()
}

/**
 * Runs one command in its own process group until it ends, times out, prints too much, meets a `limit`, is stopped or is interrupted.
 * `ended` says why it did not end by itself. Of an output that is too long only the end stays, because errors are there.
 */
export function runProcess(command, args, { cwd, env, input = '', stdout = 'pipe', stderr = 'ignore', timeout, limit, stopped, onStart }) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(command, args, { cwd, env, stdio: ['pipe', stdout, stderr], detached: true }) } catch (error) { return resolve({ error, output: '' }) }
    let output = '', ended
    const files = [...new Set([stdout, stderr])].filter(Number.isInteger), tooLong = (fd) => fstatSync(fd).size > MAX_PRINTED
    const end = (outcome, reason) => { ended ??= { outcome, reason }; if (child.pid) endGroup(child); child.stdout?.destroy() }
    const interrupt = () => end('stopped', 'interrupted')
    for (const signal of SIGNALS) process.on(signal, interrupt)
    const timer = setTimeout(() => end('failed', `no answer within ${timeout / 1000}s`), timeout)
    const poll = setInterval(() => {
      const why = files.some(tooLong) ? PRINTED_TOO_MUCH : limit?.()
      if (why) end('failed', why)
      else if (stopped()) end('stopped', 'stop requested')
    }, 300)
    let settled = false
    const settle = (error, code) => {
      if (settled) return
      settled = true
      clearTimeout(timer); clearInterval(poll); for (const signal of SIGNALS) process.off(signal, interrupt)
      if (child.pid) endGroup(child)
      for (const fd of files.filter(tooLong)) { const kept = tail(fd, KEPT); ftruncateSync(fd); writeSync(fd, kept, 0) }
      resolve({ ended, error, code, output, pid: child.pid })
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { output += chunk; if (output.length > MAX_PRINTED) end('failed', PRINTED_TOO_MUCH) })
    child.stdin.on('error', () => {})
    child.once('error', (error) => settle(error))
    child.once('close', (code) => settle(undefined, code))
    if (child.pid) onStart?.({ pid: child.pid, process_started: startedAt(child.pid) })
    child.stdin.end(input)
  })
}
