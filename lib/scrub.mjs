// 시크릿 방어 — Parallax 13 + akasha 12 패턴 합집합
// 원칙: 매칭 값은 절대 반환하지 않는다 — 카테고리만. 거부가 아니라 치환+advisory.
// 순서 중요: anthropic → openai (프리픽스 포함관계), jwt → bearer (헤더 없는 JWT), db-url → url-credentials
// 잡아야 할 모양과 느려지면 안 되는 입력은 contracts/core/secret-shapes-v1/cases.json이 정한다. 다른 구현 네 곳도 같은 파일로 검사한다.

const token = (category) => `[REDACTED_${category.toUpperCase().replaceAll('-', '_')}]`

// `task-queue`의 `sk-`는 키가 아니고, 이스케이프(`\n`, `\u003d`, `%3D`, `=3D`)나 터미널 색상 코드 바로 뒤의 `sk-`는 키다.
// 다른 키는 값 모양만으로 구분되므로 어디에 붙어 있어도 잡는다.
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\(?:[nrt]|x[\dA-Fa-f]{2}|u[\dA-Fa-f]{4})|%(?:25){0,2}[0-7][\dA-Fa-f]|=[2-7][\dA-F]|\[\d[\d;]*m|(?:\x1b|\\u001b)\[[mK]))`

// 자격증명에만 쓰는 고정 프리픽스
const PROVIDER_TOKENS = [
  String.raw`gl(?:pat|rt|dt|ptt|ft|ffct|cbt|imt|oas|soat)-[\w.-]{20,}`, // GitLab
  String.raw`glagent-[\w-]{50,}`,
  String.raw`pypi-AgE[\w-]{50,}`,
  String.raw`hf_[A-Za-z0-9]{34}`, // Hugging Face
  String.raw`hv[sbr]\.[\w-]{24,}`, // Vault
  String.raw`dapi[a-f0-9]{32}`, // Databricks
  String.raw`do[opr]_v1_[a-f0-9]{64}`, // DigitalOcean
  String.raw`SG\.[\w-]{22}\.[\w-]{43}`, // SendGrid
  String.raw`ATATT3[\w=-]{60,}`, // Atlassian
  String.raw`GOCSPX-[\w-]{20,}`, // Google OAuth
  String.raw`xapp-\d-[\w-]{20,}`, // Slack app
  String.raw`hooks\.slack\.com\\?/(?:services|workflows|triggers)\\?/(?:[\w+/]|\\/){40,1000}`,
  String.raw`[\w~.]{3}\dQ~[\w~.-]{31,34}`, // Azure client secret
  String.raw`(?:Account|SharedAccess)Key=(?:[A-Za-z0-9+/]|\\[/u]){43,200}={1,2}`, // Azure Storage, Service Bus
  String.raw`glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}`, // Grafana
  String.raw`lin_api_[A-Za-z0-9]{40}`, // Linear
  String.raw`ntn_\d{11}[A-Za-z0-9]{35}`, // Notion
  String.raw`pplx-[A-Za-z0-9]{48}`, // Perplexity
  String.raw`shp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}`, // Shopify
  String.raw`[A-Za-z0-9]{14}\.atlasv1\.[\w=-]{60,}`, // Terraform Cloud
  String.raw`ya29\.[\w.-]{20,}`, // Google OAuth access token
  String.raw`gsk_[A-Za-z0-9]{52}`, // Groq
  String.raw`xai-\w{80}`,
  String.raw`dckr_[po]at_[\w-]{27,}`, // Docker Hub
  String.raw`whsec_[A-Za-z0-9+/]{24,}={0,2}`, // Webhook signing
  String.raw`tskey-[a-z]+-\w+-\w{16,}`, // Tailscale
  String.raw`AGE-SECRET-KEY-1[A-Z0-9]{58}`,
]

// 고정 프리픽스 뒤가 단어뿐이면 이름이나 문서의 자리표시자다: hvs.getConfiguration, xoxb-your-bot-token. 숫자가 없는 진짜 토큰도 있어서 숫자만으로는 가르지 않는다.
const isWords = (found) => found.length <= 100 && /^(?:gl[a-z]+-|hv[sbr]\.|whsec_|xox[a-z]-)[A-Z]?[a-z]{2,}(?:(?:[_.-][A-Z]?|[A-Z])[a-z]{2,})*[_.-]*$/.test(found)
const findToken = ({ 0: found, index }) => isWords(found) ? undefined : [index, index + found.length]

// 이름 뒤의 비밀키. 이름에 바로 대입한 값은 24자부터 보고, `os.environ["..."] = "..."`처럼 떨어져 있으면 AWS가 쓰는 40자만 본다.
const AWS_SECRET_NAME = /secret[\s_-]?access[\s_-]?key/gi
// JSON 이스케이프한 `/`, `+`, `=`는 값의 한 글자고, `\\n` 같은 다른 이스케이프는 값을 끊는다.
const AWS_VALUE = String.raw`(?:[A-Za-z0-9/+]|\\/|\\u00(?:2[BbFf]|3[Dd]))`
const AWS_ASSIGNED = new RegExp(String.raw`^([\\"'*\x60]*(?:\s*\[[^\]\s]{0,24}\])?(?:[\\"',\s]{0,60}(?:value|Value|VALUE)[\\"']*)?(?:\s*(?::=|=>|[=:|])|>)[\\"'*\x60\s]*)(${AWS_VALUE}+={0,2})`)
const AWS_RUN = new RegExp(String.raw`(${AWS_VALUE}+)|\\(?:u[\dA-Fa-f]{4}|.)`, 'g')
// 짧은 값이나 단어로 된 값 뒤에 `(`나 `.이름`이 이어지면 함수나 변수 이름이고, 단어나 숫자로 된 칸이 있으면 경로다.
const WORDS = /^[A-Z\d/]*(?:[a-z]{2,}[A-Z\d/]+)*(?:[a-z]{2,})?$/
const isName = (value, behind) => /^(?:[(_-]|\.\w)/.test(behind) && (value.length < 40 || WORDS.test(value))
const isPath = (value) => value.includes('/') && value.split('/').some((part) => /^(?:[a-z]{4,}|\d{4,})$/.test(part))

function awsSecret(text, from) {
  const rest = text.slice(from, from + 700)
  const assigned = AWS_ASSIGNED.exec(rest)
  if (assigned) {
    const [whole, before = '', value = ''] = assigned
    const letters = /^[A-Za-z/+]{40}$/.test(value)
    if (((value.length >= 24 && /\d/.test(value)) || letters) && !isPath(value) && !isName(value, rest.slice(whole.length))) {
      return [from + before.length, from + whole.length]
    }
  }
  for (const run of rest.slice(0, 260).matchAll(AWS_RUN)) {
    if (run.index > 160) return undefined
    const [whole, value = ''] = run
    const end = run.index + whole.length
    if (value.replace(/\\(?:u....|\/)/g, '/').length === 40 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && !isName(value, rest.slice(end))) {
      return [from + run.index, from + end]
    }
  }
  return undefined
}

// `keyJson.data.x` 같은 이름에도 `eyJ`가 있다. 풀었을 때 `{"키":`로 시작하는 곳만 토큰의 시작이다. `{` 뒤에는 빈칸이나 줄바꿈이 올 수 있다.
function jwtStart(run) {
  for (const { index } of run.matchAll(/ey[AJ]|ew[ok0]/g)) {
    if (/^\{[ \t\r\n]*"[\w#+./:-]+"[ \t\r\n]*:/.test(Buffer.from(run.slice(index, index + 88), 'base64url').toString('latin1'))) return index
  }
  return -1
}

// HAR 파일이나 목록에서는 이름과 값이 따로 있다: "name":"Authorization","value":"Basic ..."
const AUTHORIZATION = String.raw`authorization[\\"'*\x60]*\s*(?:,?[\\"'\s]{0,60}value[\\"']*\s*)?[:=,][\\"'*\x60\s]*`

const PORT = /^(?:\d{1,5}|%d|(?:[$%{(<]+[\w.]*)?(?:[Pp]ort|PORT))[/?,;|)\]}>\\"'`]/
// `localhost:3000,`는 포트로 본다. 다른 이름은 사용자일 수 있어서, 경로에 `@`가 흔한 주소에서 경로나 닫는 괄호가 이어질 때만 포트로 본다.
const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})$/i
const WEB = /(?:https?|wss?|oci|docker|ssh|kafka):\\*\/\\*\/$/i

// 앞 문자열이 닫히고 다음 문자열이 시작됐다. `@`는 그 안의 메일 주소에 있다.
const NEXT_STRING = /["'`](?:[,;:}\])>]|\\[nrt])[^"'`]*["'`]|mailto:/

// 이름이면 자리표시자다. 숫자와 대소문자가 섞이면 비밀번호일 수 있다.
const NAME = String.raw`[A-Za-z_]+|[a-z\d]*_[a-z\d_]*|[A-Z\d]*_[A-Z\d_]*`
const PLACEHOLDERS = [
  String.raw`<[A-Za-z_\x80-\uffff-]*>`, // <password>
  String.raw`[$#%]\{[^{}]*\}`, // ${DB_PASSWORD}, #{password}
  String.raw`\$?\{\{[^{}"'\x60]*\}\}`, // {{password}}
  String.raw`\{(?:\d{0,2}|[^{}\d]*|${NAME})\}`, // {password}, {0}
  String.raw`\$\([^()]*\)`, // $(DB_PASSWORD)
  String.raw`\$(?:env:)?(?:\d|${NAME})`, // $DB_PASSWORD, $2
  String.raw`%(?:\d+\$|\[\d+\]|\(\w+\))?[A-Za-z]|%[A-Za-z_]+%`, // %s, %1$s, %(password)s, %DB_PASSWORD%
  String.raw`\*+|\.{3,}|\u2026|x{2,}|X{2,}`,
  String.raw`\[REDACTED[^\]]*\]`, // 앞 규칙이나 다른 필터가 남긴 표식
]
// 뒤쪽 갈래는 코드에서 이어 붙인 문자열이다: "postgres://app:"+password+"@db"
const PLACEHOLDER = new RegExp(String.raw`^["'\x60]{0,2}(?:${PLACEHOLDERS.join('|')})["'\x60]{0,2}$|^["'\x60][+.&|].*[+.&|]["'\x60]$`)
// 기본값은 글자 그대로의 비밀번호다: ${DB_PASSWORD:-hunter2}, ${db.password:hunter2}, ${process.env.PW||'hunter2'}
const DEFAULT_VALUE = /^["'`]{0,2}[$#%]\{(?:(?:[\w.-]+:[-=]|[A-Z\d_]+[-=])[^$}]|(?:[\w.-]{4,}|[Pp][Ww][Dd]?):[^$}?+=-]|[^}]*(?:\|\||\?\?)["'`])/

// `3306/app?owner=a`
const PORT_AND_QUERY = /^\d{1,5}\/[\w.-]*\?[\w.-]+=/

function isPort(address, host, text) {
  const port = PORT.exec(text)?.[0]
  // `ssh://git@host:22`와 `ssh://git@host:team/app.git@v1`에서는 콜론 앞이 호스트다.
  if (host.includes('@') && (port !== undefined || text.includes('/'))) return true
  return port !== undefined && (LOCAL_HOST.test(host) || PORT_AND_QUERY.test(text) || (WEB.test(address) && !/[,;|]$/.test(port)))
}

function isPassword(address, user, value) {
  let password = value
  const variable = user.lastIndexOf('${')
  if (variable > user.lastIndexOf('}')) {
    // `${DB_USER:-app}:비밀번호`의 첫 콜론은 변수 안에 있다.
    const end = value.indexOf('}') + 1
    password = value[end] === ':' ? value.slice(end + 1) : `${user.slice(variable)}:${value}`
  }
  if (password === '' || isPort(address, user, password) || NEXT_STRING.test(`${user}:${value}`)) return false
  return !PLACEHOLDER.test(password) || DEFAULT_VALUE.test(password)
}

// 호스트는 `,`나 따옴표로 이어진 다음 URL 앞에서 끝난다. 그래야 다음 URL의 비밀번호도 찾는다.
// 비밀번호는 다음 `://`를 넘지 않는다. 그래서 URL이 반복되는 입력도 선형 시간에 끝난다. scheme 앞의 `\n` 같은 이스케이프는 남긴다.
const urlWithPassword = (scheme) => new RegExp(String.raw`((\\(?:u[\dA-Fa-f]{4}|x[\dA-Fa-f]{2}|[a-z]))?${scheme}:\\*\/\\*\/)(?!\[)([^\s:@/]*(?:@[\w.-]+)?):((?:(?!:\\*\/\\*\/)[^\s@]){1,512})@(?!sha256:)[^\s/](?:(?![A-Za-z][A-Za-z0-9+.-]{0,30}:\\*\/\\*\/)[^\s/])*`, 'g')
const findUrl = ({ 0: url, 1: address, 2: escape = '', 3: user, 4: value, index }) => isPassword(address, user, value) ? [index + escape.length, index + url.length] : undefined

const PRIVATE_KEY = String.raw`(?:\w+ )*PRIVATE KEY(?: BLOCK)?-----`
// kubeconfig와 Kubernetes Secret은 키 파일 전체를 base64로 담는다. `PRIVATE KEY`는 놓인 자리에 따라 세 가지로 나온다.
const BASE64_PRIVATE_KEY = String.raw`LS0tLS1CRUdJTi[A-Za-z0-9+/]{0,20}?(?:BSSVZBVEUgS0V|QUklWQVRFIEtF|UFJJVkFURSBLRV)[A-Za-z0-9+/]*={0,2}`

// 앞이 잘려 끝 줄만 남은 키다. 끝 줄에서 거꾸로 가며 40자가 넘는 base64 줄을 모은다. 줄 사이에는 따옴표, 줄 번호, 로그 머리말이 올 수 있다.
// 끝 줄 앞에는 짧은 마지막 줄이 더 있을 수 있어서 더 멀리 본다. 첫 줄은 경로나 이름이 아니도록 대소문자와 숫자가 다 있어야 한다.
const KEY_CHARACTER = /[A-Za-z0-9+/]/
function orphanKeyStart(text, end) {
  let start = end
  for (let at = end; at > 0 && start - at < (start === end ? 240 : 80) && !text.startsWith('-----', at - 5);) {
    const last = at
    while (at > 0 && KEY_CHARACTER.test(text.charAt(at - 1))) at--
    const line = text.slice(at, last)
    if (line === '') at--
    else if (line.length >= 40 && (start !== end || (/[a-z]/.test(line) && /[A-Z]/.test(line) && /\d/.test(line)))) {
      // `\n`의 `n`은 키가 아니다.
      start = text[at - 1] === '\\' && /^[nr]/.test(line) ? at + 1 : at
    }
  }
  return start
}

// V8은 `X{20,}`에 글자마다 스택을 써서 한 줄이 600만 자쯤이면 RangeError를 던진다. 뜻이 같은 `X{20}X*`는 던지지 않는다.
const withoutStack = (regex) => new RegExp(regex.source.replace(/(\[(?:\\.|[^\]\\])+\]|\\w)\{(\d+),\}/g, '$1{$2}$1*'), regex.flags)

export const PATTERNS = [
  { category: 'anthropic-key', regex: new RegExp(String.raw`${START}sk-ant-[\w-]{20,}`, 'g') },
  { category: 'openai-key', regex: new RegExp(String.raw`${START}sk-[\w-]{20,}`, 'g') },
  { category: 'stripe-key', regex: /[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/g },
  // 2026년 10월부터 쓰는 `ghs_<앱 ID>_<JWT>`는 아래 jwt 규칙이 서명까지 가린다.
  { category: 'github-token', regex: /(?:gh[opsru]|github_pat)_[A-Za-z0-9]{20}[\w-]*/g },
  { category: 'slack-token', regex: /xox[a-eoprs]-[\w%/+=-]{10,}/g, find: findToken },
  // CSV나 s3fs 파일처럼 비밀키가 ID 바로 뒤에 붙어 있으면 함께 가린다.
  { category: 'aws-access-key', regex: /A[KS]IA[0-9A-Z]{16}(?![0-9A-Z])(?:[\\"'\s,:;|]{1,6}[A-Za-z0-9/+]{40,})?/g },
  { category: 'aws-secret-key', regex: AWS_SECRET_NAME, find: ({ 0: name, index }, text) => awsSecret(text, index + name.length) },
  { category: 'gcp-api-key', regex: /AIza[\w-]{35}/g },
  { category: 'npm-token', regex: /npm_[A-Za-z0-9]{36}/g },
  { category: 'provider-token', regex: new RegExp(PROVIDER_TOKENS.join('|'), 'g'), find: findToken },
  {
    // 암호화된 JWT는 다섯 칸이고 둘째 칸이 빌 수 있다.
    // 글자 묶음의 첫머리에서만 시작한다. `eyJ`마다 시작하면 반복 입력에서 길이의 제곱만큼 걸린다.
    category: 'jwt',
    regex: /(?<![\w-])([\w-]{9,})\.[\w-]*\.[\w-]+(?:\.[\w-]+){0,2}/g,
    find: ({ 0: parts, 1: first, index }) => jwtStart(first) < 0 ? undefined : [index + jwtStart(first), index + parts.length],
  },
  {
    // 헤더 이름이 앞에 있으면 20자부터, 없으면 24자부터 본다. `YOUR_ACCESS_TOKEN_HERE`는 자리표시자고 `OAuth2AuthenticationToken`은 이름이다.
    category: 'bearer-token',
    regex: new RegExp(String.raw`((?:${AUTHORIZATION})?bearer\s+)([a-z\d._~+/=-]{20,})`, 'gi'),
    find: ({ 0: whole, 1: scheme, 2: value, index }) => /^(?:[A-Z]+(?:_[A-Z]+)+|[A-Z]+[a-z]*\d?(?:[A-Z][a-z]{2,})+)$/.test(value) || (value.length < 24 && !/^a/i.test(scheme)) ? undefined : [index + scheme.length, index + whole.length],
  },
  {
    // 풀었을 때 `사용자:비밀번호`인 값만 가린다.
    category: 'basic-auth',
    regex: new RegExp(String.raw`(${AUTHORIZATION}basic\s+)([a-z\d+/]{6,}={0,2})`, 'gi'),
    find: ({ 0: whole, 1: scheme, 2: value, index }) => Buffer.from(value, 'base64').includes(':') ? [index + scheme.length, index + whole.length] : undefined,
  },
  {
    category: 'db-url',
    regex: urlWithPassword(String.raw`(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?)`),
    find: findUrl,
  },
  { category: 'url-credentials', regex: urlWithPassword('[A-Za-z][A-Za-z0-9+.-]{0,30}'), find: findUrl },
  {
    // 끝 줄이나 다음 키의 첫 줄까지 가린다. 둘 다 없이 잘렸으면 이어지는 긴 base64 줄을 가린다. 줄 사이에는 들여쓰기나 로그 머리말이 올 수 있다.
    category: 'private-key',
    // 앞이 잘려 끝 줄만 남았으면 그 앞의 base64 줄을 가린다.
    regex: new RegExp(String.raw`-----BEGIN ${PRIVATE_KEY}(?:(?:(?!-----BEGIN )[\s\S])*?(?:-----END ${PRIVATE_KEY}|(?=-----BEGIN ${PRIVATE_KEY}))|[\s\S]{0,200}?[A-Za-z0-9+/=]{60,}(?:[\s\S]{0,80}?[A-Za-z0-9+/=]{60,}){0,1000}(?:[\s\S]{0,12}?[A-Za-z0-9+/=]{16,})?)|-----END ${PRIVATE_KEY}|${BASE64_PRIVATE_KEY}`, 'g'),
    find: ({ 0: found, index }, text) => {
      const start = found.startsWith('-----END') ? orphanKeyStart(text, index) : index
      return start === index && found.startsWith('-----END') ? undefined : [start, index + found.length]
    },
  },
].map((pattern) => ({ ...pattern, regex: withoutStack(pattern.regex) }))

// 정규식이 넓게 찾은 후보에서 find가 가릴 범위를 정한다. 비밀이 아니면(undefined) 첫 묶음 바로 뒤부터 다시 찾아 그 안의 진짜 값을 놓치지 않는다.
function replaceFound(text, regex, find, mark) {
  let out = ''
  let copied = 0
  regex.lastIndex = 0
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    const range = find(match, text)
    if (!range) {
      regex.lastIndex = match.index + Math.max(1, match[1]?.length ?? 0)
      continue
    }
    out += text.slice(copied, range[0]) + mark
    copied = regex.lastIndex = range[1]
  }
  return out + text.slice(copied)
}

export function scrub(input) {
  let text = input
  const detections = []
  for (const { category, regex, find } of PATTERNS) {
    const replaced = find ? replaceFound(text, regex, find, token(category)) : text.replace(regex, token(category))
    if (replaced === text) continue
    text = replaced
    detections.push(category)
  }
  return { text, detections }
}

// strict 콜사이트용 — 치환 없이 카테고리만 (재생성 가능한 데이터의 전면 거부 판단에 사용)
export function detect(input) {
  return scrub(input).detections
}
