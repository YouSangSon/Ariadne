package jsvalue

import (
	"math"
	"strings"
	"testing"
)

func TestParseFollowsJSONParse(t *testing.T) {
	cases := []struct {
		name, input, want string
	}{
		{"array index keys come first in ascending order", `{"b":1,"10":2,"a":3,"2":4,"01":5,"4294967295":6,"4294967294":7}`, `{"2":4,"10":2,"4294967294":7,"b":1,"a":3,"01":5,"4294967295":6}`},
		{"a duplicate key keeps its first position and last value", `{"a":1,"b":2,"a":3}`, `{"a":3,"b":2}`},
		{"descending and repeated index keys still sort", `{"3":1,"b":2,"1":3,"3":4,"a":5,"2":6}`, `{"1":3,"2":6,"3":4,"b":2,"a":5}`},
		{"numbers keep their JavaScript value", `[1e2,2.0,-0,0.1,1e21,1e-7,9007199254740993,123456789012345680000,5e-324]`, `[100,2,0,0.1,1e+21,1e-7,9007199254740992,123456789012345680000,5e-324]`},
		{"overflow becomes infinity which stringifies as null", `[1e400,-1e400,1e-400]`, `[null,null,0]`},
		{"escapes decode and lone surrogates become replacement characters", `"\u0041\ud83d\ude00\ud800\/\b"`, "\"A😀\uFFFD/\\b\""},
		{"whitespace between tokens", " \t\r\n{ \"a\" : [ 1 , true , null ] } \n", `{"a":[1,true,null]}`},
		{"proto is an ordinary key", `{"__proto__":{"x":1}}`, `{"__proto__":{"x":1}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			value, err := Parse([]byte(tc.input))
			if err != nil {
				t.Fatal(err)
			}
			if got := string(Stringify(value)); got != tc.want {
				t.Fatalf("Stringify(Parse) = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestParseRejectsWhatJSONParseRejects(t *testing.T) {
	for _, input := range []string{"", " ", "\ufeff{}", "{", "[1,]", "{\"a\":1,}", "01", "1.", ".5", "+1", "NaN", "Infinity", "\"\t\"", "'x'", "\"\\x\"", "\"\\u12\"", "\"\\u+123\"", "\"\\u_123\"", "\"\\u0x12\"", "[1] 2", "\u00a0{}", "tru", "nul"} {
		if _, err := Parse([]byte(input)); err == nil {
			t.Errorf("Parse(%q) succeeded, want a syntax error", input)
		}
	}
}

func TestStringifyMatchesJavaScript(t *testing.T) {
	object := NewObject()
	object.Set("text", "<>&\u2028\u2029é😀\u007f\x00\x1f\"\\\b\f\n\r\t")
	object.Set("numbers", []Value{math.Copysign(0, -1), 1e21, 1e-7, 1.7976931348623157e308, 5e-324, -0.5, math.NaN(), 123456789012345680000.0, 0.000001})
	object.Set("empty", []Value{NewObject(), []Value{}})
	want := `{"text":"<>&` + "\u2028\u2029é😀\u007f" + `\u0000\u001f\"\\\b\f\n\r\t","numbers":[0,1e+21,1e-7,1.7976931348623157e+308,5e-324,-0.5,null,123456789012345680000,0.000001],"empty":[{},[]]}`
	if got := string(Stringify(object)); got != want {
		t.Fatalf("Stringify = %s\nwant      %s", got, want)
	}
}

func TestIndentMatchesJavaScriptTwoSpaces(t *testing.T) {
	value, err := Parse([]byte(`{"ok":true,"list":[1,{"a":[]},{}],"none":null}`))
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Join([]string{"{", `  "ok": true,`, `  "list": [`, "    1,", "    {", `      "a": []`, "    },", "    {}", "  ],", `  "none": null`, "}"}, "\n")
	if got := string(Indent(value)); got != want {
		t.Fatalf("Indent =\n%s\nwant\n%s", got, want)
	}
}

func TestUTF16Length(t *testing.T) {
	if got := UTF16Length("a😀é"); got != 4 {
		t.Fatalf("UTF16Length = %d, want 4", got)
	}
}
