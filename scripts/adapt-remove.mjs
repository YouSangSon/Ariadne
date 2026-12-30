import { join } from 'node:path'
import { removeAdapt } from '../modules/integration/application.mjs'
import { integrationFiles } from '../modules/integration/files.mjs'
import { existingFolder, options } from './mirror-lib.mjs'

try {
  const values = options('adapt-remove.mjs [--target path]', { target: { type: 'string' } })
  const target = existingFolder(values.target ?? process.cwd())
  const result = removeAdapt(integrationFiles({ root: target }))
  if (!result) { console.error(`adapt-remove: ${join(target, '.harness', 'adapt-manifest.json')} 없음 — adapt 적용본이 아니다`); process.exit(1) }
  console.log(`adapt-remove: target=${target} restored=${result.restored} removed=${result.removed} kept=${result.kept}`)
} catch (error) {
  console.error(`adapt-remove: ${error.message}`)
  process.exit(error.exitCode ?? 1)
}
