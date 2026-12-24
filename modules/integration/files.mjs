import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

export function integrationFiles({ root, target = root, home }) {
  const readIf = (path) => existsSync(path) ? readFileSync(path, 'utf8') : null
  // 옆에 다 쓴 뒤 이름을 바꾼다. 쓰다가 멈춰도 원래 파일이 잘리지 않는다
  const write = (path, content, mode) => {
    mkdirSync(dirname(path), { recursive: true })
    const present = existsSync(path)
    if (!present && lstatSync(path, { throwIfNoEntry: false })) throw new Error(`끊어진 링크라 쓰지 않는다: ${path}`)
    const real = present ? realpathSync(path) : path
    if (present) accessSync(real, constants.W_OK)
    if (present) mode = statSync(real).mode
    const temporary = `${real}.ariadne-${process.pid}`
    try {
      writeFileSync(temporary, content, { flag: 'wx', mode })
      if (mode !== undefined) chmodSync(temporary, mode) // umask가 뺀 권한
      renameSync(temporary, real)
    } finally { rmSync(temporary, { force: true }) }
  }
  const files = (base) => existsSync(base)
    ? readdirSync(base, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => relative(base, join(entry.parentPath, entry.name)).split(sep).join('/'))
    : []
  const prune = (path) => { if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path) }
  const pruneParents = (path) => {
    if (path === target || !existsSync(path)) return
    if (readdirSync(path).length === 0) { rmdirSync(path); pruneParents(dirname(path)) }
  }
  return {
    read: (path) => readIf(join(target, path)),
    sourceExists: (path) => existsSync(join(root, path)),
    readSource: (path) => readFileSync(join(root, path), 'utf8'),
    readSourceIf: (path) => readIf(join(root, path)),
    readManifest(path) { const text = readIf(join(target, path)); return text === null ? null : JSON.parse(text) },
    listSkills: () => existsSync(join(root, 'skills')) ? readdirSync(join(root, 'skills'), { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(root, 'skills', entry.name, 'SKILL.md'))).map((entry) => entry.name) : [],
    listFiles: () => files(target),
    listSourceFiles: (area) => files(join(root, area)).map((path) => `${area}/${path}`),
    hash: (text) => createHash('sha256').update(text).digest('hex'),
    hashFile: (path) => createHash('sha256').update(readFileSync(join(target, path))).digest('hex'),
    write: (path, content) => write(join(target, path), content),
    copy: (source, destination) => write(join(target, destination), readFileSync(join(target, source)), statSync(join(target, source)).mode),
    exists: (path) => existsSync(join(target, path)),
    remove: (path, options = {}) => { if (existsSync(join(target, path))) rmSync(join(target, path), options) },
    prune: (path) => prune(join(target, path)),
    pruneParents: (path) => pruneParents(dirname(join(target, path))),
    isSource: () => existsSync(target) && realpathSync(target) === realpathSync(root),
    sameFile: (a, b) => existsSync(join(target, a)) && existsSync(join(target, b)) && realpathSync(join(target, a)) === realpathSync(join(target, b)),
    // 링크를 따라가면 대상 폴더 밖에 닿는 파일
    outside(path) {
      if (!existsSync(target)) return false
      let existing = join(target, path)
      while (!existsSync(existing)) existing = dirname(existing)
      return relative(realpathSync(target), realpathSync(existing)).split(sep)[0] === '..'
    },
    installFile(path) {
      const content = readFileSync(join(root, path))
      const present = existsSync(join(target, path))
      return { path, content, present, identical: present && readFileSync(join(target, path)).equals(content) }
    },
    installedCore: () => ({ path: join(target, 'core', 'AGENTS.core.md'), content: readFileSync(join(root, 'core', 'AGENTS.core.md'), 'utf8') }),
    pointerTargets: () => [
      { id: 'claude-CLAUDE.md', kind: 'claude', path: join(home, '.claude', 'CLAUDE.md') },
      { id: 'codex-AGENTS.md', kind: 'codex', path: join(home, '.codex', 'AGENTS.md') },
    ].map((entry) => ({ ...entry, current: readIf(entry.path), backupExists: existsSync(join(target, 'backup', `${entry.id}.bak`)) })),
    // 읽기 전용 원본의 사본은 덮어쓸 수 없으므로 앞선 시도의 사본을 먼저 지운다
    backupPointer: (path, backup) => { mkdirSync(dirname(join(target, backup)), { recursive: true }); rmSync(join(target, backup), { force: true }); copyFileSync(path, join(target, backup)) },
    writePointer: (path, content) => write(path, content),
    readPointer: readIf,
    restorePointer: (path, backup) => write(path, readFileSync(join(target, backup))),
    removePointer(path) { if (existsSync(path)) { rmSync(path); prune(dirname(path)) } },
  }
}
