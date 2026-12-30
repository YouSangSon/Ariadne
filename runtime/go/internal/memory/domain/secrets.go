package domain

import (
	"bytes"
	"encoding/base64"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf16"
)

// jsSpace is JavaScript's \s; RE2 \s is ASCII only.
const jsSpace = `\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

// tokenStart ports Node's START lookbehind. `task-queue` holds no `sk-` key, but one can directly follow an
// escape (`\n`, `\u003d`, `%3D`, `=3D`) or a terminal colour code.
const tokenStart = `(?:^|[^A-Za-z0-9]|\\(?:[nrt]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})|%(?:25){0,2}[0-7][0-9A-Fa-f]|=[2-7][0-9A-F]|` +
	`\[[0-9][0-9;]*m|(?:\x1b|\\u001b)\[[mK])`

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

// A HAR file or a list keeps the name and the value apart: "name":"Authorization","value":"Basic ..."
var authorization = anyCase("authorization") + `[\\"'*\x60]*\s*(?:,?[\\"'\s]{0,60}` + anyCase("value") + `[\\"']*\s*)?[:=,][\\"'*\x60\s]*`

// secretPatterns ports Node's secret-scrub catalog in order. RE2 has no lookaround, so a few expressions are
// spelled differently; contracts/core/secret-shapes-v1/cases.json holds what every secret filter must match.
var secretPatterns = []struct {
	category string
	match    func(string) bool
}{
	{"aws-access-key", expression(`A[KS]IA[A-Z0-9]{16}(?:[^A-Z0-9]|$)`)},
	{"aws-secret-key", func(content string) bool {
		return anyAccepted(content, awsSecretName, func(at []int) bool {
			_, end := awsSecret(content, at[1])
			return end >= 0
		})
	}},
	{"github-token", expression(`gh[opsru]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{20}[\w-]{16}`)},
	{"anthropic-key", expression(tokenStart + `sk-ant-[\w-]{50}`)},
	{"openai-key", expression(tokenStart + `sk-[\w-]{30}`)},
	// A kubeconfig or Kubernetes Secret holds the key file in base64, where `PRIVATE KEY` has three spellings.
	{"private-key-block", expression(`-----(?:BEGIN|END) (?:\w+ )*PRIVATE KEY(?: BLOCK)?-----|LS0tLS1CRUdJTi[A-Za-z0-9+/]{0,20}?(?:BSSVZBVEUgS0V|QUklWQVRFIEtF|UFJJVkFURSBLRV)`)},
	{"bearer-token", bearerToken},
	{"basic-auth", basicAuth},
	{"jwt", jwt},
	{"gcp-api-key", expression(`AIza[\w-]{35}`)},
	{"stripe-key", expression(`[sr]k_(?:live|test)_[A-Za-z0-9]{20}`)},
	{"slack-token", fixedPrefix(`xox[a-eoprs]-[\w%/+=-]{10,}`)},
	{"npm-token", expression(`npm_[A-Za-z0-9]{36}`)},
	{"provider-token", fixedPrefix(providerTokens)},
	// user:password@host in a URL of any scheme.
	{"db-connection-string", urlWithPassword},
}

func expression(text string) func(string) bool { return regexp.MustCompile(spell(text)).MatchString }

func fixedPrefix(text string) func(string) bool {
	regex := regexp.MustCompile(`()(?:` + text + `)`)
	return func(content string) bool {
		return anyAccepted(content, regex, func(at []int) bool { return !isWords(content[at[0]:at[1]]) })
	}
}

// anyAccepted lets accept decide about each candidate of a wide expression. After one that it refuses, the search goes
// on right behind the first group, so a real secret inside it is still found.
func anyAccepted(content string, regex *regexp.Regexp, accept func(at []int) bool) bool {
	for from := 0; ; {
		at := regex.FindStringSubmatchIndex(content[from:])
		if at == nil {
			return false
		}
		for i := range at {
			if at[i] >= 0 {
				at[i] += from
			}
		}
		if accept(at) {
			return true
		}
		from = max(at[0]+1, at[3])
	}
}

// spell writes out JavaScript's \s, inside and outside a character class.
func spell(expression string) string {
	var b strings.Builder
	class := false
	for i := 0; i < len(expression); i++ {
		switch c := expression[i]; {
		case c == '\\' && expression[i+1] == 's' && class:
			b.WriteString(jsSpace)
			i++
		case c == '\\' && expression[i+1] == 's':
			b.WriteString("[" + jsSpace + "]")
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

// anyCase spells out both cases, because RE2's (?i) also folds U+017F and U+212A, which JavaScript's /i does not.
func anyCase(word string) string {
	var b strings.Builder
	for _, letter := range word {
		b.WriteString("[" + strings.ToUpper(string(letter)) + string(letter) + "]")
	}
	return b.String()
}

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
	for i, r := range text {
		if n <= 0 {
			return text[:i]
		}
		n -= utf16.RuneLen(r)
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

// A name is a placeholder. Mixed case with digits may be a password.
const placeholderName = `[A-Za-z_]+|[a-z\d]*_[a-z\d_]*|[A-Z\d]*_[A-Z\d_]*`

var (
	port = regexp.MustCompile(`^(?:\d{1,5}|%d|(?:[$%{(<]+[\w.]*)?(?:[Pp]ort|PORT))[/?,;|)\]}>\\"'\x60]`)
	// `localhost:3000,` holds a port. Any other name may be a user, so its port counts only in an address whose
	// path often holds an `@`, before that path or a closing mark.
	localHost    = regexp.MustCompile(`^(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\d{1,3}(?:\.\d{1,3}){3})$`)
	web          = regexp.MustCompile(`(?:[Hh][Tt][Tt][Pp][Ss]?|[Ww][Ss][Ss]?|[Oo][Cc][Ii]|[Dd][Oo][Cc][Kk][Ee][Rr]|[Ss][Ss][Hh]|[Kk][Aa][Ff][Kk][Aa])$`)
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
		`\[REDACTED[^\]]*\]`, // The mark of a filter.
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
)

// credentials splits the text behind `scheme://user:` into the password and what follows its host. RE2 counts to 512
// slowly, so this counts.
func credentials(text string) (password string, end int) {
	stop := passwordEnd.FindStringIndex(text)
	if stop == nil || stop[0] == 0 || text[stop[0]] != '@' || utf16Length(text[:stop[0]]) > 512 ||
		strings.HasPrefix(text[stop[1]:], "sha256:") {
		return "", -1
	}
	server := host.FindStringIndex(text[stop[1]:])
	if server == nil {
		return "", -1
	}
	return text[:stop[0]], stop[1] + server[1]
}

// utf16Length counts as JavaScript does, so that a limit holds for the same text in both.
func utf16Length(text string) (units int) {
	for _, r := range text {
		units += utf16.RuneLen(r)
	}
	return units
}

var beforePassword = regexp.MustCompile(spell(`(:\\*/\\*/)((?:[^\s:@/\[][^\s:@/]*)?(?:@[\w.-]+)?):`))

func urlWithPassword(content string) bool {
	return anyAccepted(content, beforePassword, func(at []int) bool {
		value, end := credentials(content[at[1]:])
		return end >= 0 && isPassword(content[max(0, at[0]-6):at[0]], content[at[4]:at[5]], value)
	})
}

var (
	bearer           = regexp.MustCompile(spell(`(` + authorization + `|\b|\\[NRTnrt])` + anyCase("bearer") + `\s+([\w.~+/=-]{20,})`))
	lettersAndDigits = regexp.MustCompile(`[A-Za-z0-9]{16,}`)
	basic            = regexp.MustCompile(spell(`(` + authorization + anyCase("basic") + `\s+)([A-Za-z0-9+/]{6,})`))
	jwtParts         = regexp.MustCompile(`([\w-]{9,})\.[\w-]*\.[\w-]{16}`)
)

// With its header any token counts but a placeholder such as `YOUR_ACCESS_TOKEN_HERE`. Without it the value needs two
// digits and 16 letters and digits in a row with a digit among them, which keeps prose such as
// "bearer oauth2-client-credentials-grant" storable.
func bearerToken(content string) bool {
	return anyAccepted(content, bearer, func(at []int) bool {
		value := content[at[4]:at[5]]
		if at[3]-at[2] > 2 {
			return !tokenName.MatchString(value)
		}
		first, last := strings.IndexAny(value, digits), strings.LastIndexAny(value, digits)
		return len(value) >= 24 && first < last && slices.ContainsFunc(lettersAndDigits.FindAllString(value, -1), func(run string) bool {
			return strings.ContainsAny(run, digits)
		})
	})
}

// basicAuth takes only a value that decodes to `user:password`.
func basicAuth(content string) bool {
	return anyAccepted(content, basic, func(at []int) bool {
		return bytes.Contains(decode(base64.RawStdEncoding, content[at[4]:at[5]]), []byte(":"))
	})
}

func jwt(content string) bool {
	return anyAccepted(content, jwtParts, func(at []int) bool { return jwtStart(content[at[2]:at[3]]) >= 0 })
}

// SecretCategories returns the credential shapes found in content, in catalog order, never the matched text.
// An invisible character hides no secret, neither inside it nor between it and a word.
func SecretCategories(content string) []string {
	visible := strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cf, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector) {
			return -1
		}
		return r
	}, content)
	var categories []string
	for _, entry := range secretPatterns {
		if entry.match(visible) || visible != content && entry.match(content) {
			categories = append(categories, entry.category)
		}
	}
	return categories
}
