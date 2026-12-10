// Runs the official MCP conformance suite against the composed Go Memory server (runtime/go/cmd/memory-conformance).
// Exits 0 when every failure is in the reviewed baseline and no baseline entry passes, 1 otherwise, 2 on a harness error.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { runCommand } from '../lib/command.mjs'

const SUITE = '@modelcontextprotocol/conformance@0.1.16'
const SPEC_VERSION = '2025-11-25'

const args = process.argv.slice(2)
if (!(args.length === 0 || args.length === 2 && args[0] === '--output-dir')) {
  console.error('usage: node scripts/memory-mcp-conformance.mjs [--output-dir DIR]')
  process.exit(2)
}
const root = realpathSync(new URL('..', import.meta.url))
const baseline = join(root, 'contracts/memory/mcp-conformance/expected-failures.yaml')
const work = mkdtempSync(join(tmpdir(), 'ariadne-mcp-conformance-'))
const output = args.length ? resolve(args[1]) : join(work, 'results')

let server
const stopServer = () => { if (server && server.exitCode === null && server.signalCode === null) server.kill('SIGTERM') }
// The handlers keep this process alive through a signal so the finally block below still stops the server and
// removes the work directory; runCommand forwards the same signal to the build or the suite.
const interrupt = (signal) => { process.exitCode = 128 + (signal === 'SIGINT' ? 2 : 15); stopServer() }
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)

async function serverURL(child) {
  const lines = createInterface({ input: child.stdout })
  const timer = setTimeout(stopServer, 30_000)
  try {
    for await (const line of lines) return line.trim()
    throw new Error(`the server exited before printing its URL (${child.exitCode ?? child.signalCode})`)
  } finally {
    clearTimeout(timer)
  }
}

try {
  const binary = join(work, 'memory-conformance')
  const built = await runCommand('go', ['build', '-mod=readonly', '-o', binary, './cmd/memory-conformance'], { cwd: join(root, 'runtime/go') })
  if (built !== 0) throw new Error(`go build exited ${built}`)
  if (process.exitCode === undefined) {
    server = spawn(binary, [], { stdio: ['ignore', 'pipe', 'inherit'] })
    const url = await serverURL(server)
    console.log(`memory-mcp-conformance: ${SUITE} against ${url}, spec ${SPEC_VERSION}, results ${output}`)
    const code = await runCommand('npx', [
      '--yes', SUITE, 'server', '--url', url, '--spec-version', SPEC_VERSION, '--expected-failures', baseline, '-o', output,
    ], { cwd: work })
    process.exitCode ??= code
  }
} catch (error) {
  console.error(`memory-mcp-conformance: ${error.message}`)
  process.exitCode ??= 2
} finally {
  if (server) {
    stopServer()
    const exited = server.exitCode !== null || server.signalCode !== null ? null : once(server, 'exit')
    const kill = setTimeout(() => server.kill('SIGKILL'), 15_000)
    await exited
    clearTimeout(kill)
  }
  rmSync(work, { recursive: true, force: true })
}
