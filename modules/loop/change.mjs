import { attempts } from './report.mjs'

export const SRT_VERSION = '0.0.84'

// macOS opens PACKAGE.JSON and package.j\u017Fon as package.json, so names are folded first.
const files = (patterns) => new RegExp(`(^|/)(${patterns.join('|')})$`, 's')
// Files that decide what the check runs.
const PROTECTED = files([
  'package\\.json', 'package-lock\\.json', 'npm-shrinkwrap\\.json', 'yarn\\.lock', 'pnpm-lock\\.yaml', 'pnpm-workspace\\.yaml', 'bun\\.lockb?', 'bunfig\\.toml', '\\.npmrc', '\\.yarnrc(\\.yml)?', '\\.pnpmfile\\.c?js',
  '(jest|vitest|vite|eslint|playwright|ava|babel|karma|cypress)\\.(config|workspace|conf)\\.\\w+', '\\.mocharc\\.\\w+', '\\.babelrc(\\.\\w+)?', '[jt]sconfig[^/]*\\.json', '\\.eslintrc(\\.\\w+)?', 'biome\\.jsonc?', '(poetry|uv)\\.lock', 'gemfile(\\.lock)?', '(gnu)?makefile', '\\.?justfile', 'deno\\.(jsonc?|lock)', '\\.swcrc', '\\.rspec', 'rakefile',
  '\\.?pytest\\.(ini|toml)', 'noxfile\\.py', 'conftest\\.py', 'setup\\.(cfg|py)', 'tox\\.ini', 'pyproject\\.toml', 'go\\.(mod|sum|work|work\\.sum)', 'cargo\\.(toml|lock)', '\\.cargo/config(\\.toml)?', 'build\\.rs', 'rust-toolchain(\\.toml)?',
  'pom\\.xml', '(build|settings)\\.gradle(\\.kts)?', 'gradle\\.properties', 'gradlew(\\.bat)?', 'mvnw(\\.cmd)?', '(gradle|\\.mvn)/.*', '\\.env[^/]*', 'node_modules/.*',
])
// Files that CI, Git hooks, editors or agents follow once the patch is applied or pushed. The check does not run them, so it says nothing about them.
const OUTSIDE = files([
  '\\.git(hub|lab)/.*', '\\.gitlab-ci\\.yml', '\\.circleci/.*', '\\.buildkite/.*', 'jenkinsfile', 'azure-pipelines[^/]*\\.ya?ml', '\\.travis\\.yml', 'bitbucket-pipelines\\.yml',
  '\\.(husky|githooks|lefthook(-local)?)/.*', '\\.?lefthook(-local)?\\.(ya?ml|toml|jsonc?)', '\\.pre-commit-config\\.yaml', '\\.(vscode|idea|devcontainer)/.*', '\\.devcontainer\\.json', '[^/]*\\.code-workspace',
  '(claude(\\.local)?|agents(\\.override)?|gemini)\\.md', '\\.(claude|codex|cursor|gemini|agents)/.*', '\\.cursorrules', '\\.mcp\\.json',
])
export const fold = (path) => path.normalize('NFKC').toLowerCase()
const TEST = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]*$/i
const REGULAR = ['000000', '100644', '100755']
const plain = (path) => path.split('/').reduce((parts, part) => part === '..' ? parts.slice(0, -1) : ['', '.'].includes(part) ? parts : [...parts, part], []).join('/')
export const under = (path, entries) => entries.some((entry) => fold(`${path}/`).startsWith(fold(`${entry}/`)))

const LINK = 'a link or a nested repository'
/** What a patch must not hold: links and nested repositories always, files behind the check, or named in it, and files that act outside the sandbox, unless the user allowed them. */
export const refusals = (changes, { check, protect, allow }) => changes.flatMap(({ path, mode, old }) => {
  const words = check.split(/[\s'"=;&|()<>]+/), folders = ['.']
  for (const [index, word] of words.entries()) if (word === 'cd') folders.push(...folders.map((folder) => `${folder}/${words.slice(index + 1).find((next) => !next.startsWith('-'))}`))
  const named = words.flatMap((word) => folders.map((folder) => fold(plain(`${folder}/${word}`))))
  if (!REGULAR.includes(mode) || !REGULAR.includes(old)) return { path, why: LINK }
  if (under(path, allow)) return []
  if (OUTSIDE.test(fold(path))) return { path, why: 'takes effect outside the sandbox' }
  return PROTECTED.test(fold(path)) || under(path, protect) || named.includes(fold(path)) ? { path, why: 'protected' } : []
})

const ending = ({ end }) => end?.outcome === 'failed' ? `its last call failed: ${end.reason}` : end?.outcome === 'stopped' ? 'its last call was stopped' : 'its last call ended without a result'

/** The only place that decides what follows, read from the records alone, so a run that died anywhere goes on by the same rule. */
export function nextAction(events) {
  const all = attempts(events), attempt = all.at(-1)
  const call = (reason) => ({ do: 'call', reason })
  if (!events.some((event) => event.type === 'checked' && event.attempt === 0)) return { do: 'check', attempt: 0 }
  if (!attempt) return call('not run yet')
  const saved = events.findLast((event) => event.type === 'saved' && event.attempt === attempt.seq)
  if (!saved) return { do: 'save', attempt: attempt.seq }
  if (attempt.end.outcome !== 'answered') return call(ending(attempt))
  if (saved.failed) return call(`its files could not be saved: ${saved.failed}`)
  if (saved.refused.length) return call(`it changed files that a patch must not change: ${saved.refused.map(({ path, why }) => `${path} (${why})`).join(', ')}${saved.refused.some(({ why }) => why !== LINK) ? '. If the work needs one, allow its path with resume --allow-change' : ''}`)
  if (!saved.files.length) return call('it changed nothing')
  const check = events.findLast((event) => event.type === 'checked' && event.attempt === attempt.seq)
  if (!check) return { do: 'check', attempt: attempt.seq, saved }
  return check.passed ? { do: 'publish', saved } : call(`the check failed on its change${check.problem ? `: ${check.problem}` : ''}`)
}

/** The paid call that the next run can make. One run makes at most one. */
export function nextChangeCalls(events) {
  const next = nextAction(events), all = attempts(events), last = all.at(-1)
  if (next.do === 'publish') return []
  const reason = next.do === 'call' ? next.reason : !last ? 'not run yet' : next.do === 'save' && last.end?.outcome !== 'answered' ? ending(last) : 'only if its saved change is refused or fails the check'
  return [{ step: `attempt ${all.length + 1}`, reason }]
}

export function changeResult(events) {
  const find = (type, test = () => true) => events.findLast((event) => event.type === type && test(event))
  const saved = find('saved'), before = find('checked', (event) => event.attempt === 0)
  return {
    base: find('configured')?.base, check_before: before && (before.passed ? 'passed' : 'failed'),
    files: saved?.files, tests_changed: saved?.files.filter((path) => TEST.test(path)), model_said: find('finished')?.result,
  }
}

/** Tool calls without a result in the CLI's event log. The log itself can miss its last lines. */
export function openCommands(log) {
  const open = new Map()
  for (const line of log.split('\n')) {
    let content
    try { content = JSON.parse(line).message?.content } catch { continue }
    if (Array.isArray(content)) for (const block of content) {
      if (block.type === 'tool_use') open.set(block.id, `${block.name}: ${String(block.input?.command ?? block.input?.file_path ?? '').slice(0, 500)}`)
      if (block.type === 'tool_result') open.delete(block.tool_use_id)
    }
  }
  return [...open.values()]
}

const MAX_TEXT = 40_000
const cut = (text) => text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(뒤는 줄였습니다)` : text

export const changePrompt = ({ goal, check, include, allow, instructions, before, previous }) => `지금 폴더에 있는 코드를 고쳐 목표를 이루세요.

목표: ${goal}

- 이 폴더는 저장소의 사본입니다. 폴더 밖은 읽거나 쓸 수 없고 외부 네트워크는 막혀 있습니다. Git 저장소가 아니므로 git 명령은 쓰지 마세요.
- 끝나면 프로그램이 바뀐 파일만 새 사본으로 옮겨 다음 검사를 실행합니다. 스스로 먼저 실행해 보세요: ${check}
- 다음을 바꾸면 완료되지 않습니다. 꼭 바꿔야 한다면 바꾸지 말고 답변에 이유를 적으세요.
  - 검사 방법을 정하는 파일(package.json, lockfile, 시험 설정 등)
  - 샌드박스 밖에서 쓰이는 파일(.github 같은 CI 설정, Git hook, 편집기 설정, AGENTS.md·CLAUDE.md 같은 에이전트 지침과 설정)
  - 링크${allow.length ? `
- 단, 사용자가 다음 경로는 바꿔도 된다고 허락했습니다: ${allow.join(', ')}` : ''}
- .gitignore가 무시하는 파일${include.length ? `과 ${include.join(', ')}` : ''}의 변경은 옮겨지지 않습니다.
- 목표를 다 이루지 못했으면 무엇이 남았는지 답변에 분명히 적으세요.

고치기 전 검사 결과: ${before.passed ? '통과' : `실패\n<output>\n${before.output}\n</output>`}
${instructions.map(({ name, text }) => `\n<${name}>\n${cut(text)}\n</${name}>\n`).join('')}${previous ? `
이전 시도가 완료되지 않았습니다: ${previous.reason}
이전 시도가 바꾼 내용 중 옮길 수 있는 것은 이 폴더에 이미 들어 있습니다. 어디까지 되었는지 파일을 보고 판단해 이어서 하세요.
${previous.open.length ? `\n시작했지만 결과를 모르는 작업입니다. 끝났을 수도, 중간에 멈췄을 수도 있습니다. 다시 할지는 파일을 확인하고 정하세요.\n${previous.open.map((command) => `- ${command}`).join('\n')}\n` : ''}${previous.reason.includes('without a result') ? '이 목록에 없는 명령이 더 있을 수 있습니다.\n' : ''}${previous.output ? `\n<check-output>\n${previous.output}\n</check-output>\n` : ''}${previous.diff ? `\n<diff>\n${cut(previous.diff)}\n</diff>\n` : ''}` : ''}`
