import { checkReport, claimsPrompt, nextCalls, openAttempts, parseClaims, renderReport, reportPrompt, reusable, usage } from './report.mjs'

export const failure = (message) => Object.assign(new Error(message), { blocked: true })
export const stopped = () => Object.assign(new Error('stopped'), { stopped: true })

/** Records why the work ended early. Any other error is a defect and leaves the task interrupted. */
export async function recordEnd({ journal, report }, work) {
  try { return await work() } catch (error) {
    if (!error.stopped && !error.blocked) throw error
    journal.add(error.stopped ? 'stopped' : 'blocked', { reason: error.message })
    report(error.message)
    return error.stopped ? 'stopped' : 'blocked'
  }
}

/** Runs what is missing: one step per source, then the report. The caller holds the task lock. */
export async function runReport({ journal, readSource, writeReport, ask, alive, hash, report }) {
  for (const attempt of openAttempts(journal.events())) {
    if (attempt.pid && alive(attempt)) throw failure(`the model process of an earlier run is still alive (pid ${attempt.pid})`)
    journal.add('finished', { attempt: attempt.seq, outcome: 'unknown' })
    report(`${attempt.step}: an earlier run ended without a result; its cost is unknown`)
  }
  const { goal, sources, budget_usd } = journal.events().findLast((event) => event.type === 'configured')

  async function step(name, prompt, accept, source_sha256) {
    const input = hash(prompt)
    const saved = reusable(journal.events(), name, input)
    if (saved !== undefined) { report(`${name}: reused`); return saved }
    // One share per step: a call whose cost is lost must not use up what the other steps need.
    if (journal.stopRequested()) throw stopped()
    const allowance_usd = Math.min(budget_usd / (sources.length + 1), budget_usd - usage(journal.events()).charged_usd)
    if (allowance_usd < 0.001) throw failure('the budget is used up; resume with a larger --max-budget-usd')
    const attempt = journal.add('started', { step: name, input, source_sha256, allowance_usd })
    const answer = await ask({ prompt, allowance_usd, onStart: (child) => journal.update(attempt, child), stopped: () => journal.stopRequested() })
    let outcome = answer.outcome, result, rejected, reason = answer.reason
    if (outcome === 'answered') {
      try { result = accept(answer.text); outcome = 'passed' } catch (error) { outcome = 'rejected'; reason = error.message; rejected = answer.text }
    }
    const { cost_usd, input_tokens, output_tokens } = answer
    journal.add('finished', { attempt, outcome, reason, result, rejected, cost_usd, input_tokens, output_tokens })
    if (outcome === 'stopped') throw stopped()
    if (outcome !== 'passed') throw failure(`${name}: ${reason}`)
    report(`${name}: done`)
    return result
  }

  return recordEnd({ journal, report }, async () => {
    // All sources are read once, before the first call, so a later edit cannot add a call to the forecast.
    let texts
    try { texts = sources.map(readSource) } catch (error) { throw failure(`cannot read a source: ${error.message}`) }
    const calls = nextCalls(journal.events(), { goal, sources: texts, hash })
    if (calls.length) report(`up to ${calls.length} model calls: ${calls.map(({ step, reason }) => `${step} (${reason})`).join(', ')}`)
    const read = []
    for (const [index, source] of texts.entries()) {
      read.push({ ...source, claims: await step(`source ${index + 1}`, claimsPrompt(goal, source.text), (text) => parseClaims(text, source.text, index + 1), source.sha256) })
    }
    const claims = read.flatMap((source) => source.claims)
    if (!claims.length) throw failure('no source holds a fact for this goal')
    const body = await step('report', reportPrompt(goal, claims), (text) => checkReport(text, claims))
    const output = renderReport(body, read)
    writeReport(output)
    journal.add('completed', { report_sha256: hash(output), sources: read.map(({ sha256 }) => sha256) })
    return 'completed'
  })
}
