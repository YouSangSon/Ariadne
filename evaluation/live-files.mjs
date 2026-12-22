import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const PROBE = `
const { calls, keepsInput } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
;(async () => {
  const results = []
  for (const { entry, name, args } of calls) {
    const before = JSON.stringify(args[0])
    try { const value = await (await import(entry))[name](...args); results.push(value === undefined || (keepsInput && JSON.stringify(args[0]) !== before) ? {} : { value }) } catch { results.push({}) }
  }
  process.stdout.write('\\n' + JSON.stringify(results), () => process.exit(0))
})()`

export function writeFiles(directory, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), text)
  }
}

// The graded code was written by a model. It gets no environment, can read only its own folder, cannot write or start
// processes, and never sees the expected values. shortcut: Node 24 permissions do not block the network; use an OS
// sandbox if a task ever puts something worth sending in the graded folder.
export function failedChecks(task, directory, files) {
  mkdirSync(directory, { recursive: true })
  writeFiles(directory, files)
  const root = realpathSync(directory)
  const run = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${root}`, '-e', PROBE], {
    cwd: root, env: {}, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    input: JSON.stringify({ calls: task.checks.map((check) => ({ entry: pathToFileURL(join(root, check.entry ?? task.entry)).href, name: check.export ?? task.export, args: check.args })), keepsInput: task.keeps_input === true }),
  })
  let results = []
  try { if (run.status === 0) results = JSON.parse(run.stdout.split('\n').at(-1)) } catch { /* no usable answer: every check fails */ }
  return task.checks.filter((check, index) => !isDeepStrictEqual(results?.[index], { value: check.expected })).map((check) => check.id)
}
