package domain

import (
	"slices"
	"strings"
	"testing"
)

// Each case mirrors Node scanForSecrets: JavaScript /i folds ASCII letters only and \s includes Unicode spaces.
func TestSecretCategoriesMatchNodePatterns(t *testing.T) {
	cases := []struct {
		name, content string
		want          []string
	}{
		{"aws", "key AKIAIOSFODNN7EXAMPLE here", []string{"aws-access-key"}},
		{"aws needs a word boundary", "xAKIA" + strings.Repeat("B", 16), nil},
		{"github", "ghp_" + strings.Repeat("A", 36), []string{"github-token"}},
		{"anthropic is also an openai shape", "sk-ant-" + strings.Repeat("a", 50), []string{"anthropic-key", "openai-key"}},
		{"openai", "sk-" + strings.Repeat("a", 30), []string{"openai-key"}},
		{"openai too short", "sk-" + strings.Repeat("a", 29), nil},
		{"pem", "-----BEGIN OPENSSH PRIVATE KEY-----", []string{"private-key-block"}},
		{"bearer header ignores ASCII case and allows Unicode spaces", "authorization:\u00a0BEARER\u3000" + strings.Repeat("a", 20), []string{"bearer-token"}},
		{"bearer token characters fold only ASCII", "Authorization: Bearer " + strings.Repeat("\u017f", 20), nil},
		{"jwt", "eyJa.eyJb." + strings.Repeat("c", 20), []string{"jwt"}},
		{"gcp", "AIza" + strings.Repeat("a", 35), []string{"gcp-api-key"}},
		{"gcp needs exactly 35 then a boundary", "AIza" + strings.Repeat("a", 36), nil},
		{"stripe", "sk_live_" + strings.Repeat("a", 24), []string{"stripe-key"}},
		{"slack", "xoxb-0123456789", []string{"slack-token"}},
		{"db connection", "postgres://u:p@db.example", []string{"db-connection-string"}},
		{"db host folds only ASCII", "postgres://u:p@\u212a", nil},
		{"db userinfo stops at Unicode spaces", "x://u\u00a0:p@db", nil},
		{"several in catalog order", "xoxp-0123456789 AKIA" + strings.Repeat("B", 16), []string{"aws-access-key", "slack-token"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := SecretCategories(tc.content); !slices.Equal(got, tc.want) {
				t.Fatalf("SecretCategories(%q) = %v, want %v", tc.content, got, tc.want)
			}
		})
	}
}
