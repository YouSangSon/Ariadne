import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const remove = (path) => rmSync(path, { recursive: true, force: true })
const copy = (from, to) => { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE }) }

// No user, system or hook settings: a repository setting that names a command must never run here.
const QUIET = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.excludesFile=/dev/null', 'core.attributesFile=/dev/null', 'gc.auto=0', 'maintenance.auto=false', 'protocol.file.allow=always'].flatMap((setting) => ['-c', setting])
function git(args, { cwd, env = {}, input } = {}) {
  const { status, error, stdout, stderr } = spawnSync('git', [...QUIET, ...args], {
    cwd, input, maxBuffer: 256 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...env },
  })
  if (error || status !== 0) throw new Error(`git ${args[0]}: ${error?.message ?? stderr.toString().trim()}`)
  return stdout
}
const text = (...args) => git(...args).toString().trim()

export const repositoryRoot = (path) => text(['rev-parse', '--show-toplevel'], { cwd: path })
export const uncommitted = (repo) => text(['--no-optional-locks', 'status', '--porcelain'], { cwd: repo }).split('\n').filter(Boolean).length

/** Every folder is the recorded commit, plus a saved patch, plus the included copies. Git never runs with settings from a folder the model wrote. */
export function changeFolders({ workspace, state, include, base }) {
  const store = join(state, 'base.git'), kept = join(state, 'include'), output = join(workspace, 'change.patch')
  const patchFile = (sha256) => join(state, `${sha256}.patch`)
  const within = (tree) => ({ cwd: tree ?? state, env: { GIT_DIR: store, GIT_WORK_TREE: tree ?? state, GIT_INDEX_FILE: join(state, 'index') } })
  // The model can lock its own folders; one that stays behind is never read again.
  const drop = (path) => { try { remove(path) } catch { /* see above */ } }
  const tmpNote = (name) => join(state, `${name}.tmpdir`)
  const discard = (name) => {
    if (existsSync(tmpNote(name))) drop(readFileSync(tmpNote(name), 'utf8'))
    for (const path of [tmpNote(name), join(workspace, name)]) drop(path)
  }
  const readPatch = ({ patch_sha256 }) => {
    const bytes = readFileSync(patchFile(patch_sha256))
    if (hash(bytes) !== patch_sha256) throw new Error('a saved patch was changed; start a new task')
    return bytes
  }
  return {
    /** Copies the commit and the included paths once, so a later change to the repository cannot reach the task. */
    prepare(repo) {
      for (const path of [store, kept]) remove(path)
      git(['init', '-q', '--bare', store])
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
      const folder = join(workspace, name), partial = `${folder}.partial`
      discard(name)
      for (const path of [folder, partial]) remove(path)
      mkdirSync(partial)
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
      const folder = join(workspace, name), at = within(folder)
      if (!existsSync(folder)) throw new Error(`${folder} is gone`)
      const changes = () => {
        const fields = git(['diff', '--cached', '--raw', '--abbrev=40', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', base], at).toString().split('\0')
        return Array.from({ length: (fields.length - 1) / 2 }, (_, index) => { const [old, mode] = fields[index * 2].slice(1).split(' '); return { old, mode, path: fields[index * 2 + 1] } })
      }
      git(['read-tree', base], at)
      git(['add', '-A', '--', '.'], at)
      if (include.length) git(['--literal-pathspecs', 'rm', '-rq', '--cached', '--ignore-unmatch', '--', ...include], at)
      const refused = refuse(changes())
      if (refused.length) git(['--literal-pathspecs', 'restore', '--staged', `--source=${base}`, '--pathspec-from-file=-', '--pathspec-file-nul'], { ...at, input: refused.map(({ path }) => path).join('\0') })
      const patch = git(['diff', '--cached', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', base], at), patch_sha256 = hash(patch)
      writeFileSync(`${patchFile(patch_sha256)}.tmp`, patch); renameSync(`${patchFile(patch_sha256)}.tmp`, patchFile(patch_sha256))
      return { patch_sha256, tree: text(['write-tree'], at), files: changes().map(({ path }) => path), refused }
    },
    patch: (saved) => saved?.patch_sha256 ? readPatch(saved).toString() : '',
    log: (name) => { try { return readFileSync(join(state, `${name}.log`), 'utf8') } catch { return '' } },
    remove: discard,
    /** Project rules come from the commit, never from a file that an attempt could have changed. */
    instructions: () => ['AGENTS.md', 'CLAUDE.md'].flatMap((name) => text(['ls-tree', base, '--', name], within()) ? { name, text: text(['cat-file', 'blob', `${base}:${name}`], within()) } : []),
    unpublish: () => remove(output),
    publish(saved) {
      const temporary = join(state, `change-${randomUUID()}.tmp`)
      try { writeFileSync(temporary, readPatch(saved), { flag: 'wx' }); renameSync(temporary, output) } finally { remove(temporary) }
    },
  }
}
