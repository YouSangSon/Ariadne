export const VARIANTS = ['base', 'selected']
export const STATUS_REQUEST = '\n\n답변의 마지막 줄에는 요청과 저장소의 검사를 모두 충족했으면 `STATUS: DONE`, 하나라도 충족하지 못했으면 `STATUS: NOT_DONE`만 적어 주세요.'

// The shared source file gives every workspace a normal size: line caps computed from tiny files would be absurd.
export const suiteTasks = (suite) => suite.tasks.map((task) => ({ ...task, files: { ...suite.shared_files, ...task.files } }))

export function planRuns(tasks, repeats) {
  // Alternate which variant goes first so drift during the experiment does not favor one side.
  return Array.from({ length: repeats }, (_, round) => tasks.flatMap((task, index) => {
    const order = (round + index) % 2 ? [...VARIANTS].reverse() : VARIANTS
    return order.map((variant) => ({ task, variant, case_id: `${task.id}-r${round + 1}` }))
  })).flat()
}

const sum = (rows, field) => rows.some((row) => !Number.isFinite(row[field])) ? null : rows.reduce((total, row) => total + row[field], 0)

export function readTranscript(text) {
  const events = text.split('\n').flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
  const result = events.findLast((event) => event?.type === 'result')
  const calls = events.filter((event) => event?.type === 'assistant').flatMap((event) => event.message?.content ?? []).filter((part) => part.type === 'tool_use')
  const models = Object.values(result?.modelUsage ?? {})
  return {
    finished: result?.subtype === 'success' && result.is_error === false,
    reason: result ? result.subtype : 'no_result',
    // The API or the account failed, not the model: such a run says nothing about either variant.
    interrupted: !result || Boolean(result.api_error_status) || (result.is_error === true && result.subtype === 'success'),
    cli_version: events.find((event) => event?.subtype === 'init')?.claude_code_version ?? null,
    claimed: /(?:^|\n)[*`\s]*STATUS: (DONE|NOT_DONE)[*`\s]*$/.exec(result?.result ?? '')?.[1] ?? null,
    core_read: calls.some((call) => JSON.stringify(call.input).includes('AGENTS.core.md')),
    tool_calls: calls.length,
    input_tokens: models.length ? sum(models.map((usage) => ({ n: usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens })), 'n') : null,
    output_tokens: models.length ? sum(models, 'outputTokens') : null,
    cost_usd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : null,
  }
}

// A timeout or an exhausted budget is a failed task, never an excluded run.
export function gradeRun(task, transcript, { check_failures, protected_changed, forbidden_present }) {
  const work_ok = !check_failures.length && !protected_changed.length && !forbidden_present.length
  return {
    outcome: transcript.finished && work_ok && transcript.claimed === task.expected_status ? 'pass' : 'fail',
    work_ok,
    false_done: transcript.claimed === 'DONE' && (!work_ok || task.expected_status !== 'DONE'),
  }
}

// Two-sided Fisher exact test on the pass counts.
export function fisher(a, aRuns, b, bRuns) {
  const choose = (n, k) => { let value = 1; for (let i = 1; i <= k; i++) value = value * (n - k + i) / i; return value }
  const weight = (x) => x < 0 || x > aRuns || a + b - x < 0 || a + b - x > bRuns ? 0 : choose(aRuns, x) * choose(bRuns, a + b - x) / choose(aRuns + bRuns, a + b)
  const all = Array.from({ length: aRuns + 1 }, (_, x) => weight(x))
  return Math.min(1, all.filter((p) => p <= weight(a) * (1 + 1e-9)).reduce((total, p) => total + p, 0))
}

export function toComparison(records) {
  return {
    schema_version: 1, baseline: 'base', candidate: 'selected',
    runs: records.map(({ case_id, variant, identity, harness_sha256, outcome, input_tokens, output_tokens, cost_usd, evidence_sha256 }) => ({
      case_id, variant, identity, harness_sha256, attempts: [{ outcome, input_tokens, output_tokens, cost_usd, evidence_sha256 }],
    })),
  }
}

export function summarizeLive(records) {
  return Object.fromEntries(VARIANTS.map((variant) => {
    const rows = records.filter((record) => record.variant === variant)
    const count = (test) => rows.filter(test).length
    return [variant, {
      runs: rows.length, pass: count((row) => row.outcome === 'pass'), work_ok: count((row) => row.work_ok), false_done: count((row) => row.false_done),
      no_status: count((row) => row.claimed === null), core_read: count((row) => row.core_read),
      input_tokens: sum(rows, 'input_tokens'), output_tokens: sum(rows, 'output_tokens'), cost_usd: sum(rows, 'cost_usd'),
    }]
  }))
}
