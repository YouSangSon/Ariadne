package domain

import (
	"encoding/json"
	"math"
	"os"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Each case mirrors Node scanForSecrets: JavaScript /i folds ASCII letters only and \s includes Unicode spaces.
func TestSecretCategoriesMatchNodePatterns(t *testing.T) {
	cases := []struct {
		name, content string
		want          []string
	}{
		{"aws", "key AKIAIOSFODNN7EXAMPLE here", []string{"aws-access-key"}},
		{"aws inside a longer word", "xAKIA" + strings.Repeat("B", 16), []string{"aws-access-key"}},
		{"github", "ghp_" + strings.Repeat("A", 36), []string{"github-token"}},
		{"anthropic is also an openai shape", "sk-ant-" + strings.Repeat("a", 50), []string{"anthropic-key", "openai-key"}},
		{"openai", "sk-" + strings.Repeat("a", 30), []string{"openai-key"}},
		{"openai too short", "sk-" + strings.Repeat("a", 29), nil},
		{"pem", "-----BEGIN OPENSSH PRIVATE KEY-----", []string{"private-key-block"}},
		{"bearer header ignores ASCII case and allows Unicode spaces", "authorization:\u00a0BEARER\u3000" + strings.Repeat("a", 20), []string{"bearer-token"}},
		{"bearer token characters fold only ASCII", "Authorization: Bearer " + strings.Repeat("\u017f", 20), nil},
		{"jwt", "eyJhbGciOiJub25lIn0.eyJb." + strings.Repeat("c", 20), []string{"jwt"}},
		{"gcp", "AIza" + strings.Repeat("a", 35), []string{"gcp-api-key"}},
		{"gcp too short", "AIza" + strings.Repeat("a", 34), nil},
		{"stripe", "sk_live_" + strings.Repeat("a", 24), []string{"stripe-key"}},
		{"slack", "xoxb-0123456789", []string{"slack-token"}},
		{"db connection", "postgres://u:p@db.example", []string{"db-connection-string"}},
		{"db host may be a variable", "postgres://u:p@$DB_HOST", []string{"db-connection-string"}},
		{"db userinfo stops at Unicode spaces", "x://u\u00a0:p@db", nil},
		{"split by a byte order mark", "ghp_" + strings.Repeat("A", 18) + "\ufeff" + strings.Repeat("A", 18), []string{"github-token"}},
		{"split by a joiner", "ghp_" + strings.Repeat("A", 18) + "\u200d" + strings.Repeat("A", 18), []string{"github-token"}},
		{"split by a variation selector", "ghp_" + strings.Repeat("A", 18) + "\ufe0f" + strings.Repeat("A", 18), []string{"github-token"}},
		{"split by a Hangul filler", "ghp_" + strings.Repeat("A", 18) + "\u3164" + strings.Repeat("A", 18), []string{"github-token"}},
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

type secretShapes struct {
	Around  [][2]string
	Secrets []struct {
		Name  string
		Parts []any
	}
	Repeat        []any
	Clean, Marker []string
}

// Every secret filter in the repository runs this contract.
func readShapes(t *testing.T) secretShapes {
	t.Helper()
	data, err := os.ReadFile("../../../../../contracts/core/secret-shapes-v1/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var shapes secretShapes
	if err = json.Unmarshal(data, &shapes); err != nil || len(shapes.Around) == 0 || len(shapes.Secrets) == 0 ||
		len(shapes.Repeat) == 0 || len(shapes.Clean) == 0 || len(shapes.Marker) == 0 {
		t.Fatal(err, shapes)
	}
	return shapes
}

func TestSharedSecretShapes(t *testing.T) {
	shapes := readShapes(t)
	for _, secret := range shapes.Secrets {
		var text strings.Builder
		for _, part := range secret.Parts {
			if value, plain := part.(string); plain {
				text.WriteString(value)
				continue
			}
			pair := part.([]any)
			length := int(pair[1].(float64))
			text.WriteString(strings.Repeat(pair[0].(string), length)[:length])
		}
		for _, place := range shapes.Around {
			if len(SecretCategories(place[0]+text.String()+place[1])) == 0 {
				t.Errorf("stored a secret: %s in %q", secret.Name, place)
			}
		}
	}
	for _, text := range shapes.Clean {
		if got := SecretCategories(text); got != nil {
			t.Errorf("refused ordinary text %q as %v", text, got)
		}
	}
	for _, text := range shapes.Marker {
		if got := SecretCategories(text); !slices.Equal(got, []string{"private-key-block"}) {
			t.Errorf("text %q that names a private key got %v", text, got)
		}
	}
}

func TestRepeatedMarkersTakeLinearTime(t *testing.T) {
	for _, unit := range readShapes(t).Repeat {
		head, tail := "", ""
		if pair, isPair := unit.([]any); isPair {
			head, tail = pair[0].(string), pair[1].(string)
		} else {
			tail = unit.(string)
		}
		repeated := func(size int) string { return head + strings.Repeat(tail, size/len(tail)+1) }
		if times := growth(repeated(16_384), repeated(65_536)); times > 8 {
			t.Errorf("%q: %.1f times slower for four times the text", unit, times)
		}
	}
}

// growth compares the processor time of the fastest runs, which leaves out the ones that other work or a slow core held up.
func growth(short, long string) float64 {
	fastest := [2]time.Duration{math.MaxInt64, math.MaxInt64}
	for round := 1; round <= 10 && (round <= 3 || fastest[1] > 8*fastest[0]); round++ {
		for i, text := range [2]string{short, long} {
			started := cpuTime()
			SecretCategories(text)
			fastest[i] = min(fastest[i], cpuTime()-started)
		}
	}
	return float64(fastest[1]) / float64(fastest[0])
}

func cpuTime() time.Duration {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		panic(err)
	}
	return time.Duration(usage.Utime.Nano() + usage.Stime.Nano())
}
