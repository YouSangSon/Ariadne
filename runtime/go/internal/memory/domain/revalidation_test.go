package domain

import (
	"strings"
	"testing"

	"ariadne/runtime/internal/memory/domain/jsvalue"
)

// Each case mirrors Node validateMemoryRevalidation, which runs after the zod schema on the parsed value.
func TestValidateRevalidationMatchesNodePolicy(t *testing.T) {
	digest := strings.Repeat("a", 64)
	recheck := `"recheck":{"method":"m","trigger":"t","boundContentDigest":"` + digest + `"}`
	observations := func(count int, ref string) string {
		rows := make([]string, count)
		for index := range rows {
			rows[index] = `{"ref":"` + ref + `","digest":"` + digest + `"}`
		}
		return `"sourceObservations":[` + strings.Join(rows, ",") + `]`
	}
	cases := []struct {
		name, input string
		valid       bool
	}{
		{"minimal", `{"schemaVersion":1,` + recheck + `}`, true},
		{"all entries", `{"schemaVersion":1,` + recheck + `,"sourceObservations":[{"ref":"r","digest":"` + digest + `"}],"dependencies":[{"memoryId":1,"contentDigest":"` + digest + `"}],"derivatives":[{"kind":"wiki","owner":"o","ref":"r","digest":"` + digest + `"}]}`, true},
		{"not an object", `[]`, false},
		{"unknown field", `{"schemaVersion":1,` + recheck + `,"x":1}`, false},
		{"version", `{"schemaVersion":2,` + recheck + `}`, false},
		{"method must contain non-space text", `{"schemaVersion":1,"recheck":{"method":"　","trigger":"t","boundContentDigest":"` + digest + `"}}`, false},
		{"trigger counts UTF-16 units", `{"schemaVersion":1,"recheck":{"method":"m","trigger":"` + strings.Repeat("😀", 513) + `","boundContentDigest":"` + digest + `"}}`, false},
		{"trigger at the unit limit", `{"schemaVersion":1,"recheck":{"method":"m","trigger":"` + strings.Repeat("😀", 512) + `","boundContentDigest":"` + digest + `"}}`, true},
		{"secret", `{"schemaVersion":1,"recheck":{"method":"xoxb-0123456789","trigger":"t","boundContentDigest":"` + digest + `"}}`, false},
		{"digest", `{"schemaVersion":1,"recheck":{"method":"m","trigger":"t","boundContentDigest":"` + strings.ToUpper(digest) + `"}}`, false},
		{"65 entries", `{"schemaVersion":1,` + recheck + `,` + observations(65, "r") + `}`, false},
		{"dependency id", `{"schemaVersion":1,` + recheck + `,"dependencies":[{"memoryId":9007199254740992,"contentDigest":"` + digest + `"}]}`, false},
		{"derivative kind", `{"schemaVersion":1,` + recheck + `,"derivatives":[{"kind":"page","owner":"o","ref":"r","digest":"` + digest + `"}]}`, false},
		{"serialized size limit", `{"schemaVersion":1,` + recheck + `,` + observations(29, strings.Repeat("r", 1000)) + `}`, true},
		{"serialized size counts escapes", `{"schemaVersion":1,` + recheck + `,` + observations(29, strings.Repeat(`\"`, 1000)) + `}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			value, err := jsvalue.Parse([]byte(tc.input))
			if err != nil {
				t.Fatal(err)
			}
			if err := ValidateRevalidation(value); (err == nil) != tc.valid {
				t.Fatalf("ValidateRevalidation error = %v, want valid %v", err, tc.valid)
			}
		})
	}
}
