const TYPES = /^(feat|fix|refactor|docs|test|chore|perf|ci|style|build)(\(.+\))?: .+/
export const REQ_LINE = /^REQ: ([a-z0-9][a-z0-9-]*|none \(.+\))$/m
const SUBJECT_MAX = 70
const NO_VERIFY = '--no-verify 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라'
const UNREADABLE = '셸 확장이나 읽지 못한 구문 때문에 git commit 인자가 --no-verify인지 확인할 수 없다 — 플래그는 그대로 쓰고, 경로 확장은 -- 뒤에, 값 확장은 따옴표 안에 넘겨라'
// git 2.56 commit 옵션표에서 뽑았다. --no-ver까지는 --no-verbose와 겹쳐 git이 모호하다며 거부한다
const NO_VERIFY_LONG = ['no-veri', 'no-verif', 'no-verify']
const VALUE_LONG = ['author', 'cleanup', 'date', 'file', 'fixup', 'inter-hunk-context', 'message', 'pathspec-from-file', 'reedit-message', 'reuse-message', 'squash', 'template', 'trailer', 'unified']
const VALUE_SHORT = 'mFcCtU', OPTIONAL_SHORT = 'Su'
const GIT_VALUE = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--shallow-file', '--attr-source']
const OPERATORS = [';;&', '&>>', '<<<', '<<-', '>&|', '>&!', '&>|', '&>!', '>>|', '>>!', '&&', '||', ';;', ';&', '|&', '&>', '<<', '<>', '<&', '>>', '>&', '>|', '>!', '&', '|', ';', '(', ')', '<', '>']
// heredoc 인자를 먼저 시도한다 — 본문의 따옴표가 바깥 문자열을 끝내지 않는다
const MESSAGE_ARG = /-m\s+(?:"\$\(cat\s+<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2\n([\s\S]*?)\n[ \t]*\3[ \t]*\n\s*\)"|("(?:[^"\\]|\\.)*"|'[^']*'))/g

export function checkCommitCommand(command) {
  const bypass = hookBypass(command)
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
  // 셸 단어로 못 읽은 곳(bash -c '…')의 --no-verify 글자도 막는다. 메시지 인자 안의 글자는 플래그가 아니지만, 인자 전체가 --no-verify면 셸이 플래그로 넘겼을 수 있다
  if (/--no-verify\b/.test(command.replace(MESSAGE_ARG, ' ')) || paragraphs.includes('--no-verify')) return { ok: false, reason: NO_VERIFY }
  if (paragraphs.length === 0 || unreadable) return { ok: true, skip: true } // -F/에디터/명령 치환 커밋은 verify가 검사
  const msg = paragraphs.join('\n\n')
  const subject = msg.split('\n')[0]
  if (!TYPES.test(subject)) return { ok: false, reason: `제목이 conventional 형식이 아님: "${subject}"` }
  if (subject.length > SUBJECT_MAX) return { ok: false, reason: `제목 ${subject.length}자 — ${SUBJECT_MAX}자 초과` }
  if (!REQ_LINE.test(msg)) return { ok: false, reason: '커밋 불변식: "REQ: <slug>" 또는 "REQ: none (<사유>)" 줄이 필요' }
  return { ok: true }
}

// git 명령마다 commit 인자를 git의 옵션 파서처럼 읽는다
function hookBypass(command) {
  const { words, failed } = shellWords(command)
  for (let i = 0; i < words.length; i++) {
    const git = words[i]
    if (!git || git.dynamic || !/^(?:=|[\s\S]*\/)?[gG][iI][tT]$/.test(git.text)) continue // 대소문자 무시 파일시스템과 zsh의 =git
    let j = i + 1
    while (words[j] && !words[j].dynamic && words[j].text.startsWith('-')) j += GIT_VALUE.includes(words[j].text) ? 2 : 1
    const sub = words[j]
    if (!sub) continue
    // 확장이 commit이나 전역 옵션이 될 수 있으면 뒤 단어를 commit 인자로 읽어 본다
    if (sub.dynamic && ('commit'.startsWith(sub.text) || sub.text.startsWith('-')) && (sub.multi || commitBypass(words, j + 1))) return UNREADABLE
    const reason = !sub.dynamic && sub.text === 'commit' && commitBypass(words, j + 1)
    if (reason) return reason
  }
  // 파싱이 멈춘 뒤는 읽지 못했다
  const bare = command.replace(/["'\\]/g, '')
  if (failed && /git/i.test(bare) && /commit/i.test(bare)) return UNREADABLE
}

// 플래그가 될 수 있는 확장은 값을 몰라 막는다(fail-closed). 못 읽는 메시지와 달리 여기서 넘기면 git commit $(echo -n)
// 한 단어로 이 검사가 무력해지고, 플래그는 언제든 그대로 쓸 수 있다. shortcut: 변수 확장이 공백으로 단어를 더 만들거나
// 비어서 사라지는 경우(M='x -n'; git commit -m $M)는 보지 않는다. 막으면 흔한 git commit -F $W/msg.txt까지 막힌다
function commitBypass(words, j) {
  for (let value = false; words[j]; j++) {
    const { text, dynamic, multi } = words[j]
    if (multi) return UNREADABLE
    if (value) { value = false; continue }
    if (!dynamic && (text === '--' || text === '--end-of-options')) return
    if (text.startsWith('--')) {
      const name = text.slice(2)
      if (name.includes('=')) continue
      if (dynamic ? 'no-verify'.startsWith(name) : NO_VERIFY_LONG.includes(name)) return dynamic ? UNREADABLE : NO_VERIFY
      // 값 옵션은 줄여 써도 다음 단어를 먹는다(--mess). 다른 옵션과도 겹치는 접두사는 git이 거부한다
      value = !dynamic && VALUE_LONG.some(option => option.startsWith(name))
    } else if (text.startsWith('-')) {
      let k = 1
      while (k < text.length && text[k] !== 'n' && !(VALUE_SHORT + OPTIONAL_SHORT).includes(text[k])) k++
      if (text[k] === 'n') return NO_VERIFY
      if (k === text.length && dynamic) return UNREADABLE
      value = !dynamic && k === text.length - 1 && VALUE_SHORT.includes(text[k])
    } else if (dynamic && !text) return UNREADABLE
  }
}

// bash가 나누는 단어 { text: 첫 확장 앞 글자, dynamic: 확장 포함, quoted, multi: 중괄호 확장 }, null은 명령 경계다.
// 명령 치환 안의 명령은 끝에 따로 붙인다. failed면 bash가 파싱하지 못할 자리에서 멈췄다
function shellWords(command) {
  const words = [], inner = []
  const failed = scan(command, 0, words, inner, false, false) < 0
  return { words: words.concat(null, inner), failed }
}

// nested면 짝 ')' 다음 위치를, 파싱할 수 없으면 -1을 돌려준다. body는 따옴표 없는 heredoc 본문이다
function scan(s, i, words, inner, nested, body) {
  let word = null, target = null, depth = 0, cases = 0
  const heredocs = []
  const piece = () => (word ??= { text: '', dynamic: false, quoted: false, multi: false })
  const literal = text => { piece(); if (!word.dynamic) word.text += text }
  const expansion = () => { piece(); word.dynamic = true }
  const quote = () => { piece(); word.quoted = true }
  const finish = () => {
    if (word && target) { if (target === '<<' || target === '<<-') heredocs.push([word.text, target === '<<-', !word.quoted]); target = null }
    else if (word) {
      // $(…) 안 case의 패턴 ')'는 치환을 닫지 않는다
      if ((words.length === 0 || words.at(-1) === null) && !word.dynamic && !word.quoted) cases += word.text === 'case' ? 1 : word.text === 'esac' ? -1 : 0
      words.push(word)
    }
    word = null
  }
  const substitution = (text, j, isNested, isBody) => {
    const sub = []
    const end = scan(text, j, sub, inner, isNested, isBody)
    inner.push(null, ...sub)
    return end
  }
  const backtick = j => {
    let end = j + 1
    while (end < s.length && s[end] !== '`') end += s[end] === '\\' ? 2 : 1
    if (end >= s.length || substitution(s.slice(j + 1, end), 0, false, false) < 0) return -1
    expansion()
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
        if (code === 0) expansion()
        else literal(String.fromCharCode(code < 0x80 ? code : 0xfffd))
        j += 1 + number[0].length
      } else if (c === 'c') { literal('\ufffd'); j += s[j + 2] === "'" ? 2 : 3 }
      else if ('abeEfnrtv'.includes(c) && c) { literal('\ufffd'); j += 2 }
      else { literal(c); j += 2 } // \\ \' \" \?는 그 글자다. 모르는 escape의 \를 bash는 남기고 zsh는 지운다. 지운 쪽만 플래그가 될 수 있다
    }
    return j < s.length ? j + 1 : -1
  }
  const dollar = (j, quoted) => {
    const c = s[j + 1] ?? ''
    if (c === "'" && !quoted) return ansiC(j + 2)
    if (c === '"' && !quoted) { quote(); return dquote(j + 2) }
    if (c === '(') { const end = substitution(s, j + 2, true, false); expansion(); return end }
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
  const skipHeredocs = j => {
    for (const [delimiter, stripTabs, expands] of heredocs.splice(0)) {
      for (const start = j; ; ) {
        if (j >= s.length) return -1
        const end = s.indexOf('\n', j), line = s.slice(j, end < 0 ? s.length : end)
        const bodyEnd = j
        j = end < 0 ? s.length : end + 1
        if ((stripTabs ? line.replace(/^\t+/, '') : line) !== delimiter) continue
        if (expands && substitution(s.slice(start, bodyEnd), 0, false, true) < 0) return -1
        break
      }
    }
    return j
  }
  if (body) {
    while (i >= 0 && i < s.length) i = s[i] === '\\' ? i + 2 : s[i] === '$' ? dollar(i, true) : s[i] === '`' ? backtick(i) : i + 1
    return i
  }
  while (i < s.length) {
    const c = s[i]
    let operator
    if (c === ' ' || c === '\t') { finish(); i++ }
    else if (c === '\n') { finish(); words.push(null); i = skipHeredocs(i + 1) }
    else if (c === '#' && !word) { const end = s.indexOf('\n', i); i = end < 0 ? s.length : end }
    else if (c === '\\') { if (s[i + 1] !== '\n') { quote(); literal(s[i + 1] ?? '\\') } i += 2 }
    else if (c === "'") { const end = s.indexOf("'", i + 1); quote(); if (end >= 0) literal(s.slice(i + 1, end)); i = end < 0 ? -1 : end + 1 }
    else if (c === '"') { quote(); i = dquote(i + 1) }
    else if (c === '$') i = dollar(i, false)
    else if (c === '`') i = backtick(i)
    else if ((c === '<' || c === '>') && s[i + 1] === '(') { i = substitution(s, i + 2, true, false); expansion() }
    else if (c === '(' && word) { i = substitution(s, i + 1, true, false); expansion() } // zsh 글롭 한정자 f(N), 배열 a=(…)
    else if (c === '{') {
      // 쉼표나 ..이 든 중괄호는 bash가 펼쳐 단어를 여러 개 만들고, 없으면 글자 그대로다(HEAD@{1})
      const end = s.indexOf('}', i)
      if (end > 0 && /,|\.\./.test(s.slice(i + 1, end))) { expansion(); word.multi = true }
      literal(c)
      i++
    } else if ((operator = OPERATORS.find(op => s.startsWith(op, i)))) {
      finish()
      i += operator.length
      if (operator.includes('<') || operator.includes('>')) target = operator
      else if (nested && operator === ')' && depth === 0 && cases === 0) return i
      else { depth += operator === '(' ? 1 : operator === ')' && depth > 0 ? -1 : 0; words.push(null) }
    } else { literal(c); i++ }
    if (i < 0) return -1
  }
  finish()
  return nested ? -1 : i
}
