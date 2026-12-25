import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fold, under } from '../change.mjs'
import { absolutePath, endInside } from './process.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const remove = (path) => rmSync(path, { recursive: true, force: true })
const copy = (from, to) => { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE }) }

// No user, system or hook settings: a repository setting that names a command must never run here.
const QUIET = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.excludesFile=/dev/null', 'core.attributesFile=/dev/null', 'gc.auto=0', 'maintenance.auto=false', 'protocol.file.allow=always'].flatMap((setting) => ['-c', setting])
function git(args, { cwd, env = {}, input, refuse } = {}) {
  const { status, error, stdout, stderr } = spawnSync('git', [...QUIET, ...args], {
    cwd, input, maxBuffer: 256 * 1024 * 1024, env: { PATH: absolutePath(), HOME: process.env.HOME, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...env },
  })
  if (error || status !== 0 || refuse?.test(stderr)) throw Object.assign(new Error(`git ${args[0]}: ${error?.code === 'ENOBUFS' ? 'its output is larger than 256 MiB' : error?.message ?? stderr.toString().trim()}`), { stderr: stderr?.toString() })
  return stdout
}
const text = (...args) => git(...args).toString().trim()

export const repositoryRoot = (path) => text(['rev-parse', '--show-toplevel'], { cwd: path })
export const uncommitted = (repo) => text(['--no-optional-locks', 'status', '--porcelain'], { cwd: repo }).split('\n').filter(Boolean).length

/** Every folder is the recorded commit, plus a saved patch, plus the included copies. Git never runs with settings from a folder the model wrote. */
export function changeFolders({ workspace, state, include, base }) {
  // Not below .ariadne-task: some tools, such as a static file server, skip every path below a dot folder.
  const copies = join(workspace, 'ariadne-copies')
  const store = join(state, 'base.git'), kept = join(state, 'include'), output = join(workspace, 'change.patch')
  const patchFile = (sha256) => join(state, `${sha256}.patch`)
  // A new index each time: a git process that outlived its run still holds the lock of its own.
  const within = (tree = state) => ({ cwd: tree, env: { GIT_DIR: store, GIT_WORK_TREE: tree, GIT_INDEX_FILE: join(state, 'index', randomUUID()) } })
  const clearIndexes = () => { remove(join(state, 'index')); mkdirSync(join(state, 'index')) }
  // The model can lock its own folders; one that stays behind is never read again.
  const drop = (path) => { try { remove(path) } catch { /* see above */ } }
  const tmpNote = (name) => join(state, `${name}.tmpdir`)
  const discard = (name) => {
    if (existsSync(tmpNote(name))) drop(readFileSync(tmpNote(name), 'utf8'))
    endInside(join(copies, name))
    for (const path of [tmpNote(name), join(copies, name), join(copies, `${name}.partial`)]) drop(path)
    try { rmdirSync(copies) } catch { /* another copy is still there */ }
  }
  const readPatch = ({ patch_sha256 }) => {
    const bytes = readFileSync(patchFile(patch_sha256))
    if (hash(bytes) !== patch_sha256) throw new Error('a saved patch was changed; start a new task')
    return bytes
  }
  return {
    /** Copies the commit and the included paths once, so a later change to the repository cannot reach the task. */
    prepare(repo) {
      if (existsSync(copies)) throw new Error(`${copies} already exists; choose another workspace`)
      for (const path of [store, kept]) remove(path)
      git(['init', '-q', '--bare', store])
      // Files keep the bytes of the commit. A conversion would show up as a change that nobody made.
      writeFileSync(join(store, 'info/attributes'), '* -text -ident -filter !working-tree-encoding\n')
      const at = within()
      git(['fetch', '-q', '--depth=1', '--no-tags', pathToFileURL(repo).href, 'HEAD'], at)
      const commit = text(['rev-parse', 'FETCH_HEAD^{commit}'], at)
      if (/^160000 /m.test(text(['ls-tree', '-r', commit], at))) throw new Error('a repository with submodules is not supported')
      for (const path of include) {
        if (!existsSync(join(repo, path))) throw new Error(`--include ${path} does not exist`)
        if (realpathSync(join(repo, path)) !== join(repo, path)) throw new Error(`--include ${path} must be a path inside the repository without links`)
        if (text(['--literal-pathspecs', 'ls-tree', commit, '--', path], at)) throw new Error(`--include ${path} is already in the commit`)
        copy(join(repo, path), join(kept, path))
      }
      return commit
    },
    build(name, saved) {
      const folder = join(copies, name), partial = `${folder}.partial`
      discard(name)
      clearIndexes()
      for (const path of [folder, partial]) remove(path)
      mkdirSync(partial, { recursive: true })
      // Both sandboxes open sockets here, and a socket path has a limit of about 100 characters, so it cannot be below the workspace.
      const tmp = realpathSync(mkdtempSync('/tmp/ar-'))
      writeFileSync(tmpNote(name), tmp)
      const at = within(partial)
      git(['read-tree', base], at)
      if (saved?.patch_sha256 && readPatch(saved).length) {
        git(['apply', '--cached', '--whitespace=nowarn', patchFile(saved.patch_sha256)], at)
        if (text(['write-tree'], at) !== saved.tree) throw new Error('a saved patch does not give the files it was made from')
      }
      git(['checkout-index', '-a'], at)
      for (const path of include) copy(join(kept, path), join(partial, path))
      renameSync(partial, folder)
      return { folder, tmp, log: join(state, `${name}.log`) }
    },
    /** Saves the change as a patch. Refused paths go back to the commit, so the next attempt does not start with them. */
    save(name, refuse) {
      const folder = join(copies, name)
      if (!existsSync(folder)) return undefined
      if (!lstatSync(folder).isDirectory()) throw new Error(`${folder} is not a folder`)
      const [user] = endInside(folder)
      if (user) throw new Error(`process ${user} runs in ${folder}; leave it and resume`)
      clearIndexes()
      const at = within(folder)
      const changes = () => {
        const fields = git(['diff', '--cached', '--raw', '--abbrev=40', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', base], at).toString().split('\0')
        return Array.from({ length: (fields.length - 1) / 2 }, (_, index) => { const [old, mode] = fields[index * 2].slice(1).split(' '); return { old, mode, path: fields[index * 2 + 1] } })
      }
      git(['read-tree', base], at)
      const nested = []
      // For a folder that it cannot read, git only warns and leaves the files out.
      try { git(['add', '-A', '--ignore-errors', '--', '.'], { ...at, refuse: /^warning: could not open directory/m }) } catch (error) {
        // A nested repository without a commit cannot be added; everything else was. Any other error stops here.
        for (const line of (error.stderr ?? error.message).split('\n').filter((line) => /^(error|fatal|warning: could not open directory)/.test(line))) {
          const path = /^error: '(.*?)\/?' does not have a commit checked out$/.exec(line)?.[1]
          if (path) nested.push({ path, why: 'a nested repository' })
          else if (!nested.some(({ path }) => line === `error: unable to index file '${path}/'`)) throw error
        }
        if (!nested.length) throw error
      }
      const paths = git(['ls-files', '--cached', '-z'], at).toString().split('\0').filter(Boolean)
      // On macOS every Unicode form of a name opens the same file, and git adds a file of the commit with a decomposed name once more under the composed one.
      const added = new Set(changes().filter(({ old }) => old === '000000').map(({ path }) => path)), file = (path) => lstatSync(join(folder, path)).ino
      const known = new Map(paths.filter((path) => !added.has(path)).map((path) => [fold(path), path]))
      const again = [...added].filter((path) => known.has(fold(path)) && file(path) === file(known.get(fold(path))))
      const left = [...paths.filter((path) => under(path, include)), ...again]
      // Not git rm: it looks into a nested repository, and there git runs the commands that its settings name.
      if (left.length) git(['update-index', '--force-remove', '-z', '--stdin'], { ...at, input: left.join('\0') })
      const refused = refuse(changes())
      if (refused.length) git(['--literal-pathspecs', 'restore', '--staged', `--source=${base}`, '--pathspec-from-file=-', '--pathspec-file-nul'], { ...at, input: refused.map(({ path }) => path).join('\0') })
      const patch = git(['diff', '--cached', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', base], at), patch_sha256 = hash(patch)
      writeFileSync(`${patchFile(patch_sha256)}.tmp`, patch); renameSync(`${patchFile(patch_sha256)}.tmp`, patchFile(patch_sha256))
      return { patch_sha256, tree: text(['write-tree'], at), files: changes().map(({ path }) => path), refused: [...refused, ...nested] }
    },
    patch: (saved) => saved?.patch_sha256 ? readPatch(saved).toString() : '',
    log: (name) => { try { return readFileSync(join(state, `${name}.log`), 'utf8') } catch { return '' } },
    remove: discard,
    /** Removes what a killed run left of its copies. Only the folder in `keep` still holds something that is not saved. */
    clear(keep) {
      const names = existsSync(copies) ? readdirSync(copies).map((entry) => /^((attempt|check)-\d+)(\.partial)?$/.exec(entry)?.[1]) : []
      for (const name of new Set(names)) if (name && name !== keep) discard(name)
    },
    /** Project rules come from the commit, never from a file that an attempt could have changed. */
    instructions: () => ['AGENTS.md', 'CLAUDE.md'].flatMap((name) => text(['ls-tree', base, '--', name], within()) ? { name, text: text(['cat-file', 'blob', `${base}:${name}`], within()) } : []),
    unpublish: () => remove(output),
    publish(saved) {
      const temporary = join(state, `change-${randomUUID()}.tmp`)
      try { writeFileSync(temporary, readPatch(saved), { flag: 'wx' }); renameSync(temporary, output) } finally { remove(temporary) }
    },
  }
}
