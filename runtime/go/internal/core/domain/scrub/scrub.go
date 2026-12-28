// Package scrub owns the ordered secret redaction policy shared with lib/scrub.mjs.
package scrub

import (
	"bytes"
	"encoding/base64"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

type Result struct {
	Text       []uint16
	Detections []string
}
type pattern struct {
	category string
	replace  func(string) string
}

const whitespace = `\x09-\x0d\x20\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

func token(category string) string {
	return "[REDACTED_" + strings.ToUpper(strings.ReplaceAll(category, "-", "_")) + "]"
}

// spell writes out JavaScript's \s, inside and outside a character class; RE2's \s is ASCII only.
func spell(expression string) string {
	var b strings.Builder
	class := false
	for i := 0; i < len(expression); i++ {
		switch c := expression[i]; {
		case c == '\\' && expression[i+1] == 's' && class:
			b.WriteString(whitespace)
			i++
		case c == '\\' && expression[i+1] == 's':
			b.WriteString("[" + whitespace + "]")
			i++
		case c == '\\':
			b.WriteString(expression[i : i+2])
			i++
		default:
			if c == '[' || c == ']' {
				class = c == '['
			}
			b.WriteByte(c)
		}
	}
	return b.String()
}

func compile(category, expression, replacement string) pattern {
	regex := regexp.MustCompile(spell(expression))
	return pattern{category, func(text string) string { return regex.ReplaceAllString(text, replacement) }}
}

// starting ports Node's START lookbehind: RE2 has none, so the text before a key is captured and put back.
// `task-queue` holds no `sk-` key, but one can directly follow an escape (`\n`, `\u003d`, `%3D`, `=3D`) or a
// terminal colour code.
func starting(category, expression string) pattern {
	return compile(category, `(^|[^A-Za-z0-9]|\\(?:[nrt]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})|%(?:25){0,2}[0-7][0-9A-Fa-f]|=[2-7][0-9A-F]|`+
		`\[[0-9][0-9;]*m|(?:\x1b|\\u001b)\[[mK])`+expression, "${1}"+token(category))
}

// finding lets find decide about each candidate of a wide expression: it returns the part to replace, or an end of -1
// when the match is not a secret. Then the search goes on right behind the first group, so a real secret inside it is
// still found.
func finding(category string, regex *regexp.Regexp, find func(text string, at []int) (start, end int)) pattern {
	return pattern{category, func(text string) string {
		var out strings.Builder
		copied, from := 0, 0
		for {
			at := regex.FindStringSubmatchIndex(text[from:])
			if at == nil {
				out.WriteString(text[copied:])
				return out.String()
			}
			for i := range at {
				if at[i] >= 0 {
					at[i] += from
				}
			}
			start, end := find(text, at)
			if end < 0 {
				from = max(at[0]+1, at[3])
				continue
			}
			out.WriteString(text[copied:start] + token(category))
			copied, from = end, end
		}
	}}
}

// anyCase spells out both cases, because RE2's (?i) also folds U+017F and U+212A, which JavaScript's /i does not.
func anyCase(word string) string {
	var b strings.Builder
	for _, letter := range word {
		b.WriteString("[" + strings.ToUpper(string(letter)) + string(letter) + "]")
	}
	return b.String()
}

// Fixed prefixes that only credentials use.
var providerTokens = strings.Join([]string{
	`gl(?:pat|rt|dt|ptt|ft|ffct|cbt|imt|oas|soat)-[\w.-]{20,}`, // GitLab
	`glagent-[\w-]{50,}`,
	`pypi-AgE[\w-]{50,}`,
	`hf_[A-Za-z0-9]{34}`,       // Hugging Face
	`hv[sbr]\.[\w-]{24,}`,      // Vault
	`dapi[a-f0-9]{32}`,         // Databricks
	`do[opr]_v1_[a-f0-9]{64}`,  // DigitalOcean
	`SG\.[\w-]{22}\.[\w-]{43}`, // SendGrid
	`ATATT3[\w=-]{60,}`,        // Atlassian
	`GOCSPX-[\w-]{20,}`,        // Google OAuth
	`xapp-\d-[\w-]{20,}`,       // Slack app
	`hooks\.slack\.com\\?/(?:services|workflows|triggers)\\?/(?:[\w+/]|\\/){40,}`,
	`[\w~.]{3}\dQ~[\w~.-]{31,34}`,                                        // Azure client secret
	`(?:Account|SharedAccess)Key=(?:[A-Za-z0-9+/]|\\[/u]){43,200}={1,2}`, // Azure Storage, Service Bus
	`glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}`,                                // Grafana
	`lin_api_[A-Za-z0-9]{40}`,                                            // Linear
	`ntn_\d{11}[A-Za-z0-9]{35}`,                                          // Notion
	`pplx-[A-Za-z0-9]{48}`,                                               // Perplexity
	`shp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}`,                                 // Shopify
	`[A-Za-z0-9]{14}\.atlasv1\.[\w=-]{60,}`,                              // Terraform Cloud
	`ya29\.[\w.-]{20,}`,                                                  // Google OAuth access token
	`gsk_[A-Za-z0-9]{52}`,                                                // Groq
	`xai-\w{80}`,
	`dckr_[po]at_[\w-]{27,}`,         // Docker Hub
	`whsec_[A-Za-z0-9+/]{24,}={0,2}`, // Webhook signing
	`tskey-[a-z]+-\w+-\w{16,}`,       // Tailscale
	`AGE-SECRET-KEY-1[A-Z0-9]{58}`,
}, "|")

var tokenWords = regexp.MustCompile(`^(?:gl[a-z]+-|hv[sbr]\.|whsec_|xox[a-z]-)[A-Z]?[a-z]{2,}(?:(?:[_.-][A-Z]?|[A-Z])[a-z]{2,})*[_.-]*$`)

// isWords tells a name or a placeholder, which has only words behind its fixed prefix: hvs.getConfiguration,
// xoxb-your-bot-token. A missing digit does not, because some real tokens hold none.
func isWords(found string) bool { return len(found) <= 100 && tokenWords.MatchString(found) }

// awsValue takes an escaped `/`, `+` or `=` as one character of the value. Other escapes, such as `\n`, end it.
const awsValue = `(?:[A-Za-z0-9/+]|\\/|\\u00(?:2[BbFf]|3[Dd]))`

var (
	awsSecretName = regexp.MustCompile(spell(`(` + anyCase("secret") + `[\s_-]?` + anyCase("access") + `[\s_-]?` + anyCase("key") + `)`))
	awsAssigned   = regexp.MustCompile(spell(`^([\\"'*\x60]*(?:\s*\[[^\]\s]{0,24}\])?(?:[\\"',\s]{0,60}(?:value|Value|VALUE)[\\"']*)?(?:\s*(?::=|=>|[=:|])|>)[\\"'*\x60\s]*)(` + awsValue + `+={0,2})`))
	awsRun        = regexp.MustCompile(`(` + awsValue + `+)|\\(?:u[\dA-Fa-f]{4}|[^\n\r\x{2028}\x{2029}])`)
	awsEscape     = regexp.MustCompile(`\\(?:u....|/)`)
	awsLetters    = regexp.MustCompile(`^[A-Za-z/+]{40}$`)
	// `(` or `.name` behind a value that is short or made of words makes a function or variable name, a part of only
	// letters or digits a path.
	nameGoesOn = regexp.MustCompile(`^(?:[(_-]|\.\w)`)
	words      = regexp.MustCompile(`^[A-Z\d/]*(?:[a-z]{2,}[A-Z\d/]+)*(?:[a-z]{2,})?$`)
	pathPart   = regexp.MustCompile(`(?:^|/)(?:[a-z]{4,}|\d{4,})/|/(?:[a-z]{4,}|\d{4,})$`)
)

const (
	digits  = "0123456789"
	lower   = "abcdefghijklmnopqrstuvwxyz"
	capital = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
)

func isName(value, behind string) bool {
	return nameGoesOn.MatchString(behind) && (len(value) < 40 || words.MatchString(value))
}

// awsSecret finds the secret key behind its name. A value assigned to the name counts from 24 characters. Further
// away, as in `os.environ["..."] = "..."`, only the 40 characters that AWS uses count.
func awsSecret(text string, from int) (start, end int) {
	rest := firstUnits(text[from:], 700)
	if at := awsAssigned.FindStringSubmatchIndex(rest); at != nil {
		value := rest[at[4]:at[5]]
		letters := awsLetters.MatchString(value)
		if (len(value) >= 24 && strings.ContainsAny(value, digits) || letters) && !pathPart.MatchString(value) && !isName(value, rest[at[1]:]) {
			return from + at[4], from + at[1]
		}
	}
	for _, at := range awsRun.FindAllStringSubmatchIndex(firstUnits(rest, 260), -1) {
		if at[0] > len(firstUnits(rest, 160)) {
			break
		}
		if at[2] < 0 {
			continue
		}
		value := rest[at[2]:at[3]]
		if len(awsEscape.ReplaceAllString(value, "/")) == 40 && strings.ContainsAny(value, lower) && strings.ContainsAny(value, capital) &&
			strings.ContainsAny(value, digits) && !isName(value, rest[at[1]:]) {
			return from + at[0], from + at[1]
		}
	}
	return 0, -1
}

// firstUnits returns the first n UTF-16 units, which is how JavaScript counts.
func firstUnits(text string, n int) string {
	for i := range text {
		if n == 0 {
			return text[:i]
		}
		n--
	}
	return text
}

var (
	jsonObject = regexp.MustCompile(`^\{[ \t\r\n]*"[\w#+./:-]+"[ \t\r\n]*:`)
	jwtPrefix  = regexp.MustCompile(`ey[AJ]|ew[ok0]`)
)

// jwtStart finds where a token starts in a run of its characters, or -1. Names such as `keyJson.data.x` hold `eyJ`
// too, but a token decodes to `{"key":`, with or without white space after the brace.
func jwtStart(run string) int {
	for at := 0; ; at++ {
		next := jwtPrefix.FindStringIndex(run[at:])
		if next == nil {
			return -1
		}
		at += next[0]
		if jsonObject.Match(decode(base64.RawURLEncoding, run[at:min(len(run), at+88)])) {
			return at
		}
	}
}

// decode ignores an incomplete end, as Buffer.from does.
func decode(encoding *base64.Encoding, text string) []byte {
	text = strings.TrimRight(text, "=")
	if len(text)%4 == 1 {
		text = text[:len(text)-1]
	}
	decoded, _ := encoding.DecodeString(text)
	return decoded
}

// tokenName takes a placeholder such as `YOUR_ACCESS_TOKEN_HERE` and a name such as `OAuth2AuthenticationToken`.
var tokenName = regexp.MustCompile(`^(?:[A-Z]+(?:_[A-Z]+)+|[A-Z]+[a-z]*\d?(?:[A-Z][a-z]{2,})+)$`)

// A HAR file or a list keeps the name and the value apart: "name":"Authorization","value":"Basic ..."
var authorization = anyCase("authorization") + `[\\"'*\x60]*\s*(?:,?[\\"'\s]{0,60}` + anyCase("value") + `[\\"']*\s*)?[:=,][\\"'*\x60\s]*`

// A name is a placeholder. Mixed case with digits may be a password.
const placeholderName = `[A-Za-z_]+|[a-z\d]*_[a-z\d_]*|[A-Z\d]*_[A-Z\d_]*`

var (
	port = regexp.MustCompile(`^(?:\d{1,5}|%d|(?:[$%{(<]+[\w.]*)?(?:[Pp]ort|PORT))[/?,;|)\]}>\\"'\x60]`)
	// `localhost:3000,` holds a port. Any other name may be a user, so its port counts only in an address whose
	// path often holds an `@`, before that path or a closing mark.
	localHost    = regexp.MustCompile(`^(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\d{1,3}(?:\.\d{1,3}){3})$`)
	web          = regexp.MustCompile(`(?:[Hh][Tt][Tt][Pp][Ss]?|[Ww][Ss][Ss]?|[Oo][Cc][Ii]|[Dd][Oo][Cc][Kk][Ee][Rr]|[Ss][Ss][Hh]|[Kk][Aa][Ff][Kk][Aa]):\\*/\\*/$`)
	portAndQuery = regexp.MustCompile(`^\d{1,5}/[\w.-]*\?[\w.-]+=`) // `3306/app?owner=a`
	// One string was closed and the next one began, so the `@` belongs to a mail address in that one.
	nextString  = regexp.MustCompile(`["'\x60](?:[,;:}\])>]|\\[nrt])[^"'\x60]*["'\x60]|mailto:`)
	placeholder = regexp.MustCompile(`^["'\x60]{0,2}(?:` + strings.Join([]string{
		`<[A-Za-z_\x{80}-\x{10ffff}-]*>`,                   // <password>
		`[$#%]\{[^{}]*\}`,                                  // ${DB_PASSWORD}, #{password}
		`\$?\{\{[^{}"'\x60]*\}\}`,                          // {{password}}
		`\{(?:\d{0,2}|[^{}\d]*|` + placeholderName + `)\}`, // {password}, {0}
		`\$\([^()]*\)`,                                     // $(DB_PASSWORD)
		`\$(?:env:)?(?:\d|` + placeholderName + `)`,        // $DB_PASSWORD, $2
		`%(?:\d+\$|\[\d+\]|\(\w+\))?[A-Za-z]|%[A-Za-z_]+%`, // %s, %1$s, %(password)s, %DB_PASSWORD%
		`\*+|\.{3,}|\x{2026}|x{2,}|X{2,}`,
		`\[REDACTED[^\]]*\]`, // The mark of an earlier pattern or another filter.
		// The last branch is a string joined in code: "postgres://app:"+password+"@db"
	}, "|") + `)["'\x60]{0,2}$|^["'\x60][+.&|].*[+.&|]["'\x60]$`)
	// A default is a literal password: ${DB_PASSWORD:-hunter2}, ${db.password:hunter2}, ${process.env.PW||'hunter2'}
	defaultValue = regexp.MustCompile(`^["'\x60]{0,2}[$#%]\{(?:(?:[\w.-]+:[-=]|[A-Z\d_]+[-=])[^$}]|(?:[\w.-]{4,}|[Pp][Ww][Dd]?):[^$}?+=-]|[^}]*(?:\|\||\?\?)["'\x60])`)
)

func isPort(address, host, text string) bool {
	end := port.FindStringIndex(text)
	// In `ssh://git@host:22` and `ssh://git@host:team/app.git@v1` the host stands before the colon.
	if strings.Contains(host, "@") && (end != nil || strings.Contains(text, "/")) {
		return true
	}
	return end != nil && (localHost.MatchString(host) || portAndQuery.MatchString(text) || web.MatchString(address) && !strings.ContainsRune(",;|", rune(text[end[1]-1])))
}

func isPassword(address, user, value string) bool {
	password := value
	if variable := strings.LastIndex(user, "${"); variable > strings.LastIndex(user, "}") {
		// The first colon of `${DB_USER:-app}:password` belongs to the variable.
		if end := strings.IndexByte(value, '}') + 1; strings.HasPrefix(value[end:], ":") {
			password = value[end+1:]
		} else {
			password = user[variable:] + ":" + value
		}
	}
	if password == "" || isPort(address, user, password) || nextString.MatchString(user+":"+value) {
		return false
	}
	return !placeholder.MatchString(password) || defaultValue.MatchString(password)
}

var (
	// A password does not go on past the next `://`, which keeps repeated URLs linear.
	passwordEnd = regexp.MustCompile(spell(`[\s@]|:\\*/\\*/`))
	host        = regexp.MustCompile(spell(`^[^\s/]+`))
	// The scheme of a URL that follows a host without a space, as in a JSON array.
	nextScheme = regexp.MustCompile(`[A-Za-z][A-Za-z0-9+.-]{0,30}:\\*$`)
	slashes    = regexp.MustCompile(`^/\\*/`)
)

// credentials splits the text behind `scheme://user:` into the password and what follows its host. RE2 counts to 512
// slowly, so this counts.
func credentials(text string) (password string, end int) {
	stop := passwordEnd.FindStringIndex(text)
	if stop == nil || stop[0] == 0 || text[stop[0]] != '@' || utf8.RuneCountInString(text[:stop[0]]) > 512 ||
		strings.HasPrefix(text[stop[1]:], "sha256:") {
		return "", -1
	}
	server := host.FindStringIndex(text[stop[1]:])
	if server == nil {
		return "", -1
	}
	end = stop[1] + server[1]
	_, first := utf8.DecodeRuneInString(text[stop[1]:])
	if next := nextScheme.FindStringIndex(text[stop[1]+first : end]); next != nil && slashes.MatchString(text[end:]) {
		end = stop[1] + first + next[0]
	}
	return text[:stop[0]], end
}

// urlWithPassword keeps an escape such as `\n` before the scheme.
func urlWithPassword(category, scheme string) pattern {
	regex := regexp.MustCompile(spell(`((\\(?:u[\dA-Fa-f]{4}|x[\dA-Fa-f]{2}|[a-z]))?` + scheme + `:\\*/\\*/)((?:[^\s:@/\[][^\s:@/]*)?(?:@[\w.-]+)?):`))
	return finding(category, regex, func(text string, at []int) (int, int) {
		value, end := credentials(text[at[1]:])
		if end < 0 || !isPassword(text[at[2]:at[3]], text[at[6]:at[7]], value) {
			return 0, -1
		}
		return max(at[0], at[5]), at[1] + end
	})
}

func fixedPrefix(category, expression string) pattern {
	return finding(category, regexp.MustCompile(`()(?:`+expression+`)`), func(text string, at []int) (int, int) {
		if isWords(text[at[0]:at[1]]) {
			return 0, -1
		}
		return at[0], at[1]
	})
}

// contracts/core/secret-shapes-v1/cases.json holds the shapes every secret filter must catch or leave alone.
var patterns = []pattern{
	starting("anthropic-key", `sk-ant-[\w-]{20,}`),
	starting("openai-key", `sk-[\w-]{20,}`),
	compile("stripe-key", `[sr]k_(?:live|test)_[A-Za-z0-9]{20,}`, token("stripe-key")),
	// The JWT pattern below takes `ghs_<app id>_<JWT>`, the form in use since October 2026, with its signature.
	compile("github-token", `(?:gh[opsru]|github_pat)_[A-Za-z0-9]{20}[\w-]*`, token("github-token")),
	fixedPrefix("slack-token", `xox[a-eoprs]-[\w%/+=-]{10,}`),
	// A secret key right after the id, as in the console's CSV file or an s3fs password file, goes with it.
	finding("aws-access-key", regexp.MustCompile(spell(`(A[KS]IA[0-9A-Z]{16})([0-9A-Z]?)(?:[\\"'\s,:;|]{1,6}[A-Za-z0-9/+]{40,})?`)), func(_ string, at []int) (int, int) {
		if at[4] < at[5] {
			return 0, -1
		}
		return at[0], at[1]
	}),
	finding("aws-secret-key", awsSecretName, func(text string, at []int) (int, int) { return awsSecret(text, at[1]) }),
	compile("gcp-api-key", `AIza[\w-]{35}`, token("gcp-api-key")),
	compile("npm-token", `npm_[A-Za-z0-9]{36}`, token("npm-token")),
	fixedPrefix("provider-token", providerTokens),
	finding("jwt", regexp.MustCompile(`([\w-]{9,})\.[\w-]*\.[\w-]+(?:\.[\w-]+){0,2}`), func(text string, at []int) (int, int) {
		start := jwtStart(text[at[2]:at[3]])
		if start < 0 {
			return 0, -1
		}
		return at[0] + start, at[1]
	}),
	// 20 characters behind the header name, 24 without it.
	finding("bearer-token", regexp.MustCompile(spell(`((?:`+authorization+`)?`+anyCase("bearer")+`\s+)([A-Za-z0-9._~+/=-]{20,})`)), func(text string, at []int) (int, int) {
		if tokenName.MatchString(text[at[4]:at[5]]) || at[5]-at[4] < 24 && !strings.ContainsRune("Aa", rune(text[at[0]])) {
			return 0, -1
		}
		return at[4], at[1]
	}),
	// Only a value that decodes to `user:password`.
	finding("basic-auth", regexp.MustCompile(spell(`(`+authorization+anyCase("basic")+`\s+)([A-Za-z0-9+/]{6,}={0,2})`)), func(text string, at []int) (int, int) {
		if !bytes.Contains(decode(base64.RawStdEncoding, text[at[4]:at[5]]), []byte(":")) {
			return 0, -1
		}
		return at[4], at[1]
	}),
	urlWithPassword("db-url", `(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?)`),
	urlWithPassword("url-credentials", `[A-Za-z][A-Za-z0-9+.-]{0,30}`),
	{"private-key", replacePrivateKeys},
	finding("private-key", regexp.MustCompile(`(-----END `+keyLabel+`)`), func(text string, at []int) (int, int) {
		if start := orphanKeyStart(text, at[0]); start < at[0] {
			return start, at[1]
		}
		return 0, -1
	}),
	// A kubeconfig or Kubernetes Secret holds the whole key file in base64. `PRIVATE KEY` has three spellings there.
	compile("private-key", `LS0tLS1CRUdJTi[A-Za-z0-9+/]{0,20}?(?:BSSVZBVEUgS0V|QUklWQVRFIEtF|UFJJVkFURSBLRV)[A-Za-z0-9+/]*={0,2}`, token("private-key")),
}

const keyLabel = `(?:\w+ )*PRIVATE KEY(?: BLOCK)?-----`

var (
	keyBegin = regexp.MustCompile(`-----BEGIN ` + keyLabel)
	keyNext  = regexp.MustCompile(`^-----BEGIN ` + keyLabel)
	keyEnd   = regexp.MustCompile(`-----END ` + keyLabel)
	keyLines = regexp.MustCompile(`^(?s:.{0,200}?)[A-Za-z0-9+/=]{60,}(?:(?s:.{0,80}?)[A-Za-z0-9+/=]{60,})*(?:(?s:.{0,12}?)[A-Za-z0-9+/=]{16,})?`)
)

// replacePrivateKeys removes each key up to its END line or the next key. When the text was cut before both, it
// removes the long base64 lines that follow. A line that only names a key stays.
func replacePrivateKeys(text string) string {
	var out strings.Builder
	for {
		begin := keyBegin.FindStringIndex(text)
		if begin == nil {
			out.WriteString(text)
			return out.String()
		}
		body := text[begin[1]:]
		own, next := body, strings.Index(body, "-----BEGIN ")
		if next >= 0 {
			own = body[:next+len("-----")] // The dashes may also close this key.
		}
		end := keyEnd.FindStringIndex(own)
		if end == nil && next >= 0 && keyNext.MatchString(body[next:]) {
			end = []int{0, next}
		}
		if end == nil {
			end = keyLines.FindStringIndex(body)
		}
		if end == nil {
			out.WriteString(text[:begin[1]])
			text = body
			continue
		}
		out.WriteString(text[:begin[0]] + token("private-key"))
		text = body[end[1]:]
	}
}

// orphanKeyStart is for a key that lost its first lines: it goes back from the END line over base64 lines of 40
// characters or more. Quotes, line numbers or a log prefix may stand between them, and a short last line before the END
// line, so the first step reaches further. Its line needs both cases and a digit, which a path or a name rarely has.
func orphanKeyStart(text string, end int) int {
	start, reach := end, 240
	for at := end; at > 0 && reach > 0 && !strings.HasSuffix(text[:at], "-----"); {
		last := at
		for at > 0 && isKeyCharacter(text[at-1]) {
			at--
		}
		line := text[at:last]
		reach -= len(line)
		if line == "" {
			_, size := utf8.DecodeLastRuneInString(text[:at])
			at -= size
			reach--
		} else if len(line) >= 40 && (start != end || strings.ContainsAny(line, lower) && strings.ContainsAny(line, capital) && strings.ContainsAny(line, digits)) {
			start, reach = at, 80
			// The `n` of an escaped line break is not part of the key.
			if strings.HasSuffix(text[:at], `\`) && (line[0] == 'n' || line[0] == 'r') {
				start, reach = at+1, 79
			}
		}
	}
	return start
}

func isKeyCharacter(c byte) bool {
	return 'A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '+' || c == '/'
}

// Each surrogate unit maps injectively into a private scalar; all other units keep
// their regex properties. JS non-u regexes then consume exactly one UTF-16 unit.
func bridge(units []uint16) string {
	var b strings.Builder
	for _, u := range units {
		r := rune(u)
		if u >= 0xd800 && u <= 0xdfff {
			r = 0x10000 + r - 0xd800
		}
		b.WriteRune(r)
	}
	return b.String()
}
func unbridge(s string) []uint16 {
	out := []uint16{}
	for _, r := range s {
		if r >= 0x10000 && r <= 0x107ff {
			r = r - 0x10000 + 0xd800
		}
		out = append(out, uint16(r))
	}
	return out
}
func Scrub(input []uint16) Result {
	text := bridge(input)
	detections := []string{}
	for _, p := range patterns {
		replaced := p.replace(text)
		if replaced == text {
			continue
		}
		text = replaced
		if !slices.Contains(detections, p.category) {
			detections = append(detections, p.category)
		}
	}
	return Result{unbridge(text), detections}
}
func Detect(input []uint16) []string { return Scrub(input).Detections }
