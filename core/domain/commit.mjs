const TYPES = /^(feat|fix|refactor|docs|test|chore|perf|ci|style|build)(\(.+\))?: .+/
export const REQ_LINE = /^REQ: ([a-z0-9][a-z0-9-]*|none \(.+\))$/m
const SUBJECT_MAX = 70
// heredoc 인자를 먼저 시도한다 — 본문의 따옴표가 바깥 문자열을 끝내지 않는다
const MESSAGE_ARG = /-m\s+(?:"\$\(cat\s+<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2\n([\s\S]*?)\n[ \t]*\3[ \t]*\n\s*\)"|("(?:[^"\\]|\\.)*"|'[^']*'))/g

export function checkCommitCommand(command) {
  if (!/\bgit\b[\s\S]*\bcommit\b/.test(command)) return { ok: true, skip: true }
  const paragraphs = []
  let unreadable = false
  for (const match of command.matchAll(MESSAGE_ARG)) {
    // <<- 는 bash처럼 각 줄 앞의 탭을 지운다
    if (match[4] !== undefined) { paragraphs.push(match[1] ? match[4].replace(/^\t+/gm, '') : match[4]); continue }
    if (match[5].startsWith('"$(')) unreadable = true
    paragraphs.push(match[5].slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"'))
  }
  // 메시지 인자 안의 글자는 플래그가 아니다. 인자 전체가 플래그면 셸이 플래그로 넘겼을 수 있다(x-m "--no-verify", -m -m "--no-verify")
  if (/--no-verify\b/.test(command.replace(MESSAGE_ARG, ' ')) || paragraphs.includes('--no-verify')) return { ok: false, reason: '--no-verify 금지 — 우회는 CI에서 잡힌다. 훅/검사를 고치든가 사유를 REQ에 남겨라' }
  if (paragraphs.length === 0 || unreadable) return { ok: true, skip: true } // -F/에디터/명령 치환 커밋은 verify가 검사
  const msg = paragraphs.join('\n\n')
  const subject = msg.split('\n')[0]
  if (!TYPES.test(subject)) return { ok: false, reason: `제목이 conventional 형식이 아님: "${subject}"` }
  if (subject.length > SUBJECT_MAX) return { ok: false, reason: `제목 ${subject.length}자 — ${SUBJECT_MAX}자 초과` }
  if (!REQ_LINE.test(msg)) return { ok: false, reason: '커밋 불변식: "REQ: <slug>" 또는 "REQ: none (<사유>)" 줄이 필요' }
  return { ok: true }
}
