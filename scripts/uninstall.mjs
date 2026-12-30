import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { uninstallRules } from '../modules/integration/application.mjs'
import { integrationFiles } from '../modules/integration/files.mjs'
import { options } from './mirror-lib.mjs'

try {
  const values = options('uninstall.mjs [--prefix path]', { prefix: { type: 'string' } })
  const prefix = resolve(values.prefix ?? join(homedir(), '.harness'))
  const result = uninstallRules(integrationFiles({ root: prefix, home: homedir() }))
  if (!result) { console.error(`uninstall: ${join(prefix, 'manifest.json')} — manifest.json이 없다. 설치본이 아니거나 이미 제거됨`); process.exit(1) }
  console.log(`uninstall: prefix=${prefix} removed=${result.removed}`)
  if (result.kept.length) console.log(`설치 뒤 고친 파일과 마커 블록은 남겼다:\n${result.kept.map((path) => `  ${path}`).join('\n')}`)
} catch (error) {
  console.error(`uninstall: ${error.message}`)
  process.exit(error.exitCode ?? 1)
}
