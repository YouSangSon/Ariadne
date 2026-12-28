// The part of a match to replace, or undefined when the match is not a secret. Without it the whole match goes.
type Find = (match: RegExpExecArray, text: string) => [start: number, end: number] | undefined;
type SecretPattern = [regex: RegExp, mark: string, find?: Find];

// `task-queue` holds no `sk-` key, but one can directly follow an escape (`\n`, `\u003d`, `%3D`, `=3D`) or a terminal
// colour code. Every other key is recognised by its value alone, wherever it stands.
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\(?:[nrt]|x[\dA-Fa-f]{2}|u[\dA-Fa-f]{4})|%(?:25){0,2}[0-7][\dA-Fa-f]|=[2-7][\dA-F]|\[\d[\d;]*m|(?:\x1b|\\u001b)\[[mK]))`;

// Fixed prefixes that only credentials use.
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
  String.raw`AGE-SECRET-KEY-1[A-Z0-9]{58}`
];

// Only words behind a fixed prefix make a name or a placeholder: hvs.getConfiguration, xoxb-your-bot-token. A missing
// digit does not, because some real tokens hold none.
const isWords = (found: string) => found.length <= 100 && /^(?:gl[a-z]+-|hv[sbr]\.|whsec_|xox[a-z]-)[A-Z]?[a-z]{2,}(?:(?:[_.-][A-Z]?|[A-Z])[a-z]{2,})*[_.-]*$/.test(found);
const findToken: Find = ({ 0: found, index }) => (isWords(found) ? undefined : [index, index + found.length]);

// The secret key after its name. A value assigned to the name counts from 24 characters. Further away, as in
// `os.environ["..."] = "..."`, only the 40 characters that AWS uses count.
const AWS_SECRET_NAME = /secret[\s_-]?access[\s_-]?key/gi;
// An escaped `/`, `+` or `=` is one character of the value. Other escapes, such as `\\n`, end it.
const AWS_VALUE = String.raw`(?:[A-Za-z0-9/+]|\\/|\\u00(?:2[BbFf]|3[Dd]))`;
const AWS_ASSIGNED = new RegExp(String.raw`^([\\"'*\x60]*(?:\s*\[[^\]\s]{0,24}\])?(?:[\\"',\s]{0,60}(?:value|Value|VALUE)[\\"']*)?(?:\s*(?::=|=>|[=:|])|>)[\\"'*\x60\s]*)(${AWS_VALUE}+={0,2})`);
const AWS_RUN = new RegExp(String.raw`(${AWS_VALUE}+)|\\(?:u[\dA-Fa-f]{4}|.)`, 'g');
// `(` or `.name` behind a value that is short or made of words makes a function or variable name, a part of only
// letters or digits a path.
const WORDS = /^[A-Z\d/]*(?:[a-z]{2,}[A-Z\d/]+)*(?:[a-z]{2,})?$/;
const isName = (value: string, behind: string) => /^(?:[(_-]|\.\w)/.test(behind) && (value.length < 40 || WORDS.test(value));
const isPath = (value: string) => value.includes('/') && value.split('/').some((part) => /^(?:[a-z]{4,}|\d{4,})$/.test(part));

function awsSecret(text: string, from: number): [start: number, end: number] | undefined {
  const rest = text.slice(from, from + 700);
  const assigned = AWS_ASSIGNED.exec(rest);
  if (assigned) {
    const [whole, before = '', value = ''] = assigned;
    const letters = /^[A-Za-z/+]{40}$/.test(value);
    if (((value.length >= 24 && /\d/.test(value)) || letters) && !isPath(value) && !isName(value, rest.slice(whole.length))) {
      return [from + before.length, from + whole.length];
    }
  }
  for (const run of rest.slice(0, 260).matchAll(AWS_RUN)) {
    if (run.index > 160) return undefined;
    const [whole, value = ''] = run;
    const end = run.index + whole.length;
    if (value.replace(/\\(?:u....|\/)/g, '/').length === 40 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && !isName(value, rest.slice(end))) {
      return [from + run.index, from + end];
    }
  }
  return undefined;
}

// Names such as `keyJson.data.x` hold `eyJ` too. A token starts where the text decodes to `{"key":`,
// with or without white space after the brace.
function jwtStart(run: string): number {
  for (const { index } of run.matchAll(/ey[AJ]|ew[ok0]/g)) {
    if (/^\{[ \t\r\n]*"[\w#+./:-]+"[ \t\r\n]*:/.test(Buffer.from(run.slice(index, index + 88), 'base64url').toString('latin1'))) return index;
  }
  return -1;
}

// A HAR file or a list keeps the name and the value apart: "name":"Authorization","value":"Basic ..."
const AUTHORIZATION = String.raw`authorization[\\"'*\x60]*\s*(?:,?[\\"'\s]{0,60}value[\\"']*\s*)?[:=,][\\"'*\x60\s]*`;

const PORT = /^(?:\d{1,5}|%d|(?:[$%{(<]+[\w.]*)?(?:[Pp]ort|PORT))[/?,;|)\]}>\\"'`]/;
// `localhost:3000,` holds a port. Any other name may be a user, so its port counts only in an address whose path
// often holds an `@`, before that path or a closing mark.
const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})$/i;
const WEB = /(?:https?|wss?|oci|docker|ssh|kafka):\\*\/\\*\/$/i;

// One string was closed and the next one began, so the `@` belongs to a mail address in that one.
const NEXT_STRING = /["'`](?:[,;:}\])>]|\\[nrt])[^"'`]*["'`]|mailto:/;

// A name is a placeholder. Mixed case with digits may be a password.
const NAME = String.raw`[A-Za-z_]+|[a-z\d]*_[a-z\d_]*|[A-Z\d]*_[A-Z\d_]*`;
const PLACEHOLDERS = [
  String.raw`<[A-Za-z_\x80-\uffff-]*>`, // <password>
  String.raw`[$#%]\{[^{}]*\}`, // ${DB_PASSWORD}, #{password}
  String.raw`\$?\{\{[^{}"'\x60]*\}\}`, // {{password}}
  String.raw`\{(?:\d{0,2}|[^{}\d]*|${NAME})\}`, // {password}, {0}
  String.raw`\$\([^()]*\)`, // $(DB_PASSWORD)
  String.raw`\$(?:env:)?(?:\d|${NAME})`, // $DB_PASSWORD, $2
  String.raw`%(?:\d+\$|\[\d+\]|\(\w+\))?[A-Za-z]|%[A-Za-z_]+%`, // %s, %1$s, %(password)s, %DB_PASSWORD%
  String.raw`\*+|\.{3,}|\u2026|x{2,}|X{2,}`,
  String.raw`\[REDACTED[^\]]*\]` // The mark of an earlier pattern or another filter.
];
// The second branch is a string joined in code: "postgres://app:"+password+"@db"
const PLACEHOLDER = new RegExp(String.raw`^["'\x60]{0,2}(?:${PLACEHOLDERS.join('|')})["'\x60]{0,2}$|^["'\x60][+.&|].*[+.&|]["'\x60]$`);
// A default is a literal password: ${DB_PASSWORD:-hunter2}, ${db.password:hunter2}, ${process.env.PW||'hunter2'}
const DEFAULT_VALUE = /^["'`]{0,2}[$#%]\{(?:(?:[\w.-]+:[-=]|[A-Z\d_]+[-=])[^$}]|(?:[\w.-]{4,}|[Pp][Ww][Dd]?):[^$}?+=-]|[^}]*(?:\|\||\?\?)["'`])/;

// `3306/app?owner=a`
const PORT_AND_QUERY = /^\d{1,5}\/[\w.-]*\?[\w.-]+=/;

function isPort(address: string, host: string, text: string): boolean {
  const port = PORT.exec(text)?.[0];
  // In `ssh://git@host:22` and `ssh://git@host:team/app.git@v1` the host stands before the colon.
  if (host.includes('@') && (port !== undefined || text.includes('/'))) return true;
  return port !== undefined && (LOCAL_HOST.test(host) || PORT_AND_QUERY.test(text) || (WEB.test(address) && !/[,;|]$/.test(port)));
}

function isPassword(address: string, user: string, value: string): boolean {
  let password = value;
  const variable = user.lastIndexOf('${');
  if (variable > user.lastIndexOf('}')) {
    // The first colon of `${DB_USER:-app}:password` belongs to the variable.
    const end = value.indexOf('}') + 1;
    password = value[end] === ':' ? value.slice(end + 1) : `${user.slice(variable)}:${value}`;
  }
  if (password === '' || isPort(address, user, password) || NEXT_STRING.test(`${user}:${value}`)) return false;
  return !PLACEHOLDER.test(password) || DEFAULT_VALUE.test(password);
}

// The host ends before a URL that follows it without a space, as in a JSON array, so that its password is found too.
// A password does not go on past the next `://`, which keeps repeated URLs linear. An escape such as `\n` before the
// scheme stays.
function urlWithPassword(scheme: string, mark: string): SecretPattern {
  return [
    new RegExp(String.raw`((\\(?:u[\dA-Fa-f]{4}|x[\dA-Fa-f]{2}|[a-z]))?${scheme}:\\*\/\\*\/)(?!\[)([^\s:@/]*(?:@[\w.-]+)?):((?:(?!:\\*\/\\*\/)[^\s@]){1,512})@(?!sha256:)[^\s/](?:(?![A-Za-z][A-Za-z0-9+.-]{0,30}:\\*\/\\*\/)[^\s/])*`, 'g'),
    mark,
    ({ 0: url, 1: address = '', 2: escape = '', 3: user = '', 4: value = '', index }) => (isPassword(address, user, value) ? [index + escape.length, index + url.length] : undefined)
  ];
}

const PRIVATE_KEY = String.raw`(?:\w+ )*PRIVATE KEY(?: BLOCK)?-----`;

// A key that lost its first lines. Goes back from the END line over base64 lines of 40 characters or more. Quotes, line
// numbers or a log prefix may stand between them, and a short last line before the END line, so the first step reaches
// further. Its line needs both cases and a digit, which a path or a name rarely has.
const KEY_CHARACTER = /[A-Za-z0-9+/]/;
function orphanKeyStart(text: string, end: number): number {
  let start = end;
  for (let at = end; at > 0 && start - at < (start === end ? 240 : 80) && !text.startsWith('-----', at - 5);) {
    const last = at;
    while (at > 0 && KEY_CHARACTER.test(text.charAt(at - 1))) at--;
    const line = text.slice(at, last);
    if (line === '') at--;
    else if (line.length >= 40 && (start !== end || (/[a-z]/.test(line) && /[A-Z]/.test(line) && /\d/.test(line)))) {
      // The `n` of an escaped line break is not part of the key.
      start = text[at - 1] === '\\' && /^[nr]/.test(line) ? at + 1 : at;
    }
  }
  return start;
}

// V8 spends stack on every character of `X{20,}` and throws a RangeError on a run of about 6 million characters.
// `X{20}X*` means the same and does not.
const withoutStack = (regex: RegExp) => new RegExp(regex.source.replace(/(\[(?:\\.|[^\]\\])+\]|\\w)\{(\d+),\}/g, '$1{$2}$1*'), regex.flags);

// The shapes that must match, the prose that must not and the inputs that must stay fast are in the
// repository's contracts/core/secret-shapes-v1/cases.json, which every secret filter runs.
const patterns: SecretPattern[] = [
  [new RegExp(String.raw`${START}sk-[\w-]{20,}`, 'g'), '[REDACTED_OPENAI_KEY]'],
  [/[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/g, '[REDACTED_STRIPE_KEY]'],
  // The JWT pattern below takes `ghs_<app id>_<JWT>`, the form in use since October 2026, with its signature.
  [/(?:gh[opsru]|github_pat)_[A-Za-z0-9]{20}[\w-]*/g, '[REDACTED_GITHUB_TOKEN]'],
  [/xox[a-eoprs]-[\w%/+=-]{10,}/g, '[REDACTED_SLACK_TOKEN]', findToken],
  // A secret key right after the id, as in the console's CSV file or an s3fs password file, goes with it.
  [/A[KS]IA[0-9A-Z]{16}(?![0-9A-Z])(?:[\\"'\s,:;|]{1,6}[A-Za-z0-9/+]{40,})?/g, '[REDACTED_AWS_ACCESS_KEY]'],
  [AWS_SECRET_NAME, '[REDACTED_AWS_SECRET_ACCESS_KEY]', ({ 0: name, index }, text) => awsSecret(text, index + name.length)],
  [/AIza[\w-]{35}/g, '[REDACTED_GOOGLE_API_KEY]'],
  [/npm_[A-Za-z0-9]{36}/g, '[REDACTED_NPM_TOKEN]'],
  [new RegExp(PROVIDER_TOKENS.join('|'), 'g'), '[REDACTED_PROVIDER_TOKEN]', findToken],
  // Before the Bearer pattern, so a JWT without a header is still caught. An encrypted JWT has five parts and
  // the second may be empty. Starting only where a run of characters starts keeps repeated `eyJ` linear.
  [
    /(?<![\w-])([\w-]{9,})\.[\w-]*\.[\w-]+(?:\.[\w-]+){0,2}/g,
    '[REDACTED_JWT]',
    ({ 0: parts, 1: first = '', index }) => (jwtStart(first) < 0 ? undefined : [index + jwtStart(first), index + parts.length])
  ],
  // 20 characters behind the header name, 24 without it. `YOUR_ACCESS_TOKEN_HERE` is a placeholder and `OAuth2AuthenticationToken` a name.
  [
    new RegExp(String.raw`((?:${AUTHORIZATION})?bearer\s+)([a-z\d._~+/=-]{20,})`, 'gi'),
    '[REDACTED_BEARER_TOKEN]',
    ({ 0: whole, 1: scheme = '', 2: value = '', index }) => (/^(?:[A-Z]+(?:_[A-Z]+)+|[A-Z]+[a-z]*\d?(?:[A-Z][a-z]{2,})+)$/.test(value) || (value.length < 24 && !/^a/i.test(scheme)) ? undefined : [index + scheme.length, index + whole.length])
  ],
  // Only a value that decodes to `user:password`.
  [
    new RegExp(String.raw`(${AUTHORIZATION}basic\s+)([a-z\d+/]{6,}={0,2})`, 'gi'),
    '[REDACTED_BASIC_AUTH]',
    ({ 0: whole, 1: scheme = '', 2: value = '', index }) => (Buffer.from(value, 'base64').includes(':') ? [index + scheme.length, index + whole.length] : undefined)
  ],
  urlWithPassword(String.raw`(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?)`, '[REDACTED_DB_URL]'),
  urlWithPassword('[A-Za-z][A-Za-z0-9+.-]{0,30}', '[REDACTED_URL_CREDENTIALS]'),
  // Up to the END line or the next key. When the text was cut before both, over the long base64 lines that follow.
  // Indentation or a log prefix may stand between the lines.
  [
    new RegExp(String.raw`-----BEGIN ${PRIVATE_KEY}(?:(?:(?!-----BEGIN )[\s\S])*?(?:-----END ${PRIVATE_KEY}|(?=-----BEGIN ${PRIVATE_KEY}))|[\s\S]{0,200}?[A-Za-z0-9+/=]{60,}(?:[\s\S]{0,80}?[A-Za-z0-9+/=]{60,}){0,1000}(?:[\s\S]{0,12}?[A-Za-z0-9+/=]{16,})?)`, 'g'),
    '[REDACTED_PRIVATE_KEY]'
  ],
  [
    new RegExp(`-----END ${PRIVATE_KEY}`, 'g'),
    '[REDACTED_PRIVATE_KEY]',
    ({ 0: line, index }, text) => (orphanKeyStart(text, index) < index ? [orphanKeyStart(text, index), index + line.length] : undefined)
  ],
  // A kubeconfig or Kubernetes Secret holds the whole key file in base64. `PRIVATE KEY` has three spellings there.
  [/LS0tLS1CRUdJTi[A-Za-z0-9+/]{0,20}?(?:BSSVZBVEUgS0V|QUklWQVRFIEtF|UFJJVkFURSBLRV)[A-Za-z0-9+/]*={0,2}/g, '[REDACTED_PRIVATE_KEY]']
];
export const secretPatterns = patterns.map(([regex, ...rest]): SecretPattern => [withoutStack(regex), ...rest]);

// After a match that `find` refuses, the search goes on right behind the first group, so a real secret inside it is
// still found.
function replaceFound(text: string, regex: RegExp, find: Find, mark: string): string {
  let output = '';
  let copied = 0;
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    const range = find(match, text);
    if (!range) {
      regex.lastIndex = match.index + Math.max(1, match[1]?.length ?? 0);
      continue;
    }
    output += text.slice(copied, range[0]) + mark;
    copied = regex.lastIndex = range[1];
  }
  return output + text.slice(copied);
}

export function redactSecretPatterns(input: string): string {
  let output = input;
  for (const [pattern, mark, find] of secretPatterns) {
    output = find ? replaceFound(output, pattern, find, mark) : output.replace(pattern, mark);
  }
  return output;
}

// Bounded snippets only: a shortened result does not mean a secret was found.
export function redactSecrets(input: string, maxLength = 500): string {
  const output = redactSecretPatterns(input);
  if (output.length > maxLength) {
    let snippet = output.slice(0, maxLength);
    const redactionStart = snippet.lastIndexOf('[REDACTED_');
    if (redactionStart >= 0 && !snippet.slice(redactionStart).includes(']')) {
      const redactionEnd = output.indexOf(']', redactionStart);
      if (redactionEnd >= 0) {
        snippet = output.slice(0, redactionEnd + 1);
      }
    }
    return `${snippet}...[TRUNCATED]`;
  }
  return output;
}