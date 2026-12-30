package domain

import (
	"strings"
	"testing"

	"ariadne/runtime/internal/memory/domain/jsvalue"
)

func TestWithoutInvisibleKeepsIdentifiersAndJoiners(t *testing.T) {
	for _, test := range []struct{ input, want string }{
		{`"a\u200bb\u2060c\u202ed\u2066e\u061cf\u200eg\udb40\udc41h"`, `"abcdefgh"`},
		{`{"tags":["x\u200b",{"note":"\u200fy"}],"n":1}`, `{"tags":["x",{"note":"y"}],"n":1}`},
		{`{"projectKey":"p\u200b","deep":{"scopeId":"s\u200b"}}`, "{\"projectKey\":\"p\u200b\",\"deep\":{\"scopeId\":\"s\u200b\"}}"},
		{`"\u200c\u200d\ufe0f"`, "\"\u200c\u200d\ufe0f\""},
		{`"notes\u200bsk-ant-` + strings.Repeat("a", 40) + `"`, `"notes sk-ant-` + strings.Repeat("a", 40) + `"`},
	} {
		value, err := jsvalue.Parse([]byte(test.input))
		if err != nil {
			t.Fatal(err)
		}
		before := string(jsvalue.Stringify(value))
		visible, changed := WithoutInvisible(value)
		if got := string(jsvalue.Stringify(visible)); got != test.want || changed != (before != test.want) {
			t.Errorf("%s: got %q changed %v, want %q", test.input, got, changed, test.want)
		}
	}
}

// The header is Node's /^bearer +\S/i, and a 401 without OAuth still names a parameter.
func TestChallengeReportsOnlyASentTokenAsInvalid(t *testing.T) {
	const realm, invalid = `Bearer realm="akasha"`, `Bearer error="invalid_token", realm="akasha"`
	for authorization, want := range map[string]string{
		"": realm, "Bearer": realm, "Bearer ": realm, "Basic abc": realm, "Bearerx y": realm, "Bearer \u00a0": realm,
		"Bearer x": invalid, "bEARER   x y": invalid,
	} {
		if got := (*ProtectedResource)(nil).Challenge(authorization); got != want {
			t.Errorf("Authorization %q: got %s, want %s", authorization, got, want)
		}
	}
}
