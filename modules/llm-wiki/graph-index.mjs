import { indexWiki } from './application.mjs'
import { wikiFiles } from './files.mjs'
import { readOptions } from './options.mjs'

const { vault, project } = readOptions('graph-index', ['vault', 'project'])

try {
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  const { entities, relations, unresolved } = indexWiki(wikiFiles({ vault, project }), project, today)
  console.log(`graph-index: entities=${entities} relations=${relations} unresolved=${unresolved}`)
} catch (error) {
  console.error(`graph-index: ${error.message}`)
  process.exit(1)
}
