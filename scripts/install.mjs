import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { installRules } from '../modules/integration/application.mjs'
import { integrationFiles } from '../modules/integration/files.mjs'
import { options, repoRootFromArgs } from './mirror-lib.mjs'

try {
  const values = options('install.mjs [--prefix path] [--global-pointer]', { root: { type: 'string' }, prefix: { type: 'string' }, 'global-pointer': { type: 'boolean' } })
  const prefix = resolve(values.prefix ?? join(homedir(), '.harness'))
  const { created, updated, skipped } = installRules(integrationFiles({ root: repoRootFromArgs(process.argv), target: prefix, home: homedir() }), values['global-pointer'])
  console.log(`install: prefix=${prefix} created=${created} updated=${updated} skipped=${skipped}`)
} catch (error) {
  console.error(`install: ${error.message}`)
  process.exit(1)
}
