import { promote } from './application.mjs'
import { wikiFiles } from './files.mjs'
import { readOptions } from './options.mjs'

const { root = process.cwd(), vault, project, date = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) } =
  readOptions('promote', ['vault', 'project'], ['root', 'date'])

try {
  const { changed, page } = promote(wikiFiles({ root, vault, project }), project, date)
  console.log(`promote: changed=${changed} page=${page}`)
} catch (error) {
  console.error(`promote: ${error.message}`)
  process.exit(1)
}
