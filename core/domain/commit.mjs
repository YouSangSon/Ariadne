const TYPES = /^(feat|fix|refactor|docs|test|chore|perf|ci|style|build)(\(.+\))?: .+/
export const REQ_LINE = /^REQ: ([a-z0-9][a-z0-9-]*|none \(.+\))$/m
const SUBJECT_MAX = 70
const NO_VERIFY = '--no-verify 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라'
const UNREADABLE = '셸 확장이나 읽지 못한 구문 때문에 git commit 인자가 --no-verify인지 확인할 수 없다 — 플래그는 그대로 쓰고, 경로 확장은 -- 뒤에, 값 확장은 따옴표 안에 넘겨라'
const HOOKS_PATH = 'core.hooksPath를 바꿔 git hook을 끄는 커밋 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라'
// git 2.56 commit 옵션표에서 뽑았다. --no-ver까지는 --no-verbose와 겹쳐 git이 모호하다며 거부한다
const NO_VERIFY_LONG = ['no-veri', 'no-verif', 'no-verify']
const VALUE_LONG = ['author', 'cleanup', 'date', 'file', 'fixup', 'inter-hunk-context', 'message', 'pathspec-from-file', 'reedit-message', 'reuse-message', 'squash', 'template', 'trailer', 'unified']
const VALUE_SHORT = 'mFcCtU', OPTIONAL_SHORT = 'Su'
const GIT_VALUE = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--shallow-file', '--attr-source']
const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash']
// GNU env의 긴 옵션. git처럼 줄여 쓸 수 있고, 앞의 넷은 다음 단어를 값으로 받는다
const ENV_LONG = ['argv0', 'chdir', 'split-string', 'unset', 'block-signal', 'debug', 'default-signal', 'help', 'ignore-environment', 'ignore-signal', 'list-signal-handling', 'null', 'version']
// 이 명령만 실행하면 echo·grep 인자와 git commit 메시지 값을 코드로 읽는 프로그램이 없다
const DATA_COMMANDS = ['cd', 'echo', 'grep', 'git']
// git은 이 환경변수의 설정을 -c처럼 읽어, core.hooksPath를 넣을 수 있다
const CONFIG_ENV = /^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+)=/
// 셸 구문과 다시 읽는 문자열이 이보다 깊으면 읽지 못한 것으로 본다. 스택이 넘치면 훅이 exit 1로 끝나 커밋이 통과한다
const MAX_NESTING = 100
let nesting = 0
const nest = (fail, read) => {
  if (nesting >= MAX_NESTING) return fail
  nesting++
  try { return read() } finally { nesting-- }
}
// zsh는 >!를 다음 단어가 파일 이름인 리다이렉션으로, bash는 >와 파일 이름 !로 읽는다. 어느 셸인지 모르니 둘 다 읽는다
let bashReading = false
const OPERATORS = ['&>>!', '&>>|', '>>&!', '>>&|', ';;&', '&>>', '>>&', '<<<', '<<-', '>&|', '>&!', '&>|', '&>!', '>>|', '>>!', '&&', '||', ';;', ';&', '|&', '&>', '<<', '<>', '<&', '>>', '>&', '>|', '>!', '&', '|', ';', '(', ')', '<', '>']
// heredoc 인자를 먼저 시도한다 — 본문의 따옴표가 바깥 문자열을 끝내지 않는다
const MESSAGE_ARG = /-m\s+(?:"\$\(cat\s+<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2\n([\s\S]*?)\n[ \t]*\3[ \t]*\n\s*\)"|("(?:[^"\\]|\\.)*"|'[^']*'))/g

export function checkCommitCommand(command) {
  const bypass = hookBypassInBothShells(command)
  if (bypass) return { ok: false, reason: bypass }
  if (!/\bgit\b[\s\S]*\bcommit\b/.test(command)) return { ok: true, skip: true }
  const paragraphs = []
  let unreadable = false
  for (const match of command.matchAll(MESSAGE_ARG)) {
    // <<- 는 bash처럼 각 줄 앞의 탭을 지운다
    if (match[4] !== undefined) { paragraphs.push(match[1] ? match[4].replace(/^\t+/gm, '') : match[4]); continue }
    if (match[5].startsWith('"$(')) unreadable = true
    paragraphs.push(match[5].slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"'))
  }
  // 셸 단어로 못 읽은 곳(python -c '…')의 --no-verify 글자도 막는다. 데이터로만 쓰이는 단어와 메시지 인자 안의 글자는 플래그가
  // 아니지만, 메시지 인자 전체가 --no-verify면 셸이 플래그로 넘겼을 수 있다
  let text = command
  for (const { start, end } of dataWords(command)) text = text.slice(0, start) + '\0'.repeat(end - start) + text.slice(end)
  // 확장($_, $1, 사라지는 $X)과 함수 정의·산술식은 가린 단어를 다시 읽거나 플래그 자리로 옮길 수 있으니 가리지 않는다
  if (/[$`(]/.test(text)) text = command
  if (/--no-verify\b/.test(text.replace(MESSAGE_ARG, ' ')) || paragraphs.includes('--no-verify')) return { ok: false, reason: NO_VERIFY }
  if (paragraphs.length === 0 || unreadable) return { ok: true, skip: true } // -F/에디터/명령 치환 커밋은 verify가 검사
  const msg = paragraphs.join('\n\n')
  const subject = msg.split('\n')[0]
  if (!TYPES.test(subject)) return { ok: false, reason: `제목이 conventional 형식이 아님: "${subject}"` }
  if (subject.length > SUBJECT_MAX) return { ok: false, reason: `제목 ${subject.length}자 — ${SUBJECT_MAX}자 초과` }
  if (!REQ_LINE.test(msg)) return { ok: false, reason: '커밋 불변식: "REQ: <slug>" 또는 "REQ: none (<사유>)" 줄이 필요' }
  return { ok: true }
}

// 한 셸에서라도 확실한 우회면 막고, 아니면 한 셸에서라도 읽지 못한 것을 돌려준다
function hookBypassInBothShells(command) {
  const zsh = hookBypass(command).reason
  if (zsh && zsh !== UNREADABLE) return zsh
  bashReading = true
  try {
    const bash = hookBypass(command).reason
    return bash && bash !== UNREADABLE ? bash : zsh ?? bash
  } finally { bashReading = false }
}

// 명령이 cd·echo·grep과 설정을 바꾸지 않는 git만 실행하고 출력을 파이프나 파일로 보내지 않으면, 어떤 프로그램도 echo·grep
// 인자와 git commit 메시지 값을 코드로 읽지 않는다. 그 정적 단어를 돌려준다. 함수 정의, 대입, 다른 프로그램이 하나라도 있으면
// 없다. 메시지 값은 MESSAGE_ARG가 따옴표 메시지를 다루듯 데이터로 본다.
// shortcut: heredoc 메시지(git commit -F - <<EOF)와 파이프로 잇는 grep(… | head)은 그대로 막는다. 실제 명령에서 자주 막히면 넓힌다
function dataWords(command) {
  // zsh로 읽는다. bash로 읽어 달라지는 곳은 !로 끝나는 리다이렉션뿐이고, 그 명령은 출력을 파일로 보내 데이터 단어가 없다
  const { words, failed, piped, top } = shellWords(command)
  if (failed || piped) return []
  const data = []
  for (let i = 0; i < words.length; i++) {
    const name = words[i]
    if (!name || words[i - 1]) continue
    if (name.dynamic || !DATA_COMMANDS.includes(name.text)) return []
    let j = i + 1
    const found = []
    if (name.text === 'git') {
      for (; words[j] && !words[j].dynamic && words[j].text.startsWith('-'); j += GIT_VALUE.includes(words[j].text) ? 2 : 1) {
        const option = words[j].text
        if (option === '-c' || option === '--config-env' || option.startsWith('--config-env=')) return []
      }
      if (words[j] && (words[j].dynamic || words[j].text === 'config')) return []
      if (words[j]?.text === 'commit') commitBypass(words, j + 1, found)
    } else if (name.text !== 'cd') for (; words[j]; j++) found.push(words[j])
    if (i < top) data.push(...found.filter(word => !word.dynamic))
  }
  return data
}

// git 명령마다 commit 인자를 git의 옵션 파서처럼 읽는다
// { reason, opaque: 명령 자리에 확장이 있다 }. memo는 중첩 명령의 같은 문자열을 한 번만 읽게 해, eval eval …이
// 지수 시간이 되지 않게 한다
function hookBypass(command, memo = new Map()) {
  if (!memo.has(command)) {
    const result = { reason: undefined, opaque: false }
    memo.set(command, result)
    result.reason = readCommands(command, memo, result)
  }
  return memo.get(command)
}

function readCommands(command, memo, result) {
  const { words, failed } = shellWords(command)
  let unknown = failed, commits = false, hooks = false, xargs = false
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (!word) { xargs = false; continue }
    // 대입(X=$(…))은 명령이 아니고, 그 뒤 단어는 여전히 명령 자리다
    const previous = words[i - 1], assignment = w => /^[A-Za-z_]\w*=/.test(w.text)
    const head = !previous || assignment(previous) || (!previous.dynamic && /^(?:do|then|else|elif|if|while|until|time|!|\{|exec|command|builtin|env|sudo|nohup|nice)$/.test(previous.text))
    if (word.dynamic && head && !assignment(word)) result.opaque = true
    const name = word.text.slice(word.text.lastIndexOf('/') + 1)
    if (!word.dynamic && CONFIG_ENV.test(word.text)) hooks = true
    if (!word.dynamic && name === 'xargs') xargs = true
    // bash -c, eval, alias가 다시 읽는 문자열도 명령으로 읽는다. 그 명령 자리가 확장이면 실행할 코드를 모른다
    const texts = word.dynamic ? [] : nestedCommands(words, i, name, head)
    // 대입한 글자 속 $(…)와 `…`는 산술식(a[$(…)])과 PS4가 다시 읽어 실행한다
    if (word.code && /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(word.text)) texts.push(word.multi || word.opaque ? null : word.template)
    // printf -v로 넣은 값의 첨자도 산술식이 실행한다. 대입이 아닌 글자는 정규식일 때가 많아, 다시 읽어 우회가 확실할 때만 막는다.
    // shortcut: read와 heredoc으로 넣은 값은 보지 않는다
    else if (word.code && word.template.includes('[') && !word.multi && !word.opaque) {
      const reason = nest({}, () => hookBypass(word.template, memo)).reason
      if (reason && reason !== UNREADABLE) return reason
    }
    for (const text of texts) {
      const nested = text === null ? { opaque: true } : nest({ opaque: true }, () => hookBypass(text, memo))
      if (nested.reason) return nested.reason
      if (nested.opaque) unknown = true
      // 안에서 바꾼 core.hooksPath와 안에서 한 커밋도 바깥과 합쳐 본다
      hooks ||= nested.hooks
      commits ||= nested.commits
    }
    // 확장한 명령 이름(git이 될 수 있다)은 뒤에 commit이 그대로 올 때만 본다
    const git = !word.dynamic && /^(?:=|[\s\S]*\/)?[gG][iI][tT]$/.test(word.text) // 대소문자 무시 파일시스템과 zsh의 =git
    if (!git && !word.dynamic) continue
    let j = i + 1, unknownKey = false
    const keys = []
    // --git-dir="$X"처럼 값만 확장인 긴 옵션은 이름을 알아 건너뛴다
    while (words[j] && (!words[j].dynamic || /^--[^=]+=/.test(words[j].text)) && words[j].text.startsWith('-')) {
      const option = words[j].text, value = words[j + 1]
      if (option.startsWith('--config-env=')) {
        if (words[j].dynamic && !option.slice(13).includes('=')) unknownKey = true
        keys.push(asciiLower(option.slice(13).split('=')[0]))
      }
      else if ((option === '-c' || option === '--config-env') && value) {
        if ((value.dynamic && !value.text.includes('=')) || value.multi) unknownKey = true
        keys.push(asciiLower(value.text.split('=')[0]))
      }
      j += GIT_VALUE.includes(option) ? 2 : 1
    }
    const sub = words[j]
    if (!sub) continue
    if (git && !sub.dynamic && sub.text === 'config' && words.slice(j + 1, words.indexOf(null, j)).some(w => !w.dynamic && /hookspath/i.test(w.text))) hooks = true
    if (git && !sub.dynamic && keys.includes(`alias.${asciiLower(sub.text)}`)) return UNREADABLE
    // 확장이 commit이나 전역 옵션이 될 수 있으면 뒤 단어를 commit 인자로 읽어 본다
    if (git && sub.dynamic && ('commit'.startsWith(sub.text) || sub.text.startsWith('-')) && (sub.multi || commitBypass(words, j + 1))) return UNREADABLE
    if (sub.dynamic || sub.text !== 'commit') continue
    commits = true
    // xargs는 읽은 값을 인자 끝에 붙인다
    if (unknownKey || xargs) return UNREADABLE
    if (keys.includes('core.hookspath')) return HOOKS_PATH
    const reason = commitBypass(words, j + 1)
    if (reason) return git ? reason : UNREADABLE
  }
  result.hooks = hooks
  result.commits = commits
  if (hooks && commits) return HOOKS_PATH
  // 파싱이 멈춘 뒤와 값을 모르는 중첩 명령은 읽지 못했다
  const bare = command.replace(/["'\\]/g, '')
  if (unknown && /git/i.test(bare) && /commit/i.test(bare)) return UNREADABLE
}

// git은 설정 키를 ASCII로만 소문자화한다
const asciiLower = text => text.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32))

// words[i]가 bash -c, eval, alias, source, trap, env -S면 셸이 다시 명령으로 읽을 문자열들을 돌려준다. null은 값을 모르는 문자열이다
function nestedCommands(words, i, name, head) {
  const command = words[i].text
  if (!(head && (['eval', 'alias', 'source', '.', 'trap'].includes(command) || name === 'env')) && !SHELLS.includes(name)) return []
  const rest = words.slice(i + 1, words.indexOf(null, i))
  // 셸이 다시 읽는 글자는 template다. 확장은 원문으로 남아 다시 읽을 때도 확장으로 읽힌다.
  // shortcut: 인자 자리 확장의 값에 ;나 &&가 있으면 셸은 명령으로 다시 읽지만 여기서는 단어 하나로 본다(eval "cargo $c").
  // 모름으로 막으면 실제 명령 1,237개 중 2개가 막혔다. 같은 명령 안 대입까지 따라가게 되면 넓힌다
  const text = word => word.multi || word.opaque ? null : word.template
  const generated = word => word?.dynamic && word.template.startsWith('<(')
  if (command === 'eval') return rest.length ? [rest.some(w => text(w) === null) ? null : rest.map(text).join(' ')] : []
  if (command === 'trap') {
    const k = rest[0]?.text === '--' && !rest[0].dynamic ? 1 : 0
    return rest[k] && !(!rest[k].dynamic && /^-[lp]$/.test(rest[k].text)) ? [text(rest[k])] : []
  }
  // env -S는 문자열을 나눠 실행한다. 셸과 달리 \_를 공백으로 나누니 바꿔서 읽는다. 다른 escape는 플래그를 만들지 못한다.
  // 모르는 옵션은 -S일 수 있어 값을 모른다고 본다
  if (name === 'env') {
    const split = t => t?.replaceAll('\\_', ' ') ?? null
    for (let k = 0; rest[k] && !rest[k].dynamic && rest[k].text.startsWith('-') && rest[k].text !== '--'; k++) {
      const option = rest[k].text
      if (option.startsWith('--')) {
        const long = option.slice(2).split('=')[0], joined = option.includes('=')
        const names = ENV_LONG.filter(n => n.startsWith(long))
        if (!long || names.length === 0) return [null]
        if ('split-string'.startsWith(long)) return [split(joined ? text(rest[k])?.slice(text(rest[k]).indexOf('=') + 1) : rest[k + 1] ? text(rest[k + 1]) : '')]
        if (!joined && names.every(n => ENV_LONG.indexOf(n) < 4)) k++
        continue
      }
      for (let c = 1; c < option.length; c++) {
        if ('i0v'.includes(option[c])) continue
        if (option[c] === 'S') return [split(c + 1 < option.length ? text(rest[k])?.slice(c + 1) : rest[k + 1] ? text(rest[k + 1]) : '')]
        if (!'uCPaLU'.includes(option[c])) return [null]
        if (c === option.length - 1) k++
        break
      }
    }
    return []
  }
  if (command === 'alias') return rest.map(text).filter(t => t === null || t.includes('=')).map(t => t === null ? null : t.slice(t.indexOf('=') + 1))
  const shell = SHELLS.includes(name)
  let k = 0, string = false, stdin = false
  for (; shell && rest[k] && !rest[k].dynamic && /^[-+]/.test(rest[k].text); k++) {
    const option = rest[k].text
    if (option === '--' || option === '-') { k++; break }
    if (option === '--version' || option === '--help') return []
    if (/^(?:[-+][oO]|--rcfile|--init-file|--emulate)$/.test(option)) k++
    else if (!option.startsWith('--')) { string ||= option.includes('c'); stdin ||= option.includes('s') }
  }
  if (string) return rest[k] ? [text(rest[k])] : []
  if (!head) return []
  // 스크립트 파일 대신 stdin이나 <(…)에서 명령을 읽는다. heredoc과 <<<의 글자는 스크립트 파일이 있어도 그 파일이
  // stdin을 읽을 수 있으니 다시 읽고, 파이프로 오는 글자는 모른다. -s가 없을 때 확장한 스크립트 자리는 -c일 수 있으니
  // 다음 단어도 읽는다.
  // shortcut: 스크립트 파일 내용은 보지 않는다
  let first = i
  while (first > 0 && words[first - 1]) first--
  const script = rest[k], texts = generated(script) ? [null] : []
  if (shell && !stdin && script?.dynamic && !generated(script) && rest[k + 1]) texts.push(text(rest[k + 1]))
  if (words[first].stdin) texts.push(...words[first].stdin)
  else if (stdin || !script || (!script.dynamic && ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'].includes(script.text))) texts.push(null)
  return texts
}

// 플래그가 될 수 있는 확장은 값을 몰라 막는다(fail-closed). 못 읽는 메시지와 달리 여기서 넘기면 git commit $(echo -n)
// 한 단어로 이 검사가 무력해지고, 플래그는 언제든 그대로 쓸 수 있다. shortcut: 변수 확장이 공백으로 단어를 더 만들거나
// 비어서 사라지는 경우(M='x -n'; git commit -m $M)는 보지 않는다. 막으면 흔한 git commit -F $W/msg.txt까지 막힌다
// messages에는 메시지 값을 담은 단어(-m x의 x, -mx, --mess=x)를 모은다
function commitBypass(words, j, messages = []) {
  for (let value = false, message = false; words[j]; j++) {
    const { text, dynamic, multi } = words[j]
    if (multi) return UNREADABLE
    if (value) { if (message) messages.push(words[j]); value = false; continue }
    if (!dynamic && (text === '--' || text === '--end-of-options')) return
    if (text.startsWith('--')) {
      const name = text.slice(2)
      message = /^[^=]/.test(name) && 'message'.startsWith(name.split('=')[0])
      if (name.includes('=')) { if (message) messages.push(words[j]); continue }
      if (dynamic ? 'no-verify'.startsWith(name) : NO_VERIFY_LONG.includes(name)) return dynamic ? UNREADABLE : NO_VERIFY
      // 값 옵션은 줄여 써도 다음 단어를 먹는다(--mess). 다른 옵션과도 겹치는 접두사는 git이 거부한다
      value = !dynamic && VALUE_LONG.some(option => option.startsWith(name))
    } else if (text.startsWith('-')) {
      let k = 1
      while (k < text.length && text[k] !== 'n' && !(VALUE_SHORT + OPTIONAL_SHORT).includes(text[k])) k++
      if (text[k] === 'n') return NO_VERIFY
      if (k === text.length && dynamic) return UNREADABLE
      message = text[k] === 'm'
      if (message && k < text.length - 1) messages.push(words[j])
      value = !dynamic && k === text.length - 1 && VALUE_SHORT.includes(text[k])
    } else if (dynamic && !text) return UNREADABLE
  }
}

// bash가 나누는 단어 { text: 첫 확장 앞 글자, dynamic: 확장 포함, quoted, multi: 중괄호 확장, template: 디코드한 글자와
// 확장 원문, opaque: template로 나타낼 수 없음, code: 글자로 들어온 $(나 `, start·end: 원문 위치 }, null은 명령 경계다.
// 명령 치환 안의 명령은 끝에 따로 붙인다(top은 그 앞 개수). failed면 bash가 파싱하지 못할 자리에서 멈췄다.
// piped면 바깥 명령의 출력이 파이프나 리다이렉션으로 다른 곳에 간다
function shellWords(command) {
  const words = [], inner = [], out = { piped: false }
  const failed = scan(command, 0, words, inner, false, false, out) < 0
  return { words: words.concat(null, inner, null), failed, piped: out.piped, top: words.length }
}

// nested면 짝 ')' 다음 위치를, 파싱할 수 없으면 -1을 돌려준다. mode 'body'는 따옴표 없는 heredoc 본문이고,
// ')'와 ']'는 산술식 ((…))과 $[…]의 안이고, '}'는 ${ …; }의 본문으로 명령 자리의 }에서 닫힌다. ((…))가 '))'로 닫히지 않으면 bash처럼 괄호 두 개로 다시 읽도록 -2를 돌려준다.
// out은 바깥 명령을 읽을 때만 받는다
function scan(...args) {
  return nest(-1, () => scanWords(...args))
}

function scanWords(s, i, words, inner, nested, mode, out) {
  // at은 지금 읽는 구문의 시작, fd는 리다이렉션 앞 숫자다
  let word = null, target = null, depth = 0, cases = 0, braces = 0, conds = 0, anyCases = 0, at = i, fd = null
  const heredocs = []
  const piece = () => (word ??= { text: '', dynamic: false, quoted: false, multi: false, template: '', opaque: false, code: false, dollar: false, start: at })
  const literal = text => {
    piece()
    word.template += text
    if (!word.dynamic) word.text += text
    // code: 글자로 들어온 $(나 `가 있다. dollar: 마지막 글자가 $였다
    for (const c of text) { if (c === '`' || (c === '(' && word.dollar)) word.code = true; word.dollar = c === '$' }
  }
  const expansion = () => { piece(); word.dynamic = true }
  const quote = () => { piece(); word.quoted = true }
  // 지금 명령의 첫 단어. heredoc과 <<<의 글자는 그 명령이 stdin으로 읽으니 거기에 단다
  const owner = () => { let k = words.length; while (k > 0 && words[k - 1] !== null) k--; return words[k] }
  const finish = () => {
    // 확장이 든 구분자는 bash가 글자 그대로 비교하지만 여기서는 그 글자를 남기지 않았다
    if (word && target) {
      if (target === '<<' || target === '<<-') heredocs.push([word.dynamic ? null : word.text, target === '<<-', !word.quoted, owner()])
      else if (target === '<<<' && owner()) owner().stdin = [word.multi || word.opaque ? null : word.template]
      // 2>/dev/null과 2>&1 말고 출력을 옮기는 리다이렉션
      else if (out && target.includes('>') && !(fd === '2' && !word.dynamic && (target === '>' ? word.text === '/dev/null' : target === '>&' && word.text === '1'))) out.piped = true
      target = null
    }
    else if (word) {
      // $(…) 안 case의 패턴 ')'는 치환을 닫지 않는다
      if ((words.length === 0 || words.at(-1) === null) && !word.dynamic && !word.quoted) cases += word.text === 'case' ? 1 : word.text === 'esac' ? -1 : 0
      // [[ … ]] 안의 &&·|| 뒤 }는 피연산자다. 자리와 상관없이 세어 ${ …; }를 일찍 닫지 않는다
      // case는 then·!·time 뒤처럼 명령 자리가 아니어도 시작되니 아무 자리의 case를 세고, 명령 자리의 esac에서 뺀다
      if (!word.dynamic && !word.quoted) {
        conds += word.text === '[[' ? 1 : word.text === ']]' && conds > 0 ? -1 : 0
        anyCases += word.text === 'case' ? 1 : word.text === 'esac' && anyCases > 0 && (words.length === 0 || words.at(-1) === null) ? -1 : 0
      }
      word.end = at
      words.push(word)
    }
    word = null
  }
  const substitution = (text, j, isNested, subMode) => {
    const sub = []
    const end = scan(text, j, sub, inner, isNested, subMode)
    inner.push(null, ...sub)
    return end
  }
  const backtick = j => {
    let end = j + 1
    while (end < s.length && s[end] !== '`') end += s[end] === '\\' ? 2 : 1
    if (end >= s.length || substitution(s.slice(j + 1, end), 0, false, false) < 0) return -1
    expansion()
    word.template += s.slice(j, end + 1)
    return end + 1
  }
  const ansiC = j => {
    quote()
    while (j < s.length && s[j] !== "'") {
      if (s[j] !== '\\') { literal(s[j++]); continue }
      const c = s[j + 1] ?? ''
      const number = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(s.slice(j + 1, j + 10))
      if (number) {
        const code = number[4] ? parseInt(number[4], 8) & 0xff : parseInt(number[1] ?? number[2] ?? number[3], 16)
        // NUL 뒤는 셸마다 다르게 잘리니 모르는 것으로 본다. ASCII 밖 글자는 플래그 글자가 아니니 하나로 본다
        if (code === 0) { expansion(); word.opaque = true }
        else literal(String.fromCharCode(code < 0x80 ? code : 0xfffd))
        j += 1 + number[0].length
      } else if (c === 'c') { literal('\ufffd'); j += s[j + 2] === "'" ? 2 : s[j + 2] === '\\' ? 4 : 3 } // \c\'의 '는 문자열을 끝내지 않는다
      else if ('abeEfnrtv'.includes(c) && c) { literal('\ufffd'); j += 2 }
      else { literal(c); j += 2 } // \\ \' \" \?는 그 글자다. 모르는 escape의 \를 bash는 남기고 zsh는 지운다. 지운 쪽만 플래그가 될 수 있다
    }
    return j < s.length ? j + 1 : -1
  }
  // 확장은 값 대신 원문을 template에 남긴다
  const dollar = (j, quoted) => nest(-1, () => {
    const c = s[j + 1] ?? ''
    piece()
    const current = word, mark = word.template.length, end = dollarParse(j, quoted)
    if (end >= 0 && /^[A-Za-z_0-9@*#?$!~=^+(\[{-]$/.test(c)) current.template = current.template.slice(0, mark) + s.slice(j, end)
    return end
  })
  const dollarParse = (j, quoted) => {
    const c = s[j + 1] ?? ''
    if (c === "'" && !quoted) return ansiC(j + 2)
    if (c === '"' && !quoted) { quote(); return dquote(j + 2) }
    if (c === '(' && s[j + 2] === '(') { const end = scan(s, j + 3, [], inner, false, ')'); if (end !== -2) { expansion(); return end } }
    if (c === '(') { const end = substitution(s, j + 2, true, false); expansion(); return end }
    if (c === '[') { const end = scan(s, j + 2, [], inner, false, ']'); expansion(); return end }
    // bash 5.3의 ${ 명령; }과 ${|명령;}은 현재 셸에서 명령을 돌린다. 본문을 $(…)처럼 읽는다
    if (c === '{' && ' \t\n|'.includes(s[j + 2] ?? 'x')) { const end = substitution(s, j + 3, false, '}'); expansion(); return end }
    if (c === '{') {
      // ${…} 안의 명령 치환도 돈다
      expansion()
      let k = j + 2
      while (k >= 0 && k < s.length && s[k] !== '}') {
        const d = s[k]
        if (d === '\\') k += 2
        else if (d === "'" && !quoted) { const end = s.indexOf("'", k + 1); k = end < 0 ? -1 : end + 1 }
        else if (d === '"') k = dquote(k + 1)
        else if (d === '$') k = dollar(k, quoted)
        else if (d === '`') k = backtick(k)
        else k++
      }
      return k >= 0 && k < s.length ? k + 1 : -1
    }
    if (/^[A-Za-z_]$/.test(c)) { let end = j + 2; while (/^\w$/.test(s[end] ?? '')) end++; expansion(); return end }
    if (/^[0-9@*#?$!~=^+-]$/.test(c)) { expansion(); return j + 2 } // ~=^+는 zsh 확장 플래그다($~N)
    literal('$')
    return j + 1
  }
  const dquote = j => {
    while (j < s.length && s[j] !== '"') {
      const c = s[j]
      if (c === '\\' && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1])) { if (s[j + 1] !== '\n') literal(s[j + 1]); j += 2 }
      else if (c === '$') j = dollar(j, true)
      else if (c === '`') j = backtick(j)
      else { literal(c); j++ }
      if (j < 0) return -1
    }
    return j < s.length ? j + 1 : -1
  }
  // 끝나지 않은 heredoc은 파싱 실패로 본다. 따옴표 없는 구분자의 본문에서는 명령 치환이 돈다
  // 따옴표 없는 구분자의 본문에서는 줄 끝 \가 다음 줄을 잇는다. <<-에서 bash는 이은 줄의 앞 탭을, zsh는 첫 줄의 앞 탭만
  // 지우므로 두 셸이 다르게 끝내는 줄은 읽지 못한 것으로 본다
  const skipHeredocs = j => {
    for (const [delimiter, stripTabs, expands, command] of heredocs.splice(0)) {
      if (delimiter === null) return -1
      const strip = text => stripTabs ? text.replace(/^\t+/, '') : text
      for (const start = j; ; ) {
        if (j >= s.length) return -1
        const bodyEnd = j, parts = []
        for (let more = true; more; ) {
          const end = s.indexOf('\n', j), part = s.slice(j, end < 0 ? s.length : end)
          j = end < 0 ? s.length : end + 1
          more = expands && end >= 0 && /\\*$/.exec(part)[0].length % 2 === 1
          parts.push(more ? part.slice(0, -1) : part)
        }
        const bash = strip(parts.join('')) === delimiter, zsh = strip(parts[0]) + parts.slice(1).join('') === delimiter
        if (bash !== zsh) return -1
        if (!bash) continue
        if (expands && substitution(s.slice(start, bodyEnd), 0, false, 'body') < 0) return -1
        if (command) command.stdin = [s.slice(start, bodyEnd)]
        break
      }
    }
    return j
  }
  if (mode === 'body') {
    while (i >= 0 && i < s.length) i = s[i] === '\\' ? i + 2 : s[i] === '$' ? dollar(i, true) : s[i] === '`' ? backtick(i) : i + 1
    return i
  }
  if (mode === ')' || mode === ']') {
    for (let depth = 0; i >= 0 && i < s.length; ) {
      const c = s[i]
      if (c === '\\') i += 2
      else if (c === '$') i = dollar(i, true)
      else if (c === '`') i = backtick(i)
      else if (c === '"') i = dquote(i + 1)
      else if (c === "'") {
        // 산술식 안 작은따옴표는 따옴표가 아니어서 bash는 그 안의 $(…)도 실행한다. 끝은 따옴표 짝으로 찾는다
        const end = s.indexOf("'", i + 1)
        let j = i + 1
        while (end >= 0 && j >= 0 && j < end) j = s[j] === '\\' ? j + 2 : s[j] === '$' ? dollar(j, true) : s[j] === '`' ? backtick(j) : j + 1
        i = end < 0 || j < 0 ? -1 : Math.max(j, end + 1)
      } else if (c === (mode === ')' ? '(' : '[')) { depth++; i++ }
      else if (c !== mode) i++
      else if (depth > 0) { depth--; i++ }
      else return mode === ']' ? i + 1 : s[i + 1] === ')' ? i + 2 : -2
    }
    return -1
  }
  while (i < s.length) {
    at = i
    const c = s[i]
    let operator, arithmetic
    if (c === ' ' || c === '\t') { finish(); i++ }
    else if (c === '\n') { finish(); words.push(null); i = skipHeredocs(i + 1) }
    else if (c === '#' && !word) { const end = s.indexOf('\n', i); i = end < 0 ? s.length : end }
    else if (c === '\\') { if (s[i + 1] !== '\n') { quote(); literal(s[i + 1] ?? '\\') } i += 2 }
    else if (c === "'") { const end = s.indexOf("'", i + 1); quote(); if (end >= 0) literal(s.slice(i + 1, end)); i = end < 0 ? -1 : end + 1 }
    else if (c === '"') { quote(); i = dquote(i + 1) }
    else if (c === '$') i = dollar(i, false)
    else if (c === '`') i = backtick(i)
    else if ((c === '<' || c === '>') && s[i + 1] === '(') { const start = i; i = substitution(s, i + 2, true, false); expansion(); if (i >= 0) word.template += s.slice(start, i) }
    else if (c === '(' && !word && s[i + 1] === '(' && (arithmetic = scan(s, i + 2, [], inner, false, ')')) !== -2) i = arithmetic
    // zsh 글롭 한정자 f(N), 배열 a=(…). 괄호 안 단어는 명령이 아니니 그 안의 명령 치환만 남긴다
    else if (c === '(' && word && s[i + 1] === ')') { literal('()'); i += 2 } // name()은 함수 정의다
    else if (c === '(' && word) { const start = i; i = scan(s, i + 1, [], inner, true, false); expansion(); if (i >= 0) word.template += s.slice(start, i) }
    // ${ …; } 본문은 명령 자리의 }에서 닫힌다. 리다이렉션 대상, 괄호·[[ ]]·case 안의 }는 닫지 않는다. 안쪽 그룹을 닫는 }는 건너뛰고, 그 뒤도 명령 자리다
    // 일찍 닫으면 뒤의 명령을 놓치니, 공백이나 메타문자 앞의 단독 {는 자리와 상관없이({(, f() {, then {) 모두 센다. 많이 세면 끝을 못 찾아 읽지 못한 것이 된다
    else if (mode === '}' && c === '}' && !word && !target && (words.length === 0 || words.at(-1) === null) && anyCases === 0 && depth === 0 && conds === 0) {
      if (braces === 0) return i + 1
      braces--; literal(c); i++; finish(); words.push(null)
    } else if (mode === '}' && c === '{' && (!word || word.template.endsWith('()')) && ' \t\n()<>;&|'.includes(s[i + 1] ?? 'x')) { braces++; literal(c); i++ }
    else if (c === '{') {
      // 쉼표나 ..이 든 중괄호는 bash가 펼쳐 단어를 여러 개 만들고, 없으면 글자 그대로다(HEAD@{1})
      const end = s.indexOf('}', i)
      if (end > 0 && /,|\.\./.test(s.slice(i + 1, end))) { expansion(); word.multi = true }
      literal(c)
      i++
    } else if ((operator = OPERATORS.find(op => s.startsWith(op, i)))) {
      // bash에는 !로 끝나는 리다이렉션이 없어 !부터 파일 이름이다. >>&!는 bash에서 문법 오류라 zsh로만 읽는다
      if (bashReading && operator.endsWith('!') && operator !== '>>&!') operator = operator.slice(0, -1)
      // 2>, 0<<<처럼 리다이렉션에 붙은 숫자는 fd 번호이지 단어가 아니다
      const number = word && /[<>]/.test(operator) && /^\d+$/.test(word.text) && !word.dynamic && !word.quoted ? word.text : null
      if (number !== null) word = null
      finish()
      i += operator.length
      if (operator.includes('<') || operator.includes('>')) { target = operator; fd = number }
      else if (nested && operator === ')' && depth === 0 && cases === 0) return i
      else {
        if (out && (operator === '|' || operator === '|&')) out.piped = true
        depth += operator === '(' ? 1 : operator === ')' && depth > 0 ? -1 : 0
        words.push(null)
      }
    } else { literal(c); i++ }
    if (i < 0) return -1
  }
  at = s.length
  finish()
  return nested || mode === '}' ? -1 : i
}
