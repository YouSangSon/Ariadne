import { BLOCK_RE, INSTALL_AREAS, INSTALL_RUNTIME_FILES, MIRROR_DIRS, VERSION, capSource, countPlans, mirrorErrors, planAdapt, planGlobalPointer, planInstallFile, renderMirrorSource, undoClaudeImport, undoMarkedText, savedVerifyCommand } from './domain.mjs'

export function renderMirror(store, name) {
  const relative = `skills/${name}/SKILL.md`
  const source = store.readSource(relative)
  return renderMirrorSource(source, relative, store.hash(source).slice(0, 12))
}

export function generateMirrors(store) {
  let written = 0
  let skipped = 0
  for (const name of store.listSkills()) {
    const content = renderMirror(store, name)
    for (const directory of MIRROR_DIRS) {
      const path = `${directory}/skills/${name}/SKILL.md`
      if (store.read(path) === content) { skipped++; continue }
      store.write(path, content)
      written++
    }
  }
  return { written, skipped }
}

export function checkMirrors(store) {
  const mirrors = []
  for (const name of store.listSkills()) {
    let expected
    try { expected = renderMirror(store, name) }
    catch (error) { mirrors.push({ error: error.message }); continue }
    for (const directory of MIRROR_DIRS) {
      const path = `${directory}/skills/${name}/SKILL.md`
      mirrors.push({ path, expected, actual: store.read(path) })
    }
  }
  return mirrorErrors(store.readSourceIf('core/AGENTS.core.md'), mirrors)
}

export function applyAdapt(store, requestedCommand) {
  const verifyCommand = requestedCommand ?? savedVerifyCommand(store.read('AGENTS.md')) ?? '(미확정 — adapt 스킬이 사용자에게 확인)'
  const manifest = store.readManifest('.harness/adapt-manifest.json') ?? { version: VERSION, created: [], modified: [] }
  const lineCounts = store.listFiles().filter(capSource).map((path) => store.read(path).split('\n').length)
  const result = planAdapt({ agents: store.read('AGENTS.md'), claude: store.read('CLAUDE.md'), manifest, lineCounts, verifyCommand })
  for (const plan of result.plans) {
    if (plan.backup) store.copy(plan.path, `.harness/backup/${plan.path}.bak`)
    if (plan.state !== 'skipped') store.write(plan.path, plan.content)
  }
  store.write('.harness/adapt-manifest.json', JSON.stringify(result.manifest, null, 2) + '\n')
  return result
}

const ADAPT_UNDO = { 'AGENTS.md': undoMarkedText, 'CLAUDE.md': undoClaudeImport }

export function removeAdapt(store) {
  const manifest = store.readManifest('.harness/adapt-manifest.json')
  if (!manifest) return null
  const result = { restored: 0, removed: 0, kept: 0 }
  for (const path of new Set([...manifest.created, ...manifest.modified])) {
    const backup = `.harness/backup/${path}.bak`
    const plan = ADAPT_UNDO[path]?.(store.read(path), store.read(backup)) ?? { state: 'skipped' }
    if (plan.state === 'removed') { store.remove(path); result.removed++ }
    else if (plan.state === 'restored') { store.copy(backup, path); result.restored++ } // 디코딩하지 않은 원래 바이트
    else if (plan.state === 'updated') { store.write(path, plan.content); result.kept++ }
  }
  store.remove('.harness/backup', { recursive: true })
  store.remove('.harness/adapt-manifest.json')
  store.prune('.harness')
  return result
}

// 해시가 없는 옛 manifest는 고친 파일과 옛 버전을 구분할 수 없어, 목록에 있으면 설치한 그대로로 본다
const asInstalled = (store, manifest, path) => manifest.files.includes(path) && (!manifest.hashes || store.hashFile(path) === manifest.hashes[path])

export function installRules(store, globalPointer) {
  const files = [...new Set([...INSTALL_AREAS.flatMap((area) => store.listSourceFiles(area)), ...(store.sourceExists('lib/context-pack.mjs') ? INSTALL_RUNTIME_FILES : [])])].sort()
  const previous = store.readManifest('manifest.json') ?? { files: [] }
  const plans = files.map((path) => planInstallFile(store.installFile(path)))
  const foreign = plans.filter((plan) => plan.state === 'updated' && !asInstalled(store, previous, plan.path)).map((plan) => plan.path)
  if (foreign.length) throw new Error(`설치하지 않았거나 설치 뒤 고친 파일이라 덮어쓰지 않는다. 옮기거나 다른 --prefix를 쓴다:\n${foreign.map((path) => `  ${path}`).join('\n')}`)
  for (const plan of plans) if (plan.state !== 'skipped') store.write(plan.path, plan.content)
  for (const path of previous.files) if (!files.includes(path) && store.exists(path) && asInstalled(store, previous, path)) { store.remove(path); store.pruneParents(path) }
  store.ensureRoot()
  const records = new Map((previous.globalPointer ?? []).map((entry) => [entry.path, entry]))
  const core = store.installedCore()
  // 플래그 없이 갱신해도 이미 넣은 블록은 함께 갱신한다. 사용자가 지운 블록은 되살리지 않는다
  const pointers = store.pointerTargets()
    .filter((target) => globalPointer || (records.has(target.path) && BLOCK_RE.test(target.current ?? '')))
    .map((target) => planGlobalPointer(target, records.get(target.path), core))
  for (const plan of pointers) records.set(plan.path, plan.record)
  // 전역 파일을 고치기 전에 기록한다. 중간에 멈춰도 uninstall이 되돌릴 수 있다
  store.write('manifest.json', JSON.stringify({ version: VERSION, files, hashes: Object.fromEntries(files.map((path) => [path, store.hashFile(path)])), globalPointer: [...records.values()] }, null, 2) + '\n')
  for (const plan of pointers) {
    if (plan.backupPath) store.backupPointer(plan.path, plan.backupPath)
    if (plan.state !== 'skipped') store.writePointer(plan.path, plan.content)
  }
  return countPlans([...plans, ...pointers])
}

export function uninstallRules(store) {
  const manifest = store.readManifest('manifest.json')
  if (!manifest) return null
  let removed = 0
  const kept = []
  for (const entry of manifest.globalPointer ?? []) {
    const plan = undoMarkedText(store.readPointer(entry.path), entry.backup ? store.read(entry.backup) : null)
    if (plan.state === 'removed') store.removePointer(entry.path)
    else if (plan.state === 'restored') store.restorePointer(entry.path, entry.backup) // 디코딩하지 않은 원래 바이트
    else if (plan.state !== 'skipped') store.writePointer(entry.path, plan.content)
    if (entry.backup) store.remove(entry.backup)
    removed++
  }
  store.prune('backup')
  for (const path of manifest.files) {
    if (store.exists(path)) {
      if (asInstalled(store, manifest, path)) { store.remove(path); removed++ } else kept.push(path)
    }
    store.pruneParents(path)
  }
  store.remove('manifest.json')
  return { removed, kept }
}
