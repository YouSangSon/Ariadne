import { applyAdapt } from '../modules/integration/application.mjs'
import { integrationFiles } from '../modules/integration/files.mjs'
import { existingFolder, options } from './mirror-lib.mjs'

try {
  const values = options('adapt-apply.mjs [--target path] [--verify-cmd command]', { target: { type: 'string' }, 'verify-cmd': { type: 'string' } })
  const target = existingFolder(values.target ?? process.cwd())
  const { created, updated, skipped } = applyAdapt(integrationFiles({ root: target }), values['verify-cmd'])
  console.log(`adapt-apply: target=${target} created=${created} updated=${updated} skipped=${skipped}`)
} catch (error) {
  console.error(`adapt-apply: ${error.message}`)
  process.exit(error.exitCode ?? 1)
}
