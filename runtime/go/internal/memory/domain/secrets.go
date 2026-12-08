package domain

import "regexp"

// jsSpace is JavaScript's \s; RE2 \s is ASCII only.
const jsSpace = `\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

// secretPatterns ports Node's secret-scrub catalog in order. JavaScript /i without the u flag folds ASCII
// letters only, so case-insensitive parts spell out both cases instead of using RE2's Unicode (?i).
var secretPatterns = []struct {
	category string
	pattern  *regexp.Regexp
}{
	{"aws-access-key", regexp.MustCompile(`\bAKIA[A-Z0-9]{16}\b`)},
	{"github-token", regexp.MustCompile(`\b(?:ghp|ghs|gho|ghu|ghr)_[A-Za-z0-9]{36,}\b`)},
	{"anthropic-key", regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{50,}\b`)},
	{"openai-key", regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{30,}\b`)},
	{"private-key-block", regexp.MustCompile(`-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----`)},
	{"bearer-token", regexp.MustCompile(`[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]:[` + jsSpace + `]*[Bb][Ee][Aa][Rr][Ee][Rr][` + jsSpace + `]+[A-Za-z0-9_.\-+/=]{20,}`)},
	{"jwt", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{20,}\b`)},
	{"gcp-api-key", regexp.MustCompile(`\bAIza[A-Za-z0-9_-]{35}\b`)},
	{"stripe-key", regexp.MustCompile(`\bsk_(?:live|test)_[A-Za-z0-9]{24,}\b`)},
	{"slack-token", regexp.MustCompile(`\bxox[bpoa]-[0-9A-Za-z-]{10,}\b`)},
	{"db-connection-string", regexp.MustCompile(`://[^:@` + jsSpace + `]+:[^@` + jsSpace + `]+@[A-Za-z0-9][A-Za-z0-9_.-]+`)},
}

// SecretCategories returns the credential shapes found in content, in catalog order, never the matched text.
func SecretCategories(content string) []string {
	var categories []string
	for _, entry := range secretPatterns {
		if entry.pattern.MatchString(content) {
			categories = append(categories, entry.category)
		}
	}
	return categories
}
