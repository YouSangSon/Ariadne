// install --global-pointer — opt-in 주입, 멱등, uninstall 원상 복원
// 실제 글로벌은 건드리지 않는다 — HOME을 격리 tmpdir로 바꿔 스폰
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync, cpSync, lstatSync, symlinkSync, readlinkSync, openSync, fstatSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const temporaryDirectories = []
after(() => { for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true }) })

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const run = (script, args, home) =>
  spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  })

const USER_CLAUDE_GLOBAL = '# 내 글로벌 규칙\n\n사용자가 직접 쓴 내용.\n'

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'harness-p6-home-'))
  temporaryDirectories.push(home)
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), USER_CLAUDE_GLOBAL)
  return home
}

test('기본 install은 글로벌 포인터를 주입하지 않는다', () => {
  const home = makeHome()
  const r = run('install.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)
  assert.ok(!existsSync(join(home, '.codex', 'AGENTS.md')))
})

test('--global-pointer: CLAUDE.md 포인터 블록 + 사용자 내용 보존, codex 코어 사본 생성', () => {
  const home = makeHome()
  const r = run('install.mjs', ['--global-pointer'], home)
  assert.equal(r.status, 0, r.stderr)

  const claude = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8')
  assert.ok(claude.includes('<!-- harness:begin'), '마커 없음')
  assert.ok(claude.includes(join(home, '.harness', 'core', 'AGENTS.core.md')), '포인터 경로 없음')
  assert.ok(claude.includes('사용자가 직접 쓴 내용'), '사용자 내용 유실')

  const codex = readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8')
  assert.ok(codex.includes('<!-- harness:begin'))
  const core = readFileSync(join(ROOT, 'core', 'AGENTS.core.md'), 'utf8')
  assert.ok(codex.includes(core.trim()), 'codex에 코어 규칙 사본 없음')
})

test('멱등: --global-pointer 재실행 시 파일 변경 0', () => {
  const home = makeHome()
  run('install.mjs', ['--global-pointer'], home)
  const claude1 = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8')
  const codex1 = readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8')
  const r = run('install.mjs', ['--global-pointer'], home)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), claude1)
  assert.equal(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8'), codex1)
})

test('uninstall: 포인터 블록 제거 — 기존 파일은 원상, 생성 파일은 삭제', () => {
  const home = makeHome()
  run('install.mjs', ['--global-pointer'], home)
  const r = run('uninstall.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)
  assert.ok(!existsSync(join(home, '.codex', 'AGENTS.md')), '생성 파일이 남아 있음')
})

test('uninstall: 설치 뒤 사용자가 고친 글로벌 파일은 블록만 걷어내고 수정은 남긴다', () => {
  const home = makeHome()
  run('install.mjs', ['--global-pointer'], home)
  const claude = join(home, '.claude', 'CLAUDE.md')
  const codex = join(home, '.codex', 'AGENTS.md')
  writeFileSync(claude, readFileSync(claude, 'utf8') + '\n설치 뒤 추가한 규칙.\n')
  writeFileSync(codex, readFileSync(codex, 'utf8') + '\n# 내 Codex 메모\n')
  const r = run('uninstall.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(claude, 'utf8'), USER_CLAUDE_GLOBAL + '\n설치 뒤 추가한 규칙.\n')
  assert.equal(readFileSync(codex, 'utf8'), '# 내 Codex 메모\n')
})

test('uninstall: 백업 기록이 없는 기존 파일을 통째로 지우지 않는다', () => {
  const home = makeHome()
  const claude = join(home, '.claude', 'CLAUDE.md')
  writeFileSync(claude, USER_CLAUDE_GLOBAL + '\n<!-- harness:begin v0.0.1 -->\n옛 포인터\n<!-- harness:end -->\n')
  mkdirSync(join(home, '.harness'))
  writeFileSync(join(home, '.harness/manifest.json'), JSON.stringify({ version: '0.0.1', files: [], globalPointer: [{ path: claude, backup: null }] }))
  run('install.mjs', ['--global-pointer'], home)
  const r = run('uninstall.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(claude, 'utf8'), USER_CLAUDE_GLOBAL)
})

test('uninstall: UTF-8이 아닌 기존 글로벌 파일은 백업의 원래 바이트로 되돌린다', () => {
  const home = makeHome()
  const claude = join(home, '.claude', 'CLAUDE.md')
  const original = Buffer.from('# caf\xe9 rules\n', 'latin1')
  writeFileSync(claude, original)
  run('install.mjs', ['--global-pointer'], home)
  const r = run('uninstall.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(readFileSync(claude), original)
})

test('installed context entrypoint includes its runtime closure and uninstall preserves foreign files', () => {
  const home = makeHome()
  const prefix = join(home, '.harness')
  const project = join(home, 'project')
  mkdirSync(join(project, '.harness', 'reqs'), { recursive: true })
  writeFileSync(join(project, '.harness', 'reqs', 'installed.yaml'), 'metadata:\n  req_id: installed\n  status: ready_for_routing\nrequirement:\n  user_intent: installed context works\n')
  const installed = run('install.mjs', [], home)
  assert.equal(installed.status, 0, installed.stderr)
  const manifest = JSON.parse(readFileSync(join(prefix, 'manifest.json'), 'utf8'))
  assert.ok(manifest.files.includes('lib/context-pack.mjs'))
  assert.ok(manifest.files.includes('modules/context/application.mjs'))
  const context = spawnSync(process.execPath, [join(prefix, 'lib/context-pack.mjs'), '--root', project, '--req', 'installed', '--budget', 'brief'], { cwd: home, encoding: 'utf8' })
  assert.equal(context.status, 0, context.stderr)
  assert.match(context.stdout, /installed context works/)
  assert.match(context.stdout, /## project_summary/)
  const foreign = join(prefix, 'modules/context/user-note.md')
  writeFileSync(foreign, 'keep my note')
  const removed = run('uninstall.mjs', [], home)
  assert.equal(removed.status, 0, removed.stderr)
  for (const path of manifest.files) assert.equal(existsSync(join(prefix, path)), false, path)
  assert.equal(readFileSync(foreign, 'utf8'), 'keep my note')
})

test('repeated global-pointer installs retain the original restoration records', () => {
  const home = makeHome()
  for (const args of [['--global-pointer'], ['--global-pointer']]) {
    const installed = run('install.mjs', args, home)
    assert.equal(installed.status, 0, installed.stderr)
  }
  const removed = run('uninstall.mjs', [], home)
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)
  assert.equal(existsSync(join(home, '.codex/AGENTS.md')), false)
})

test('문서의 갱신 명령처럼 플래그 없이 다시 설치해도 전역 블록을 갱신하고 uninstall이 되돌린다', () => {
  const home = makeHome()
  run('install.mjs', ['--global-pointer'], home)
  const codex = join(home, '.codex/AGENTS.md')
  writeFileSync(codex, readFileSync(codex, 'utf8').replace(/begin v[^ ]+ -->\n[^\n]+/, 'begin v0.0.1 -->\n옛 규칙'))
  // 해시를 적지 않고, 플래그 없이 갱신하면 블록 기록까지 비우던 옛 설치본
  const manifest = join(home, '.harness/manifest.json')
  const { hashes, ...old } = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...old, globalPointer: [] }))
  assert.equal(run('install.mjs', [], home).status, 0)
  assert.ok(!readFileSync(codex, 'utf8').includes('옛 규칙'), 'codex 사본이 갱신되지 않음')
  assert.equal(run('uninstall.mjs', [], home).status, 0)
  assert.equal(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)
  assert.ok(!existsSync(codex))
})

test('플래그 없는 갱신은 사용자가 지운 전역 블록을 되살리지 않는다', () => {
  const home = makeHome()
  run('install.mjs', ['--global-pointer'], home)
  writeFileSync(join(home, '.claude/CLAUDE.md'), USER_CLAUDE_GLOBAL)
  assert.equal(run('install.mjs', [], home).status, 0)
  assert.equal(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)
})

test('--help와 잘못된 옵션은 아무것도 바꾸지 않는다', () => {
  const home = makeHome()
  const prefix = join(home, 'prefix')
  for (const [script, flag] of [['install.mjs', '--prefix'], ['uninstall.mjs', '--prefix'], ['adapt-apply.mjs', '--target'], ['adapt-remove.mjs', '--target']]) {
    const help = run(script, ['--help', flag, prefix], home)
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /^Usage:/)
    for (const args of [['--global-pointr'], [flag], [flag, ''], [flag, '--global-pointer']]) assert.equal(run(script, args, home).status, 2, `${script} ${args}`)
  }
  assert.equal(run('adapt-apply.mjs', ['--target', prefix], home).status, 2, '없는 폴더를 만들면 안 된다')
  assert.deepEqual(readdirSync(home), ['.claude'])
})

test('설치하지 않은 파일은 덮어쓰지 않고 하나도 설치하지 않는다', () => {
  const home = makeHome()
  const mine = join(home, '.harness/lib/scrub.mjs')
  mkdirSync(dirname(mine), { recursive: true })
  writeFileSync(mine, '내 파일')
  const r = run('install.mjs', ['--global-pointer'], home)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /lib\/scrub\.mjs/)
  assert.equal(readFileSync(mine, 'utf8'), '내 파일')
  assert.deepEqual(readdirSync(join(home, '.harness')), ['lib'])
  assert.equal(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)
})

test('설치 뒤 고친 파일은 갱신이 덮어쓰지 않고 uninstall이 남긴다', () => {
  const home = makeHome()
  run('install.mjs', [], home)
  const core = join(home, '.harness/core/AGENTS.core.md')
  writeFileSync(core, '내가 고친 규칙')
  assert.equal(run('install.mjs', [], home).status, 1)
  const r = run('uninstall.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /core\/AGENTS\.core\.md/)
  assert.equal(readFileSync(core, 'utf8'), '내가 고친 규칙')
})

test('새 버전에서 빠진 파일은 갱신할 때 지운다', () => {
  const home = makeHome()
  run('install.mjs', [], home)
  const manifest = join(home, '.harness/manifest.json')
  const saved = JSON.parse(readFileSync(manifest, 'utf8'))
  const old = join(home, '.harness/skills/old/SKILL.md')
  mkdirSync(dirname(old))
  writeFileSync(old, saved.files[0])
  delete saved.hashes
  writeFileSync(manifest, JSON.stringify({ ...saved, files: [...saved.files, 'skills/old/SKILL.md'] }))
  assert.equal(run('install.mjs', [], home).status, 0)
  assert.ok(!existsSync(dirname(old)))
})

test('해시가 없는 옛 설치본을 갱신하면 바뀌거나 지워질 파일을 backup/에 남긴다', () => {
  const home = makeHome(), prefix = join(home, '.harness')
  run('install.mjs', [], home)
  const manifest = join(prefix, 'manifest.json'), saved = JSON.parse(readFileSync(manifest, 'utf8'))
  mkdirSync(join(prefix, 'skills/old'))
  writeFileSync(join(prefix, 'skills/old/SKILL.md'), '빠진 스킬')
  writeFileSync(join(prefix, 'core/AGENTS.core.md'), '내가 고친 규칙')
  delete saved.hashes
  writeFileSync(manifest, JSON.stringify({ ...saved, files: [...saved.files, 'skills/old/SKILL.md'] }))
  const r = run('install.mjs', [], home)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /backup\/files\/core\/AGENTS\.core\.md/)
  assert.equal(readFileSync(join(prefix, 'core/AGENTS.core.md'), 'utf8'), readFileSync(join(ROOT, 'core/AGENTS.core.md'), 'utf8'))
  assert.deepEqual(readdirSync(join(prefix, 'backup/files'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8')).sort(), ['내가 고친 규칙', '빠진 스킬'])
  assert.equal(run('uninstall.mjs', [], home).status, 0)
  assert.equal(readFileSync(join(prefix, 'backup/files/core/AGENTS.core.md'), 'utf8'), '내가 고친 규칙')
})

test('갱신이 중간에 실패해도 남긴 사본의 위치를 알려 준다', { skip: process.getuid?.() === 0 }, () => {
  const home = makeHome(), prefix = join(home, '.harness'), rules = join(prefix, 'core/AGENTS.core.md')
  run('install.mjs', [], home)
  const manifest = join(prefix, 'manifest.json'), { hashes, ...old } = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(rules, '내가 고친 규칙')
  writeFileSync(manifest, JSON.stringify(old))
  chmodSync(rules, 0o444)
  const r = run('install.mjs', [], home)
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stdout, /backup\/files\/core\/AGENTS\.core\.md/)
})

test('옛 버전으로 되돌렸다가 다시 갱신해도 앞서 남긴 사본을 덮어쓰지 않는다', () => {
  const home = makeHome(), prefix = join(home, '.harness'), rules = join(prefix, 'core/AGENTS.core.md')
  run('install.mjs', [], home)
  const manifest = join(prefix, 'manifest.json'), { hashes, ...old } = JSON.parse(readFileSync(manifest, 'utf8'))
  // 해시를 기록하지 않던 옛 버전이 설치한 상태
  const oldInstall = (content) => { writeFileSync(rules, content); writeFileSync(manifest, JSON.stringify(old)) }
  for (const content of ['내가 고친 규칙', '옛 버전의 규칙', '옛 버전의 규칙']) {
    oldInstall(content)
    assert.equal(run('install.mjs', [], home).status, 0)
  }
  assert.equal(readFileSync(join(prefix, 'backup/files/core/AGENTS.core.md'), 'utf8'), '내가 고친 규칙')
  assert.equal(readFileSync(join(prefix, 'backup/files.2/core/AGENTS.core.md'), 'utf8'), '옛 버전의 규칙')
  assert.ok(!existsSync(join(prefix, 'backup/files.3')))
})

test('전역 파일을 쓰다 실패한 설치도 uninstall과 재시도가 된다', { skip: process.getuid?.() === 0 }, () => {
  const home = makeHome()
  const codex = join(home, '.codex/AGENTS.md')
  mkdirSync(dirname(codex))
  writeFileSync(codex, '# 내 Codex 규칙\n')
  chmodSync(codex, 0o444)
  assert.equal(run('install.mjs', ['--global-pointer'], home).status, 1)
  assert.equal(run('uninstall.mjs', [], home).status, 0)
  assert.equal(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), USER_CLAUDE_GLOBAL)

  assert.equal(run('install.mjs', ['--global-pointer'], home).status, 1)
  chmodSync(codex, 0o644)
  const retried = run('install.mjs', ['--global-pointer'], home)
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(run('uninstall.mjs', [], home).status, 0)
  assert.equal(readFileSync(codex, 'utf8'), '# 내 Codex 규칙\n')
})

test('상대 --prefix도 전역 파일에는 절대 경로로 적는다', () => {
  const home = makeHome()
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/install.mjs'), '--prefix', 'pre', '--global-pointer'], { cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), /^@\/.*\/pre\/core\/AGENTS\.core\.md$/m)
})

test('검증 명령을 생략한 adapt 갱신은 저장한 명령을 유지한다', () => {
  const home = makeHome()
  run('adapt-apply.mjs', ['--target', home, '--verify-cmd', 'npm test'], home)
  assert.equal(run('adapt-apply.mjs', ['--target', home], home).status, 0)
  assert.match(readFileSync(join(home, 'AGENTS.md'), 'utf8'), /프로젝트 검증: `npm test`/)
})

test('블록 안을 고쳤으면 갱신·제거·재설치가 덮어쓰지 않고 알린다', () => {
  const home = makeHome()
  run('install.mjs', ['--global-pointer'], home)
  const codex = join(home, '.codex/AGENTS.md')
  const edited = readFileSync(codex, 'utf8').replace('<!-- harness:end -->', '내가 더한 규칙\n<!-- harness:end -->')
  writeFileSync(codex, edited)
  for (const [script, args] of [['install.mjs', []], ['install.mjs', ['--global-pointer']], ['uninstall.mjs', []], ['install.mjs', ['--global-pointer']]]) {
    const r = run(script, args, home)
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.includes(codex), `${script} ${args}`)
    assert.equal(readFileSync(codex, 'utf8'), edited)
  }
})

test('두 설치본은 서로의 전역 포인터를 건드리지 않는다', () => {
  const home = makeHome()
  const claude = join(home, '.claude/CLAUDE.md')
  const a = ['--prefix', join(home, 'a')], b = ['--prefix', join(home, 'b')]
  run('install.mjs', [...a, '--global-pointer'], home)
  writeFileSync(claude, USER_CLAUDE_GLOBAL)
  run('install.mjs', [...b, '--global-pointer'], home)
  const pointsToB = readFileSync(claude, 'utf8')
  assert.ok(pointsToB.includes(join(home, 'b')))
  assert.equal(run('install.mjs', a, home).status, 0)
  assert.equal(run('uninstall.mjs', a, home).status, 0)
  assert.equal(readFileSync(claude, 'utf8'), pointsToB)
})

test('다른 도구의 manifest.json이 있는 폴더는 건드리지 않는다', () => {
  const home = makeHome()
  const site = join(home, 'site')
  mkdirSync(site)
  writeFileSync(join(site, 'index.html'), '내 페이지')
  for (const manifest of [{ name: 'site', files: ['index.html'] }, { name: 'ext' }]) {
    writeFileSync(join(site, 'manifest.json'), JSON.stringify(manifest))
    for (const script of ['install.mjs', 'uninstall.mjs']) assert.equal(run(script, ['--prefix', site], home).status, 1)
    assert.deepEqual(readdirSync(site).sort(), ['index.html', 'manifest.json'])
    assert.deepEqual(JSON.parse(readFileSync(join(site, 'manifest.json'), 'utf8')), manifest)
  }
})

test('체크아웃 자체나 링크로 이어진 폴더에는 설치하지 않는다', () => {
  const home = makeHome()
  const source = join(home, 'source')
  cpSync(join(ROOT, 'core'), join(source, 'core'), { recursive: true })
  assert.equal(run('install.mjs', ['--root', source, '--prefix', source], home).status, 1)
  assert.deepEqual(readdirSync(source), ['core'])

  const mine = join(home, 'my-skills')
  mkdirSync(mine)
  mkdirSync(join(home, '.harness'))
  symlinkSync(mine, join(home, '.harness/skills'))
  const r = run('install.mjs', [], home)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /skills\//)
  assert.deepEqual(readdirSync(mine), [])
})

test('파일을 쓰다 멈춘 갱신은 다시 설치하거나 제거할 수 있다', { skip: process.getuid?.() === 0 }, () => {
  const home = makeHome()
  const source = join(home, 'source')
  cpSync(join(ROOT, 'core'), join(source, 'core'), { recursive: true })
  cpSync(join(ROOT, 'templates'), join(source, 'templates'), { recursive: true })
  const install = () => run('install.mjs', ['--root', source], home)
  assert.equal(install().status, 0)
  const core = join(source, 'core/AGENTS.core.md')
  const [template] = JSON.parse(readFileSync(join(home, '.harness/manifest.json'), 'utf8')).files.filter((path) => path.startsWith('templates/'))
  for (const path of [core, join(source, template)]) writeFileSync(path, readFileSync(path, 'utf8') + '\n새 버전\n')
  chmodSync(join(home, '.harness', template), 0o444)
  assert.equal(install().status, 1)
  assert.match(readFileSync(join(home, '.harness/core/AGENTS.core.md'), 'utf8'), /새 버전/)
  chmodSync(join(home, '.harness', template), 0o644)
  writeFileSync(core, readFileSync(core, 'utf8') + '그다음 버전\n')
  const retried = install()
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(run('uninstall.mjs', [], home).status, 0)
  assert.ok(!existsSync(join(home, '.harness/core')))
})

test('전역 파일이 링크면 링크를 유지하고 원본의 권한도 지킨다', () => {
  const home = makeHome()
  const claude = join(home, '.claude/CLAUDE.md'), real = join(home, 'dotfiles.md')
  writeFileSync(real, USER_CLAUDE_GLOBAL)
  chmodSync(real, 0o600)
  rmSync(claude)
  symlinkSync(real, claude)
  assert.equal(run('install.mjs', ['--global-pointer'], home).status, 0)
  assert.equal(readlinkSync(claude), real)
  const file = openSync(real)
  assert.equal(fstatSync(file).mode & 0o777, 0o600)
  assert.match(readFileSync(file, 'utf8'), /harness:begin/)
  closeSync(file)
  assert.equal(run('uninstall.mjs', [], home).status, 0)
  assert.equal(readFileSync(claude, 'utf8'), USER_CLAUDE_GLOBAL)
  assert.deepEqual(readdirSync(join(home, '.claude')), ['CLAUDE.md'])
})
