export const secretPatterns: Array<[RegExp, string]> = [
  [/sk-[A-Za-z0-9_-]{20,}/g, '[REDACTED_OPENAI_KEY]'],
  // Stripe live and test keys use underscores. Match before any other
  // pattern so sk_live_ / sk_test_ are caught even when surrounded by quotes.
  [/sk_(?:live|test)_[A-Za-z0-9]{20,}/g, '[REDACTED_STRIPE_KEY]'],
  [/rk_(?:live|test)_[A-Za-z0-9]{20,}/g, '[REDACTED_STRIPE_KEY]'],
  [/gh[opsru]_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/xox[baprs]-[A-Za-z0-9-]{20,}/g, '[REDACTED_SLACK_TOKEN]'],
  [/AKIA[0-9A-Z]{16}/g, '[REDACTED_AWS_ACCESS_KEY]'],
  // Shell, ini, JSON, JSON-escaped, camel case and XML spellings, with or without quotes.
  [/(?:aws_?)?secret_?access_?key[\\"']*\s*[=:>]\s*[\\"']*[A-Za-z0-9/+=]{32,}/gi, 'AWS_SECRET_ACCESS_KEY=[REDACTED_AWS_SECRET_ACCESS_KEY]'],
  // Google API keys (39 chars total: AIzaSy + 33 char-class).
  [/AIza[0-9A-Za-z_-]{35}/g, '[REDACTED_GOOGLE_API_KEY]'],
  // npm tokens (npm_ + 36 alnum).
  [/npm_[A-Za-z0-9]{36}/g, '[REDACTED_NPM_TOKEN]'],
  // Bare JWTs (three base64url-ish segments separated by dots). Match
  // before the Bearer pattern so a header-less JWT is still caught.
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]'],
  [/Bearer\s+[A-Za-z0-9._~+/=-]{24,}/g, 'Bearer [REDACTED_BEARER_TOKEN]'],
  // Database connection strings with embedded credentials. Covers postgres,
  // postgresql, mysql, mongodb, mongodb+srv, redis, amqp protocols.
  [
    /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:@/]+:[^\s@/]+@[^\s/]+/g,
    '[REDACTED_DB_URL]'
  ],
  // A block also ends where the next one begins, which keeps repeated headers without an END linear.
  [/-----BEGIN (?:\w+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:\w+ )*PRIVATE KEY(?: BLOCK)?-----|(?=-----BEGIN (?:\w+ )*PRIVATE KEY))/g, '[REDACTED_PRIVATE_KEY]']
];

export function redactSecretPatterns(input: string): string {
  let output = input;
  for (const [pattern, replacement] of secretPatterns) {
    output = output.replace(pattern, replacement);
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