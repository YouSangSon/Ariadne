import { changePrompt, nextAction, openCommands, refusals } from './change.mjs'
import { failure, recordEnd, stopped } from './report-task.mjs'
import { attempts, openAttempts, usage } from './report.mjs'

/** Lets the model edit a copy, checks its patch in another copy, and hands over the patch that passed. The caller holds the task lock. */
export async function runChange({ journal, folders, ask, check, diskFull, endRecorded, report, scrub }) {
  for (const attempt of openAttempts(journal.events())) {
    endRecorded(attempt)
    journal.add('finished', { attempt: attempt.seq, outcome: 'unknown' })
    report(`${attempt.step}: an earlier run ended without a result; its cost is unknown`)
  }
  const lastCheck = journal.events().findLast((event) => event.type === 'checking')
  if (lastCheck) endRecorded(lastCheck)
  folders.clear(nextAction(journal.events()).do === 'save' ? `attempt-${attempts(journal.events()).length}` : undefined)
  const config = journal.events().findLast((event) => event.type === 'configured')
  const { goal, budget_usd, include, allow } = config
  const stopRequested = () => journal.stopRequested()
  let called = false
  // A full disk says nothing about the change, so nothing is started or judged: the next run repeats the step and does not pay for it.
  const needRoom = () => { const full = diskFull(); if (full) throw failure(full) }

  const steps = {
    save({ attempt }, events) {
      const number = attempts(events).length
      const carried = events.findLast((event) => event.type === 'saved')
      let saved
      // The folder holds paid work, so it stays until its patch is recorded; the next run tries again without a call.
      try { saved = folders.save(`attempt-${number}`, (changes) => refusals(changes, config)) } catch (error) { throw failure(`attempt ${number}: its files could not be saved: ${error.message}`) }
      saved ??= { patch_sha256: carried?.patch_sha256, tree: carried?.tree, files: carried?.files ?? [], refused: [], failed: 'its folder is gone' }
      journal.add('saved', { attempt, ...saved })
      folders.remove(`attempt-${number}`)
    },
    async check({ attempt, saved }, events) {
      needRoom()
      // A new name for every run: a check that outlived its run can still write to its own folder.
      const checking = journal.add('checking', { attempt }), name = `check-${checking}`
      const before = events.findLast((event) => event.type === 'blocked')
      report(attempt ? 'checking the change in a new copy' : `checking the unchanged code${before ? ` again (${before.reason})` : ''}`)
      const { ended, error, started, code, output } = await check({ ...folders.build(name, saved), command: config.check, onStart: (child) => journal.update(checking, child), stopped: stopRequested })
      folders.remove(name)
      if (ended?.outcome === 'stopped') throw stopped()
      // This says nothing about the code, so it is not a result: the next run checks again and does not pay for another attempt.
      if (!ended && !started) throw failure(`the sandbox of the check did not start: ${error?.message ?? output.trim()}`)
      // The copy is gone. If there is room again, the check itself filled the disk.
      if (ended) needRoom()
      const problem = ended?.reason ?? (code === undefined ? 'it ended without an exit code' : undefined)
      if (problem && !attempt) throw failure(`the check gave no result on the unchanged code: ${problem}`)
      journal.add('checked', { attempt, passed: !problem && code === 0, problem, output })
      report(`the check ${!problem && code === 0 ? 'passed' : 'failed'}`)
    },
    async call({ reason }, events) {
      if (called) throw failure(`${attempts(events).at(-1).step}: ${reason}`)
      // Half of what is left: a call whose result is lost counts as fully spent and must leave money to go on.
      const allowance_usd = (budget_usd - usage(events).charged_usd) / 2
      if (allowance_usd < 0.001) throw failure('the budget is used up; resume with a larger --max-budget-usd')
      needRoom()
      const last = attempts(events).at(-1), number = attempts(events).length + 1, step = `attempt ${number}`
      const saved = events.findLast((event) => event.type === 'saved')
      const checked = (seq) => events.findLast((event) => event.type === 'checked' && event.attempt === seq)
      const prompt = changePrompt({
        goal, check: config.check, include, allow, instructions: folders.instructions(), before: checked(0),
        previous: last && { reason, open: last.end.outcome === 'answered' ? [] : openCommands(folders.log(`attempt-${number - 1}`)).map(scrub), output: checked(last.seq)?.output, diff: folders.patch(saved) },
      })
      const place = folders.build(`attempt-${number}`, saved)
      report(`${step} (${reason}): up to $${allowance_usd.toFixed(2)}`)
      const attempt = journal.add('started', { step, allowance_usd })
      called = true
      const { outcome, reason: why, text, cost_usd, input_tokens, output_tokens } = await ask({ ...place, prompt, allowance_usd, onStart: (child) => journal.update(attempt, child), stopped: stopRequested })
      journal.add('finished', { attempt, outcome, reason: why, result: text && scrub(text).slice(0, 2000), cost_usd, input_tokens, output_tokens })
      if (outcome === 'stopped') throw stopped()
    },
    publish({ saved }) {
      folders.publish(saved)
      journal.add('completed', { patch_sha256: saved.patch_sha256, base: config.base })
      return 'completed'
    },
  }

  return recordEnd({ journal, report }, async () => {
    folders.unpublish()
    for (;;) {
      if (stopRequested()) throw stopped()
      const events = journal.events(), next = nextAction(events)
      const done = await steps[next.do](next, events)
      if (done) return done
    }
  })
}
