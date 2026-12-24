import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scrub } from '../../../lib/scrub.mjs'
import { cleanEnv, runProcess, startedAt } from './process.mjs'

/** Turns the last result event of the CLI into an outcome. A cost that was not observed stays undefined. */
export function claudeAnswer({ ended, error, pid }, events, errors) {
  const result = events.findLast((event) => event?.type === 'result')
  const models = Object.values(result?.modelUsage ?? {})
  const sum = (pick) => models.length ? models.reduce((total, usage) => total + pick(usage), 0) : undefined
  const seen = {
    cost_usd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : pid ? undefined : 0,
    input_tokens: sum((usage) => usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens), output_tokens: sum((usage) => usage.outputTokens),
  }
  if (ended) return { ...ended, ...seen }
  if (error || result?.subtype !== 'success' || result.is_error || typeof result.result !== 'string') {
    // A login or usage limit error arrives as subtype "success", with the explanation in the result text.
    const why = error?.message ?? (result?.is_error && result.result || (result?.subtype === 'success' ? undefined : result?.subtype) || errors?.trim() || 'the model process gave no result')
    return { outcome: 'failed', reason: scrub(String(why)).text.slice(-500), ...seen }
  }
  return { outcome: 'answered', text: result.result, ...seen }
}

/** Text in, text out: the model gets no tools, so a run that dies has no side effect except its cost. */
export function claudeText({ command, model, effort, timeout }) {
  startedAt(process.pid)
  return async ({ prompt, allowance_usd, onStart, stopped }) => {
    const cwd = mkdtempSync(join(tmpdir(), 'ariadne-task-'))
    // A file, not a pipe: a process left behind by a wrapper would hold a pipe open and hide a finished answer.
    const stderr = openSync(join(cwd, 'stderr'), 'w+')
    try {
      const run = await runProcess(command, ['-p', '--model', model, '--effort', effort, '--output-format', 'json', '--tools', '', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk', '--max-budget-usd', String(allowance_usd)],
        { cwd, env: { ...cleanEnv(), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, input: prompt, stderr, timeout, stopped, onStart })
      let events = []
      try { events = [JSON.parse(run.output)].flat() } catch { /* no result: usage stays unknown */ }
      const errors = Buffer.alloc(fstatSync(stderr).size)
      readSync(stderr, errors, 0, errors.length, 0)
      return claudeAnswer(run, events, errors.toString())
    } finally { closeSync(stderr); rmSync(cwd, { recursive: true, force: true }) }
  }
}
