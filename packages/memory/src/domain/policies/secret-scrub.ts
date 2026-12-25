// Synchronous secret scanner. Curated regex catalog covering the most
// impactful credential shapes. This is a starting point — if the pattern
// catalog needs to grow large, swap to secretlint or gitleaks.
//
// Detections never return the matched value, only the category, so error
// messages and logs cannot leak the secret that was found.

import { CallerError } from "../errors.js";

export type SecretDetection = {
  category: string;
};

export class SecretDetectedError extends CallerError {
  readonly categories: readonly string[];

  constructor(categories: readonly string[]) {
    const unique = Array.from(new Set(categories)).sort();
    super(
      `Refusing to store content: detected secret-shaped pattern(s) [${unique.join(", ")}]. Remove or redact before resubmitting.`,
    );
    this.name = "SecretDetectedError";
    this.categories = unique;
  }
}

type Pattern = {
  category: string;
  regex: RegExp;
  // Decides what the regex, which then has the `g` flag, says badly.
  accept?: (match: RegExpExecArray, content: string) => boolean;
};

// `task-queue` holds no `sk-` key, but one can directly follow an escape
// (`\n`, `\u003d`, `%3D`, `=3D`) or a terminal colour code. Every other key is
// recognised by its value alone, wherever it stands.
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
  String.raw`hooks\.slack\.com\\?/(?:services|workflows|triggers)\\?/(?:[\w+/]|\\/){40,}`,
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
];

// The secret key after its name. A value assigned to the name counts from 24 characters. Further away, as in
// `os.environ["..."] = "..."`, only the 40 characters that AWS uses count.
const AWS_SECRET_NAME = /secret[\s_-]?access[\s_-]?key/gi;
// An escaped `/`, `+` or `=` is one character of the value. Other escapes, such as `\\n`, end it.
const AWS_VALUE = String.raw`(?:[A-Za-z0-9/+]|\\/|\\u00(?:2[BbFf]|3[Dd]))`;
const AWS_ASSIGNED = new RegExp(String.raw`^([\\"'*\x60]*(?:\s*\[[^\]\s]{0,24}\])?(?:[\\"',\s]{0,60}(?:value|Value|VALUE)[\\"']*)?(?:\s*(?::=|=>|[=:|])|>)[\\"'*\x60\s]*)(${AWS_VALUE}+={0,2})`);
const AWS_RUN = new RegExp(String.raw`(${AWS_VALUE}+)|\\(?:u[\dA-Fa-f]{4}|.)`, 'g');
// `(` or `.name` behind it makes a function or variable name, a part of only letters or digits a path.
const NAME_GOES_ON = /^(?:[(_-]|\.\w)/;
const isPath = (value: string) => value.includes('/') && value.split('/').some((part) => /^(?:[a-z]{4,}|\d{4,})$/.test(part));

function awsSecret(text: string, from: number): [start: number, end: number] | undefined {
  const rest = text.slice(from, from + 700);
  const assigned = AWS_ASSIGNED.exec(rest);
  if (assigned) {
    const [whole, before = '', value = ''] = assigned;
    const letters = /^[A-Za-z/+]{40}$/.test(value);
    if (((value.length >= 24 && /\d/.test(value)) || letters) && !isPath(value) && !NAME_GOES_ON.test(rest.slice(whole.length))) {
      return [from + before.length, from + whole.length];
    }
  }
  for (const run of rest.slice(0, 260).matchAll(AWS_RUN)) {
    if (run.index > 160) return undefined;
    const [whole, value = ''] = run;
    const end = run.index + whole.length;
    if (value.replace(/\\(?:u....|\/)/g, '/').length === 40 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && !NAME_GOES_ON.test(rest.slice(end))) {
      return [from + run.index, from + end];
    }
  }
  return undefined;
}

// Names such as `keyJson.data.x` hold `eyJ` too. A token starts where the text decodes to `{"key":`.
function jwtStart(run: string): number {
  for (let at = run.indexOf('eyJ'); at >= 0; at = run.indexOf('eyJ', at + 1)) {
    if (/^\{"[\w#+./:-]+"[ \t\r\n]*:/.test(Buffer.from(run.slice(at, at + 88), 'base64url').toString('latin1'))) return at;
  }
  return -1;
}

const PORT =
  /^(?:\d{1,5}|%d|(?:[$%{(<]+[\w.]*)?(?:[Pp]ort|PORT))[/?,;|)\]}>\\"'`]/;

// `localhost:3000,` holds a port. Any other name may be a user, so its port
// counts only in a web address, before a path or a closing mark.
const LOCAL_HOST = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})$/i;
const WEB = /(?:https?|wss?)$/i;

// One string was closed and the next one began, so the `@` belongs to a mail
// address in that one.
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
  String.raw`\[REDACTED[^\]]*\]`, // The mark of a filter.
];
// The second branch is a string joined in code: "postgres://app:"+password+"@db"
const PLACEHOLDER = new RegExp(
  String.raw`^["'\x60]{0,2}(?:${PLACEHOLDERS.join("|")})["'\x60]{0,2}$|^["'\x60][+.&|].*[+.&|]["'\x60]$`,
);
// A default is a literal password: ${DB_PASSWORD:-hunter2},
// ${db.password:hunter2}, ${process.env.PW||'hunter2'}
const DEFAULT_VALUE =
  /^["'`]{0,2}[$#%]\{(?:(?:[\w.]+:[-=]|[A-Z\d_]+[-=])[^$}]|[\w.]{4,}:[^$}?+=-]|[^}]*(?:\|\||\?\?)["'`])/;

function isPort(scheme: string, host: string, text: string): boolean {
  const port = PORT.exec(text)?.[0];
  return (
    port !== undefined &&
    (LOCAL_HOST.test(host) || (WEB.test(scheme) && !/[,;|]$/.test(port)))
  );
}

function isPassword(scheme: string, user: string, value: string): boolean {
  let password = value;
  const variable = user.lastIndexOf("${");
  if (variable > user.lastIndexOf("}")) {
    // The first colon of `${DB_USER:-app}:password` belongs to the variable.
    const end = value.indexOf("}") + 1;
    password =
      value[end] === ":"
        ? value.slice(end + 1)
        : `${user.slice(variable)}:${value}`;
  }
  if (
    password === "" ||
    isPort(scheme, user, password) ||
    NEXT_STRING.test(`${user}:${value}`)
  ) {
    return false;
  }
  return !PLACEHOLDER.test(password) || DEFAULT_VALUE.test(password);
}

const AUTHORIZATION = String.raw`authorization[\\"'*\x60]*\s*[:=,][\\"'*\x60\s]*`;

// Each regex matches a credential SHAPE. The shapes that must match, the prose
// that must not and the inputs that must stay fast are in the repository's
// contracts/core/secret-shapes-v1/cases.json, which every secret filter runs.
const PATTERNS: readonly Pattern[] = [
  { category: "aws-access-key", regex: /A[KS]IA[A-Z0-9]{16}(?![A-Z0-9])/ },
  {
    category: "aws-secret-key",
    regex: AWS_SECRET_NAME,
    accept: ({ 0: name, index }, content) =>
      awsSecret(content, index + name.length) !== undefined,
  },
  // The JWT pattern below takes `ghs_<app id>_<JWT>`, the form in use since
  // October 2026.
  {
    category: "github-token",
    regex: /gh[opsru]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{20}[\w-]{16}/,
  },
  // Anthropic key first (more specific) then OpenAI sk-* (broader). Order matters.
  {
    category: "anthropic-key",
    regex: new RegExp(`${START}sk-ant-[\\w-]{50,}`),
  },
  {
    category: "openai-key",
    regex: new RegExp(`${START}sk-[\\w-]{30,}`),
  },
  // One line alone, so a key that was cut is refused too.
  {
    category: "private-key-block",
    regex: /-----(?:BEGIN|END) (?:\w+ )*PRIVATE KEY(?: BLOCK)?-----/,
  },
  // With its header any token counts but a placeholder such as
  // `YOUR_ACCESS_TOKEN_HERE`. Without it the value needs two digits and 16
  // letters and digits in a row with a digit among them, which keeps prose such
  // as "bearer oauth2-client-credentials-grant" storable.
  {
    category: "bearer-token",
    regex: new RegExp(
      String.raw`(${AUTHORIZATION}|\b|\\[nrt])bearer\s+([\w.~+/=-]{20,})`,
      "gi",
    ),
    accept: ([, before = "", value = ""]) =>
      before.length > 2
        ? !/^(?:[A-Z]+(?:_[A-Z]+)+|[A-Z]+[a-z]*\d?(?:[A-Z][a-z]{2,})+)$/.test(value)
        : value.length >= 24 &&
          /\d.*\d/.test(value) &&
          /(?=[a-z]{0,15}\d)[a-z\d]{16}/i.test(value),
  },
  // Only a value that decodes to `user:password`.
  {
    category: "basic-auth",
    regex: new RegExp(
      String.raw`(${AUTHORIZATION}basic\s+)([a-z\d+/]{16,})`,
      "gi",
    ),
    accept: ([, , value = ""]) => Buffer.from(value, "base64").includes(":"),
  },
  // An encrypted token may have an empty second part. Starting only where a run
  // of characters starts keeps repeated `eyJ` linear.
  {
    category: "jwt",
    regex: /(?<![\w-])([\w-]{9,})\.[\w-]*\.[\w-]{16}/g,
    accept: ([, first = ""]) => jwtStart(first) >= 0,
  },
  { category: "gcp-api-key", regex: /AIza[\w-]{35}/ },
  { category: "stripe-key", regex: /[sr]k_(?:live|test)_[A-Za-z0-9]{24}/ },
  { category: "slack-token", regex: /xox[a-eoprs]-[\w%/+=-]{10}/ },
  { category: "npm-token", regex: /npm_[A-Za-z0-9]{36}/ },
  {
    category: "provider-token",
    regex: new RegExp(PROVIDER_TOKENS.join("|")),
  },
  // user:password@host in a URL of any scheme. A password does not go on past
  // the next `://`, which keeps repeated URLs linear.
  {
    category: "db-connection-string",
    regex:
      /(:\\*\/\\*\/)(?!\[)([^\s:@/]*):((?:(?!:\\*\/\\*\/)[^\s@]){1,512})@(?!sha256:)[^\s/]/g,
    accept: ({ 2: user = "", 3: value = "", index }, content) =>
      isPassword(content.slice(Math.max(0, index - 5), index), user, value),
  },
];

// After a match that `accept` refuses, the search goes on right behind the
// first group, so a real secret inside it is still found.
function matches({ regex, accept }: Pattern, content: string): boolean {
  if (!accept) return regex.test(content);
  regex.lastIndex = 0;
  for (
    let match = regex.exec(content);
    match;
    match = regex.exec(content)
  ) {
    if (accept(match, content)) return true;
    regex.lastIndex = match.index + Math.max(1, match[1]?.length ?? 0);
  }
  return false;
}

export function scanForSecrets(content: string): SecretDetection[] {
  assertStringContent(content, "content");

  const detections: SecretDetection[] = [];

  for (const pattern of PATTERNS) {
    if (matches(pattern, content)) {
      detections.push({ category: pattern.category });
    }
  }

  return detections;
}

export function assertNoSecrets(content: string): void {
  const detections = scanForSecrets(content);
  if (detections.length === 0) {
    return;
  }
  throw new SecretDetectedError(detections.map((d) => d.category));
}

function assertStringContent(
  value: unknown,
  fieldName: string,
): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
}
