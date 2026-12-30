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

function assertInside(store, paths) {
  const outside = paths.filter(store.outside)
  if (outside.length) throw new Error(`링크 때문에 대상 폴더 밖을 고치게 되어 멈춘다:\n${outside.map((path) => `  ${path}`).join('\n')}`)
}
// 받은 저장소의 링크가 저장소 밖 파일을 가리킬 수 있다
const ADAPT_PATHS = ['AGENTS.md', 'CLAUDE.md', '.harness/adapt-manifest.json', '.harness/backup/AGENTS.md.bak', '.harness/backup/CLAUDE.md.bak']

export function applyAdapt(store, requestedCommand) {
  assertInside(store, ADAPT_PATHS)
  const verifyCommand = requestedCommand ?? savedVerifyCommand(store.read('AGENTS.md')) ?? '(미확정 — adapt 스킬이 사용자에게 확인)'
  const manifest = store.readManifest('.harness/adapt-manifest.json') ?? { version: VERSION, created: [], modified: [] }
  const lineCounts = store.listFiles().filter(capSource).map((path) => store.read(path).split('\n').length)
  const result = planAdapt({ agents: store.read('AGENTS.md'), claude: store.read('CLAUDE.md'), sameFile: store.sameFile('AGENTS.md', 'CLAUDE.md'), manifest, lineCounts, verifyCommand })
  for (const plan of result.plans) if (plan.backup) store.copy(plan.path, `.harness/backup/${plan.path}.bak`)
  // 파일을 고치기 전에 기록한다. 중간에 멈춰도 adapt-remove가 되돌릴 수 있다
  store.write('.harness/adapt-manifest.json', JSON.stringify(result.manifest, null, 2) + '\n')
  for (const plan of result.plans) if (plan.state !== 'skipped') store.write(plan.path, plan.content)
  return result
}

const ADAPT_UNDO = { 'AGENTS.md': undoMarkedText, 'CLAUDE.md': undoClaudeImport }

export function removeAdapt(store) {
  assertInside(store, ADAPT_PATHS)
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

function installManifest(store) {
  const manifest = store.readManifest('manifest.json')
  if (manifest && !(Array.isArray(manifest.files) && Array.isArray(manifest.globalPointer))) throw new Error('manifest.json이 Ariadne 설치 기록이 아니다. 다른 --prefix를 쓴다')
  return manifest
}
// 해시가 없는 옛 manifest는 고친 파일과 옛 버전을 구분할 수 없어, 목록에 있으면 설치한 그대로로 본다
const knownHashes = (store, manifest, path) => !manifest.files.includes(path) ? [] : manifest.hashes ? [manifest.hashes[path]].flat() : store.exists(path) ? [store.hashFile(path)] : []
const asInstalled = (store, manifest, path) => knownHashes(store, manifest, path).includes(store.hashFile(path))
const blockHash = (store, text) => { const block = text?.match(BLOCK_RE)?.[0].trim(); return block && store.hash(block) }
const editedBlock = (record, hash) => Boolean(hash && record?.blocks && !record.blocks.includes(hash))

export function installRules(store, globalPointer, onBackup = () => {}) {
  if (store.isSource()) throw new Error('Ariadne 체크아웃에는 설치하지 않는다. 다른 --prefix를 쓴다')
  const files = [...new Set([...INSTALL_AREAS.flatMap((area) => store.listSourceFiles(area)), ...(store.sourceExists('lib/context-pack.mjs') ? INSTALL_RUNTIME_FILES : [])])].sort()
  const previous = installManifest(store) ?? { version: VERSION, files: [], hashes: {}, globalPointer: [] }
  const plans = files.map((path) => planInstallFile(store.installFile(path)))
  // 해시가 없으면 고친 파일인지 알 수 없으므로, 바꾸거나 지울 파일의 사본을 남긴다
  const unsure = previous.hashes ? [] : previous.files.filter((path) => store.exists(path) && plans.find((plan) => plan.path === path)?.state !== 'skipped')
  const backedUp = unsure.map((path) => {
    // 앞선 갱신이 남긴 사본이 고친 내용의 마지막 사본일 수 있으므로 덮어쓰지 않는다
    for (let n = 1; ; n++) {
      const copy = `backup/files${n === 1 ? '' : `.${n}`}/${path}`
      if (!store.exists(copy) || store.hashFile(copy) === store.hashFile(path)) return copy
    }
  })
  assertInside(store, [...files, ...previous.files, 'manifest.json', 'backup', ...backedUp])
  const foreign = plans.filter((plan) => plan.state === 'updated' && !asInstalled(store, previous, plan.path)).map((plan) => plan.path)
  if (foreign.length) throw new Error(`설치하지 않았거나 설치 뒤 고친 파일이라 덮어쓰지 않는다. 옮기거나 다른 --prefix를 쓴다:\n${foreign.map((path) => `  ${path}`).join('\n')}`)

  const records = new Map(previous.globalPointer.map((entry) => [entry.path, entry]))
  const core = store.installedCore()
  const kept = []
  const pointers = store.pointerTargets().flatMap((target) => {
    const current = blockHash(store, target.current), record = records.get(target.path)
    // 플래그 없이 갱신해도 이미 넣은 블록은 함께 갱신한다. 사용자가 지운 블록은 되살리지 않는다
    if (!globalPointer && !(current && (record || !previous.hashes))) return []
    const plan = planGlobalPointer(target, record, core), next = blockHash(store, plan.content)
    // 기록에 없는 블록은 사용자가 고쳤거나 다른 설치본의 것이다
    if (current && current !== next && (record ? editedBlock(record, current) : previous.hashes)) { kept.push(target.path); return [] }
    return [{ ...plan, blocks: [current, next].filter(Boolean) }]
  })
  const save = (version, paths, hashes, blocks) => {
    for (const plan of pointers) records.set(plan.path, { ...plan.record, blocks: blocks(plan) })
    store.write('manifest.json', JSON.stringify({ version, files: paths, hashes: Object.fromEntries(paths.map((path) => [path, hashes(path)])), globalPointer: [...records.values()] }, null, 2) + '\n')
  }
  const installed = new Map(plans.map((plan) => [plan.path, store.hash(plan.content)]))
  for (const [index, path] of unsure.entries()) if (!store.exists(backedUp[index])) store.copy(path, backedUp[index])
  // 뒤에서 멈추면 다음 갱신은 해시를 알게 되어 사본을 다시 말하지 않으므로 바꾸기 전에 알린다
  if (backedUp.length) onBackup(backedUp)
  // 고치기 전에 이전 해시와 새 해시를 함께 기록한다. 중간에 멈춰도 다시 설치하거나 제거할 수 있다
  save(previous.version, [...new Set([...previous.files, ...files])].sort(), (path) => [...knownHashes(store, previous, path), installed.get(path)].filter(Boolean), (plan) => plan.blocks)
  for (const plan of plans) if (plan.state !== 'skipped') store.write(plan.path, plan.content)
  for (const path of previous.files) if (!files.includes(path) && store.exists(path) && asInstalled(store, previous, path)) { store.remove(path); store.pruneParents(path) }
  for (const plan of pointers) {
    if (plan.backupPath) store.backupPointer(plan.path, plan.backupPath)
    if (plan.state !== 'skipped') store.writePointer(plan.path, plan.content)
  }
  save(VERSION, files, (path) => [installed.get(path)], (plan) => plan.blocks.slice(-1))
  return { ...countPlans([...plans, ...pointers]), kept }
}

export function uninstallRules(store) {
  const manifest = installManifest(store)
  if (!manifest) return null
  assertInside(store, manifest.files)
  let removed = 0
  const kept = []
  for (const entry of manifest.globalPointer) {
    const current = store.readPointer(entry.path)
    if (editedBlock(entry, blockHash(store, current))) kept.push(entry.path)
    else {
      const plan = undoMarkedText(current, entry.backup ? store.read(entry.backup) : null)
      if (plan.state === 'removed') store.removePointer(entry.path)
      else if (plan.state === 'restored') store.restorePointer(entry.path, entry.backup) // 디코딩하지 않은 원래 바이트
      else if (plan.state !== 'skipped') store.writePointer(entry.path, plan.content)
      removed++
    }
    if (entry.backup) store.remove(entry.backup)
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
