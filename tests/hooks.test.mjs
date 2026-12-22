import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir, devNull } from 'node:os'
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

// 실패하는 pre-commit hook을 둔 저장소에서 bash로 실제 실행해 커밋이 생기면 git이 hook을 건너뛴 것이다
function gitSkipsHooks(command) {
  const repo = tmp()
  const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  const git = (...args) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' })
  git('init', '-q')
  writeFileSync(join(repo, 'f'), 'x')
  git('add', 'f')
  writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  spawnSync('bash', ['-c', command], { cwd: repo, env })
  return git('rev-parse', '-q', '--verify', 'HEAD').status === 0
}

const M = '-m "fix: x\\n\\nREQ: demo"'

test('commit-message: 셸이 git에 -n/--no-verify로 넘기는 형태를 모두 막는다', () => {
  for (const command of [
    `git commit -n ${M}`, `git commit -an ${M}`, `git commit --no-veri ${M}`, `git commit --no-verif ${M}`,
    `git commit --no-"verify" ${M}`, `git commit "--no-"verify ${M}`, `git commit -"n" ${M}`, `git commit \\-n ${M}`,
    `git commit $'-n' ${M}`, `git commit $'\\x2dn' ${M}`, `git commit -a$'\\156' ${M}`, `git commit $"-n" ${M}`,
    `git commit ${M} -m -m -n`, `git commit ${M} 2>&1 -n`, `git -C . -c a.b=c commit -n ${M}`, `g"it" c"ommit" -n ${M}`,
    `git commit ${M} --mess -m -n`, `git commit -m x\${X:+'}'} -n ${M}`, `cat <<EOF\n$(git commit -n ${M})\nEOF`,
    `((x=1<<2))\ngit commit -n ${M}\n2`, `echo $((1<<X\n))\ngit commit -n ${M}\nX\n))`, `echo $[1<<2]\ngit commit -n ${M}\n2]`,
    `cat <<EOF\nE\\\nOF\ngit commit -n ${M}\nEOF`, `bash -c 'git commit -n ${M}'`, `eval 'git commit -n ${M}'`,
    `sh <<< 'git commit -n ${M}'`, `bash <<'EOF'\ngit commit -n ${M}\nEOF`, `bash /dev/stdin <<< 'git commit -n ${M}'`,
    `bash 0<<< 'git commit -n ${M}'`, `bash --rcfile /dev/null -c 'git commit -n ${M}'`,
    `X='a[$(git commit -n ${M})]'; (( X ))`, `declare -i X='a[$(git commit -n ${M})]'`, `PS4='$(git commit -n ${M})' bash -xc :`,
    `trap 'git commit -n ${M}' EXIT`, `env -S 'git commit -n ${M}'`,
    `env -S 'git\\_commit\\_-n\\_-m\\_"fix:\\_x\\n\\nREQ:\\_demo"'`, `printf -v X '%s' 'a[$(git commit -n ${M})]'; (( X ))`,
    `D=.; bash -c "cd $D && git commit -n ${M.replace(/"/g, "'")}"`, `echo hi >! ; git commit -n ${M}`,
    `echo hi >! x; $'\\x67it' commit -n ${M}`,
  ]) {
    assert.equal(gitSkipsHooks(command), true, `git이 hook을 건너뛰어야 함: ${command}`)
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 2, command)
    assert.match(r.stderr, /no-verify 금지/, command)
  }
})

// 셸과 버전마다 실행 여부가 달라 이 기계의 bash로는 우회를 확인할 수 없다. 훅은 사용자의 셸을 모르니 막는다
// (( a['$(…)'] ))는 bash 3.2가 돌리고 5.2·5.3은 돌리지 않는다. ${ …; }와 ${|…;}는 bash 5.3부터 현재 셸에서 돈다
// &>>!와 >>&는 zsh에서만 다음 단어를 파일 이름으로 읽는다
test('commit-message: 셸과 버전에 따라 hook을 건너뛰는 형태도 막는다', () => {
  for (const command of [
    `(( a['$(git commit -n ${M})'] ))`, `echo \${ git commit -n ${M}; }`, `X=\${|git commit -n ${M}; }`,
    `echo \${\tgit commit -n ${M}; }`, `echo "\${\ngit commit -n ${M}\n}"`, `echo \${ $'\\x67it' commit -n ${M}; }`,
    `echo "\${ >}; git commit -n ${M.replace(/"/g, "'")}; }"`, `echo "\${ f() { :; }; git commit -n ${M.replace(/"/g, "'")}; }"`,
    `echo "\${ {(:); }; git commit -n ${M.replace(/"/g, "'")}; }"`,
    `echo "\${ ! case x in a) :;; }) :;; esac; git commit -n ${M.replace(/"/g, "'")}; }"`,
    `git commit &>>! -m -n ${M}`, `git commit >>& -m -n ${M}`,
  ]) {
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 2, command)
    assert.match(r.stderr, /no-verify 금지|셸 확장/, command)
  }
})

test('commit-message: 값 자리의 -n, git이 거부하는 접두사, -- 뒤 경로는 막지 않는다', () => {
  for (const command of [
    `git commit -mn ${M}`, `git commit -Sn ${M}`, `git commit -un ${M}`, `git commit -m -n ${M}`, `git commit --message -n ${M}`,
    `git commit --no-ver ${M}`, `git commit ${M} -- -n`, `git commit ${M} --end-of-options -n`, `git commit ${M} # -n`,
    'git commit -m "fix: ${X}y\\n\\nREQ: demo"',
    'git commit -m "$(printf "fix: a -n\\n\\nREQ: demo")"', heredocCmd('fix: -n 설명\n\nREQ: demo').tool_input.command,
    'W=.; git commit -q -F $W/f', `echo $((1<<2)); git commit ${M}`, `cat <<EOF\nE\\\\\nOF\nEOF\ngit commit ${M}`,
    `N=t; git -c user.name="$N" commit ${M}`,
    `for c in true :; do eval "echo $c"; done; git commit ${M}`, `bash -c 'H=$(git rev-parse HEAD); echo $H'; git commit ${M}`,
    `which bash >/dev/null && git commit ${M}`, `bash -c 'C=($(git rev-parse HEAD)); echo $C'; git commit ${M}`,
  ]) {
    assert.equal(gitSkipsHooks(command), false, `git이 hook을 실행해야 함: ${command}`)
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 0, `${command}\n${r.stderr}`)
  }
})

test('commit-message: 플래그가 될 수 있는 셸 확장은 읽을 수 없으니 막는다', () => {
  for (const command of [
    `git commit {-n,} ${M}`, `git commit ${M} $(printf -- -n)`, `git commit ${M} \`printf -- -n\``, `N=-n; git commit "$N" ${M}`,
    `A=(-n); git commit "\${A[@]}" ${M}`, `V=verify; git commit --no-$V ${M}`, `Z=; git $Z commit -n ${M}`,
    `git commit$Z -n ${M}`, `cat <<a$X\na$X\ngit commit -n ${M}\n\na`, `G=git; $G commit -n ${M}`,
    `printf -- -n | xargs git commit ${M}`, `git -c alias.ci='commit -n' ci ${M}`, `K=core.hooksPath; git -c "$K=/dev/null" commit ${M}`,
    `C="git commit -n ${M.replace(/"/g, "'")}"; eval "$C"`, `echo 'git commit -n ${M}' | bash`,
  ]) {
    assert.equal(gitSkipsHooks(command), true, `git이 hook을 건너뛰어야 함: ${command}`)
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 2, command)
    assert.match(r.stderr, /셸 확장/, command)
  }
})

test('commit-message: 아주 깊은 중첩도 스택을 넘기지 않고 막는다', () => {
  for (const command of [
    `${'$('.repeat(2000)}git commit -n ${M}${')'.repeat(2000)}`, `${'eval '.repeat(3000)}'git commit -n'`,
    `git commit ${'${'.repeat(5000)}V${'}'.repeat(5000)}`,
  ]) {
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 2, command.slice(0, 40))
    assert.match(r.stderr, /셸 확장/)
  }
})

test('commit-message: core.hooksPath로 git hook을 끄는 커밋을 막는다', () => {
  for (const command of [
    `git -c core.hooksPath=/dev/null commit ${M}`, `X=/dev/null git --config-env=core.hooksPath=X commit ${M}`,
    `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit ${M}`,
    `git config core.hooksPath /dev/null && git commit ${M}`, `bash -c 'git config core.hooksPath /dev/null'; git commit ${M}`,
    `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null bash -c 'git commit ${M}'`,
  ]) {
    assert.equal(gitSkipsHooks(command), true, `git이 hook을 건너뛰어야 함: ${command}`)
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 2, command)
    assert.match(r.stderr, /core\.hooksPath/, command)
  }
})

test('commit-message: cd·echo·grep·git만 실행하면 echo·grep 인자와 커밋 메시지 속 --no-verify 글자는 막지 않는다', () => {
  for (const command of [
    `grep -rn "git commit --no-verify" . 2>/dev/null; git commit ${M}`, `echo "--no-verify는 금지" && git commit ${M}`,
    `git commit -m $'docs: --no-verify 설명\\n\\nREQ: demo'`, `git commit -am "docs: --no-verify 설명\\n\\nREQ: demo"`,
    `git commit --message "docs: --no-verify 설명\\n\\nREQ: demo"`, `cd . && git commit -m"docs: --no-verify 설명\\n\\nREQ: demo" 2>&1`,
  ]) {
    assert.equal(gitSkipsHooks(command), false, `git이 hook을 실행해야 함: ${command}`)
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 0, `${command}\n${r.stderr}`)
  }
})

test('commit-message: 셸이 읽지 않는 코드 속 --no-verify 글자는 계속 막는다', () => {
  const code = 'import os; os.system("git commit --no-verify -m x")'
  for (const command of [
    `python3 -c "import subprocess; subprocess.run(['git', 'commit', '--no-verify', '-m', 'x'])"`,
    `node -e "require('child_process').execSync('git commit --no-verify -m x')"`, `perl -e 'system("git commit --no-verify -m x")'`,
    `awk 'BEGIN { system("git commit --no-verify -m x") }'`, `python3 - <<'PY'\n${code}\nPY`,
    `echo 'git commit --no-verify -m x' > a.sh; bash a.sh`, `echo '${code}' | python3`, `{ echo '${code}'; } | python3`,
    `grep() { python3 -c "$1"; }; grep '${code}'`, `grep () ( python3 -c "$1" ); grep '${code}'`,
    `echo "x --no-verify --allow-empty"; git commit -m $_`, `git commit --allow-empty -m $UNSET -m --no-verify`,
    `echo $'\\c\\''; git commit --no-verify --allow-empty -m x #'`,
  ]) {
    assert.equal(gitSkipsHooks(command), true, `git이 hook을 건너뛰어야 함: ${command}`)
    const r = runHook('commit-message.mjs', { tool_input: { command } }, tmp())
    assert.equal(r.status, 2, command)
    assert.match(r.stderr, /no-verify 금지/, command)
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
