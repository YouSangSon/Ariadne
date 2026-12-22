import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const startedAt = (pid) => spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
export const alive = ({ pid, process_started }) => { const now = startedAt(pid); return now !== '' && now === process_started }

/** Text in, text out: the model gets no tools, so a run that dies has no side effect except its cost. */
export function claudeText({ command, model, effort, timeout }) {
  return ({ prompt, allowance_usd, onStart, stopped }) => new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), 'ariadne-task-'))
    const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    const child = spawn(command, ['-p', '--model', model, '--effort', effort, '--output-format', 'json', '--tools', '', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk', '--max-budget-usd', String(allowance_usd)],
      { cwd, env: { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, stdio: ['pipe', 'pipe', 'ignore'] })
    let output = '', ended
    const end = (outcome, reason) => { ended ??= { outcome, reason }; child.kill('SIGKILL') }
    const timer = setTimeout(() => end('failed', `no answer within ${timeout / 1000}s`), timeout)
    const poll = setInterval(() => { if (stopped()) end('stopped', 'stop requested') }, 300)
    let settled = false
    const settle = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer); clearInterval(poll); rmSync(cwd, { recursive: true, force: true })
      let result
      try { result = JSON.parse(output); if (Array.isArray(result)) result = result.findLast((event) => event.type === 'result') } catch { /* no result: usage stays unknown */ }
      const models = Object.values(result?.modelUsage ?? {})
      const sum = (pick) => models.length ? models.reduce((total, usage) => total + pick(usage), 0) : undefined
      const seen = {
        cost_usd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : undefined,
        input_tokens: sum((usage) => usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens), output_tokens: sum((usage) => usage.outputTokens),
      }
      if (ended) resolve({ ...ended, ...seen })
      else if (error || result?.subtype !== 'success' || result.is_error || typeof result.result !== 'string') resolve({ outcome: 'failed', reason: error?.message ?? result?.subtype ?? 'the model process gave no result', ...seen })
      else resolve({ outcome: 'answered', text: result.result, ...seen })
    }
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stdin.on('error', () => {})
    child.once('error', settle)
    child.once('close', () => settle())
    if (child.pid) onStart({ pid: child.pid, process_started: startedAt(child.pid) })
    child.stdin.end(prompt)
  })
}
