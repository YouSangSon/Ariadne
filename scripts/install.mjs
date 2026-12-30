import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { installRules } from '../modules/integration/application.mjs'
import { integrationFiles } from '../modules/integration/files.mjs'
import { options, repoRootFromArgs } from './mirror-lib.mjs'

try {
  const values = options('install.mjs [--prefix path] [--global-pointer]', { root: { type: 'string' }, prefix: { type: 'string' }, 'global-pointer': { type: 'boolean' } })
  const prefix = resolve(values.prefix ?? join(homedir(), '.harness'))
  const { created, updated, skipped, kept } = installRules(integrationFiles({ root: values.root ?? repoRootFromArgs([]), target: prefix, home: homedir() }), values['global-pointer'],
    (paths) => console.log(`이전 설치본에 파일 해시가 없어 고친 파일인지 알 수 없다. 바꾸거나 지울 파일의 사본을 남겼다:\n${paths.map((path) => `  ${join(prefix, path)}`).join('\n')}`))
  console.log(`install: prefix=${prefix} created=${created} updated=${updated} skipped=${skipped}`)
  if (kept.length) console.log(`마커 블록 안을 고쳤거나 다른 설치본의 블록이라 갱신하지 않았다. 새 블록을 넣으려면 그 블록을 지우고 --global-pointer로 다시 설치한다:\n${kept.map((path) => `  ${path}`).join('\n')}`)
} catch (error) {
  console.error(`install: ${error.message}`)
  process.exit(error.exitCode ?? 1)
}
