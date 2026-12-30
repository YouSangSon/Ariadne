import { statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderMirror as render } from '../modules/integration/application.mjs'
import { integrationFiles } from '../modules/integration/files.mjs'

export { MIRROR_DIRS, CORE_LINE_CAP, VERSION, BLOCK_BEGIN, BLOCK_END, BLOCK_RE } from '../modules/integration/domain.mjs'
export function repoRootFromArgs(argv) {
  const index = argv.indexOf('--root')
  return index !== -1 && argv[index + 1] ? argv[index + 1] : join(dirname(fileURLToPath(import.meta.url)), '..')
}
/** 명령을 잘못 쓴 오류. 실행하다 실패한 1과 구분해 2로 끝낸다. */
const misuse = (error) => Object.assign(error, { exitCode: 2 })
/** 모르는 옵션과 빈 값을 거절한다. --help는 사용법만 출력하고 끝낸다. */
export function options(usage, known) {
  let values
  try { ({ values } = parseArgs({ options: { ...known, help: { type: 'boolean', short: 'h' } } })) } catch (error) { throw misuse(error) }
  if (values.help) { console.log(`Usage: node scripts/${usage}`); process.exit(0) }
  for (const [name, value] of Object.entries(values)) if (value === '') throw misuse(new Error(`--${name} 값이 비어 있다`))
  return values
}
export function existingFolder(path) {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw misuse(new Error(`폴더가 없다: ${path}`))
  return resolve(path)
}
export function listSkills(root) { return integrationFiles({ root }).listSkills() }
export function renderMirror(root, name) { return render(integrationFiles({ root }), name) }
