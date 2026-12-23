import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanEnv, runProcess, startedAt } from './process.mjs'

/** Turns the last result event of the CLI into an outcome. A cost that was not observed stays undefined. */
export function claudeAnswer({ ended, error, pid }, events) {
  const result = events.findLast((event) => event?.type === 'result')
  const models = Object.values(result?.modelUsage ?? {})
  const sum = (pick) => models.length ? models.reduce((total, usage) => total + pick(usage), 0) : undefined
  const seen = {
    cost_usd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : pid ? undefined : 0,
    input_tokens: sum((usage) => usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens), output_tokens: sum((usage) => usage.outputTokens),
  }
  if (ended) return { ...ended, ...seen }
  if (error || result?.subtype !== 'success' || result.is_error || typeof result.result !== 'string') return { outcome: 'failed', reason: error?.message ?? result?.subtype ?? 'the model process gave no result', ...seen }
  return { outcome: 'answered', text: result.result, ...seen }
}

/** Text in, text out: the model gets no tools, so a run that dies has no side effect except its cost. */
export function claudeText({ command, model, effort, timeout }) {
  startedAt(process.pid)
  return async ({ prompt, allowance_usd, onStart, stopped }) => {
    const cwd = mkdtempSync(join(tmpdir(), 'ariadne-task-'))
    try {
      const run = await runProcess(command, ['-p', '--model', model, '--effort', effort, '--output-format', 'json', '--tools', '', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk', '--max-budget-usd', String(allowance_usd)],
        { cwd, env: { ...cleanEnv(), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, input: prompt, timeout, stopped, onStart })
      let events = []
      try { events = [JSON.parse(run.output)].flat() } catch { /* no result: usage stays unknown */ }
      return claudeAnswer(run, events)
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  }
}
