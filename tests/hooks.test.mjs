import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const temporaryDirectories = []
after(() => { for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true }) })

const HOOKS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks')

function runHook(script, stdinObj, root, env = {}) {
  return spawnSync(process.execPath, [join(HOOKS, script), '--root', root], {
    input: JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

const commitCmd = (msg, extra = '') =>
  ({ tool_input: { command: `git commit ${extra} -m ${JSON.stringify(msg)}` } })

const heredocCmd = (msg, extra = '') =>
  ({ tool_input: { command: `git commit ${extra} -m "$(cat <<'EOF'\n${msg}\nEOF\n)"` } })

const tmp = () => { const root = mkdtempSync(join(tmpdir(), 'harness-p4-')); temporaryDirectories.push(root); return root }

test('commit-message: 형식+REQ 참조가 유효하면 통과', () => {
  const r = runHook('commit-message.mjs', commitCmd('feat: 기능 추가\n\nREQ: demo'), tmp())
  assert.equal(r.status, 0, r.stderr)
})

test('commit-message: REQ 참조 없으면 차단(exit 2)', () => {
  const r = runHook('commit-message.mjs', commitCmd('feat: 기능 추가'), tmp())
  assert.equal(r.status, 2)
  assert.match(r.stderr, /REQ/)
})

test('commit-message: 탈출구 "REQ: none (<사유>)" 허용', () => {
  const r = runHook('commit-message.mjs', commitCmd('chore: 설정\n\nREQ: none (하네스 설정)'), tmp())
  assert.equal(r.status, 0, r.stderr)
})

test('commit-message: conventional 타입 아니면 차단', () => {
  const r = runHook('commit-message.mjs', commitCmd('업데이트함\n\nREQ: demo'), tmp())
  assert.equal(r.status, 2)
})

test('commit-message: 제목 70자 초과 차단', () => {
  const r = runHook('commit-message.mjs', commitCmd(`feat: ${'가'.repeat(70)}\n\nREQ: demo`), tmp())
  assert.equal(r.status, 2)
})

test('commit-message: --no-verify 차단', () => {
  const r = runHook('commit-message.mjs', commitCmd('feat: x\n\nREQ: demo', '--no-verify'), tmp())
  assert.equal(r.status, 2)
  assert.match(r.stderr, /no-verify/)
})

test('commit-message: 호스트 기본 heredoc 메시지를 읽는다', () => {
  assert.equal(runHook('commit-message.mjs', heredocCmd('fix: 훅 수정\n\n본문 "인용"\n\nREQ: demo'), tmp()).status, 0)
  const r = runHook('commit-message.mjs', heredocCmd('fix: 훅 수정'), tmp())
  assert.equal(r.status, 2)
  assert.match(r.stderr, /REQ/)
})

test('commit-message: -m 여러 개는 git처럼 문단으로 이어 읽는다', () => {
  const r = runHook('commit-message.mjs', { tool_input: { command: 'git commit -m "fix: x" -m "REQ: demo"' } }, tmp())
  assert.equal(r.status, 0, r.stderr)
})

test('commit-message: 메시지 안의 --no-verify 글자는 플래그가 아니다', () => {
  assert.equal(runHook('commit-message.mjs', commitCmd('docs: --no-verify 금지 이유\n\nREQ: demo'), tmp()).status, 0)
  assert.equal(runHook('commit-message.mjs', heredocCmd('docs: --no-verify 설명\n\nREQ: demo', '--no-verify'), tmp()).status, 2)
  // 셸은 앞 단어에 붙은 -m과 다른 -m의 값인 -m 뒤 인자를 플래그로 넘긴다
  for (const tail of [' y-m "--no-verify"', ' -m -m "--no-verify"']) {
    const cmd = { tool_input: { command: `git commit -m "fix: x\n\nREQ: demo"${tail}` } }
    assert.equal(runHook('commit-message.mjs', cmd, tmp()).status, 2, tail)
  }
})

test('commit-message: 명령 치환으로 만든 메시지는 읽을 수 없으니 막지 않는다', () => {
  const r = runHook('commit-message.mjs', { tool_input: { command: `git commit -m "$(printf 'fix: x')"` } }, tmp())
  assert.equal(r.status, 0, r.stderr)
})

test('commit-message: git commit이 아닌 명령은 통과', () => {
  const r = runHook('commit-message.mjs', { tool_input: { command: 'ls -la' } }, tmp())
  assert.equal(r.status, 0)
})

test('감사: 훅 발화가 .harness/audit.jsonl에 append된다', () => {
  const root = tmp()
  runHook('commit-message.mjs', commitCmd('feat: x\n\nREQ: demo'), root)
  runHook('commit-message.mjs', commitCmd('bad'), root)
  const audit = join(root, '.harness', 'audit.jsonl')
  assert.ok(existsSync(audit), 'audit.jsonl 없음')
  const lines = readFileSync(audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].hook, 'commit-message')
  assert.deepEqual([lines[0].decision, lines[1].decision], ['pass', 'block'])
})

test('감사: detail의 비밀값은 가려서 기록한다', () => {
  const root = tmp()
  runHook('commit-message.mjs', commitCmd(`bad ghp_${'a'.repeat(36)}`), root)
  const text = readFileSync(join(root, '.harness', 'audit.jsonl'), 'utf8')
  assert.doesNotMatch(text, /ghp_a{36}/)
})

test('handoff-check: stop_hook_active면 즉시 통과 — 무한루프 방지', () => {
  const r = runHook('handoff-check.mjs', { stop_hook_active: true }, tmp())
  assert.equal(r.status, 0)
})

test('handoff-check: advisory 전용 — handoff 없어도 exit 0 (fail-open 명시)', () => {
  const r = runHook('handoff-check.mjs', { stop_hook_active: false }, tmp())
  assert.equal(r.status, 0)
})

test('handoff-check: 안내는 사용자 화면에 뜨는 systemMessage JSON으로 낸다', () => {
  const r = runHook('handoff-check.mjs', { stop_hook_active: false }, tmp())
  assert.equal(r.status, 0)
  assert.match(JSON.parse(r.stdout).systemMessage, /handoff/)
})

test('session-start: 항상 exit 0 (advisory 전용), stale이면 안내 문구', () => {
  const r = runHook('session-start.mjs', {}, tmp(), { HOME: tmp() })
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
})

test('session-start: 버전이 다르면 안내를 stdout으로 내 호스트가 모델 문맥에 넣게 한다', () => {
  const home = tmp()
  mkdirSync(join(home, '.harness'))
  writeFileSync(join(home, '.harness', 'manifest.json'), JSON.stringify({ version: '0.0.0-old' }))
  const r = runHook('session-start.mjs', {}, tmp(), { HOME: home })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /0\.0\.0-old/)
})

test('훅 입력이 깨진 JSON이어도 죽지 않는다 (fail-open, 감사에 기록)', () => {
  const root = tmp()
  const r = spawnSync(process.execPath, [join(HOOKS, 'commit-message.mjs'), '--root', root], {
    input: '{깨진 json',
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, 'fail-open이어야 함')
})
