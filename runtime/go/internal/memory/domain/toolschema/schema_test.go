package toolschema

import (
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"

	"ariadne/runtime/internal/memory/domain/jsvalue"
)

var nonBlank = String{Checks: []Check{MinLength(1), Refine{Message: "must contain non-whitespace text", Holds: func(value jsvalue.Value) bool {
	return strings.TrimSpace(value.(string)) != ""
}}}}

// Each case records what zod 4.6 reports for the same schema and input.
func TestParseFollowsZodIssueOrderAndAbortRules(t *testing.T) {
	positiveSafe := Number{Checks: []Check{Integer{}, Minimum{Value: 0, Exclusive: true}, Refine{Message: "must be a safe integer", Holds: func(value jsvalue.Value) bool {
		return value.(float64) <= 1<<53-1
	}}}}
	oneToThree := String{Checks: []Check{MinLength(1), MaxLength(3)}}
	cases := []struct {
		name   string
		schema Schema
		input  string
		want   []string
	}{
		{"a type error still runs length checks on any value with a length", nonBlank, `[]`, []string{
			"Invalid input: expected string, received array", "Too small: expected array to have >=1 items"}},
		{"an empty string fails the length check and the refinement", nonBlank, `""`, []string{
			"Too small: expected string to have >=1 characters", "must contain non-whitespace text"}},
		{"length checks coerce an object's length member like JavaScript", String{Checks: []Check{MinLength(1), MaxLength(1024)}}, `{"length":"abc"}`, []string{
			"Invalid input: expected string, received object", "Too small: expected unknown to be >=1", "Too big: expected unknown to be <=1024"}},
		{"hexadecimal and array lengths coerce to numbers", Array{Element: Boolean{}, Checks: []Check{MaxLength(2)}}, `{"length":["0x10"]}`, []string{
			"Invalid input: expected array, received object", "Too big: expected unknown to be <=2"}},
		{"nested array elements join with commas", String{Checks: []Check{MaxLength(20)}}, `{"length":[1,[2]]}`, []string{
			"Invalid input: expected string, received object", "Too big: expected unknown to be <=20"}},
		{"a null element joins as empty text, which is zero", oneToThree, `{"length":[[null]]}`, []string{
			"Invalid input: expected string, received object", "Too small: expected unknown to be >=1"}},
		{"an object element joins as [object Object], which is NaN", oneToThree, `{"length":[[{}]]}`, []string{
			"Invalid input: expected string, received object", "Too small: expected unknown to be >=1", "Too big: expected unknown to be <=3"}},
		{"object elements join with commas at any depth, which is NaN", oneToThree, `{"length":[{},[{}]]}`, []string{
			"Invalid input: expected string, received object", "Too small: expected unknown to be >=1", "Too big: expected unknown to be <=3"}},
		{"empty nested arrays join to bare commas, which are NaN", oneToThree, `{"length":[[],[[]],[[],[]]]}`, []string{
			"Invalid input: expected string, received object", "Too small: expected unknown to be >=1", "Too big: expected unknown to be <=3"}},
		{"a number element keeps its value", oneToThree, `{"length":[1e21]}`, []string{
			"Invalid input: expected string, received object", "Too big: expected unknown to be <=3"}},
		{"a boolean element joins as its name, which is NaN", oneToThree, `{"length":[[true]]}`, []string{
			"Invalid input: expected string, received object", "Too small: expected unknown to be >=1", "Too big: expected unknown to be <=3"}},
		{"octal leading zeros do not count toward the value", String{Checks: []Check{MinLength(15), MaxLength(15)}}, `{"length":"0o` + strings.Repeat("0", 1000) + `17"}`, []string{
			"Invalid input: expected string, received object"}},
		{"maximum string length counts code points", String{Checks: []Check{MaxLength(2)}}, `"😀😀"`, nil},
		{"an unsafe integer keeps running checks", positiveSafe, `9007199254740993`, []string{
			"Too big: expected int to be <=9007199254740991", "must be a safe integer"}},
		{"a fraction stops the integer checks", positiveSafe, `-1.5`, []string{"Invalid input: expected int, received number"}},
		{"infinity is not a number", positiveSafe, `-1e400`, []string{"Invalid input: expected number, received -Infinity"}},
		{"an oversized array reports only its size", Array{Element: Boolean{}, Checks: []Check{MaxLength(1)}}, `[1,2]`, []string{
			"Too big: expected array to have <=1 items"}},
		{"array elements report their index", Object{Fields: []Field{{"l", Array{Element: Enum{Values: []string{"a", "b"}}}}}}, `{"l":["a",1]}`, []string{
			`Invalid option: expected one of "a"|"b" at l[1]`}},
		{"a single option is reported as the expected value", Literal{Value: 1.0}, `true`, []string{"Invalid input: expected 1"}},
		{"strict objects report unknown keys after their fields, in JavaScript key order", Object{Keys: Strict, Fields: []Field{{"a", Boolean{}}}}, `{"z":1,"a":"x","10":2,"__proto__":{}}`, []string{
			"Invalid input: expected boolean, received string at a", `Unrecognized keys: "10", "z", "__proto__"`}},
		{"unknown keys do not stop the object's refinement", Object{Keys: Strict, Checks: []Check{Refine{Message: "refined", Holds: func(jsvalue.Value) bool { return false }}}}, `{"x":1}`, []string{
			`Unrecognized key: "x"`, "refined"}},
		{"a field type error stops the object's refinement", Object{Fields: []Field{{"a", Boolean{}}}, Checks: []Check{Refine{Holds: func(jsvalue.Value) bool { return false }}}}, `{"a":1}`, []string{
			"Invalid input: expected boolean, received number at a"}},
		{"a field refinement failure leaves the object's refinement running", Object{Fields: []Field{{"a", nonBlank}}, Checks: []Check{Refine{Holds: func(jsvalue.Value) bool { return false }}}}, `{"a":" "}`, []string{
			"must contain non-whitespace text at a", "Invalid input"}},
		{"required fields report missing values", Object{Fields: []Field{{"s", String{}}, {"e", Enum{Values: []string{"x", "y"}}}, {"o", Optional{Inner: String{}}}}}, `{}`, []string{
			"Invalid input: expected string, received undefined at s", `Invalid option: expected one of "x"|"y" at e`}},
		{"patterns report their JavaScript source", String{Checks: []Check{Pattern{Regexp: regexp.MustCompile("^[a-f0-9]{64}$")}}}, `"A"`, []string{
			"Invalid string: must match pattern /^[a-f0-9]{64}$/"}},
		{"bounds report JavaScript numbers", Number{Checks: []Check{Minimum{Value: -2147483648}, Maximum{Value: 0.5, Exclusive: true}}}, `-3e9`, []string{
			"Too small: expected number to be >=-2147483648"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			value, err := jsvalue.Parse([]byte(tc.input))
			if err != nil {
				t.Fatal(err)
			}
			_, issues, total := Parse(tc.schema, value)
			var got []string
			for _, issue := range issues {
				got = append(got, issue.String())
			}
			if !slices.Equal(got, tc.want) || total != len(tc.want) {
				t.Fatalf("issues = %q of %d\nwant     %q", got, total, tc.want)
			}
		})
	}
}

// Issues past the kept ones still steer zod's later checks: an abort skips the array's refine and a halt skips its
// length check, so a total one too high means a dropped issue lost its flag.
func TestParseKeepsTheFirstHundredIssuesAndCountsTheRest(t *testing.T) {
	failing := Refine{Message: "array refine", Holds: func(jsvalue.Value) bool { return false }}
	for _, tc := range []struct {
		name   string
		schema Schema
		input  string
		total  int
		last   string
	}{
		{"an abort past the kept issues", Array{Element: String{Checks: []Check{MinLength(1)}}, Checks: []Check{failing}},
			"[" + strings.Repeat(`"",`, 110) + "1]", 111, "Too small: expected string to have >=1 characters at 99"},
		{"a halt past the kept issues", Array{Element: Number{Checks: []Check{Integer{}}}, Checks: []Check{MinLength(500)}},
			"[" + strings.Repeat(`"",`, 110) + "1.5]", 111, "Invalid input: expected number, received string at 99"},
		{"the array's own issue after the kept issues", Array{Element: String{Checks: []Check{MinLength(1)}}, Checks: []Check{MinLength(500)}},
			"[" + strings.Repeat(`"",`, 109) + `""]`, 111, "Too small: expected string to have >=1 characters at 99"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			value, err := jsvalue.Parse([]byte(tc.input))
			if err != nil {
				t.Fatal(err)
			}
			_, issues, total := Parse(tc.schema, value)
			if len(issues) != 100 || total != tc.total || issues[99].String() != tc.last {
				t.Fatalf("kept %d issues ending %q of %d, want 100 ending %q of %d", len(issues), issues[len(issues)-1].String(), total, tc.last, tc.total)
			}
		})
	}
}

// A length check compares an object's length member as JavaScript does, which joins a nested array into one string
// and reads "0o" text as an octal number. Rebuilding that string at every level made one 1 MB add_memory input take
// about 20 s of CPU, and big.Int reads octal digits in quadratic time, so allocation must stay within a small multiple
// of the input.
func TestLengthCoercionStaysLinearInTheInput(t *testing.T) {
	const depth = 2000
	nested := func(leaf, sibling string) string {
		return strings.Repeat("[", depth) + leaf + strings.Repeat(sibling+"]", depth)
	}
	octal := `"0o` + strings.Repeat("7", 50*depth)
	for _, tc := range []struct {
		name   string
		length string
		want   []string
	}{
		{"single elements join to the leaf text", nested(`"`+strings.Repeat(" ", depth)+`3"`, ""), nil},
		{"siblings join with commas into NaN", nested(`"`+strings.Repeat("a", depth)+`"`, ",1"), []string{
			"Too small: expected unknown to be >=3", "Too big: expected unknown to be <=3"}},
		{"a long octal literal is past the largest number", octal + `"`, []string{"Too big: expected unknown to be <=3"}},
		{"a long octal literal with a stray digit is NaN", octal + `8"`, []string{
			"Too small: expected unknown to be >=3", "Too big: expected unknown to be <=3"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := `{"length":` + tc.length + `}`
			value, err := jsvalue.Parse([]byte(input))
			if err != nil {
				t.Fatal(err)
			}
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			_, issues, _ := Parse(String{Checks: []Check{MinLength(3), MaxLength(3)}}, value)
			runtime.ReadMemStats(&after)
			var got []string
			for _, issue := range issues {
				got = append(got, issue.String())
			}
			if want := append([]string{"Invalid input: expected string, received object"}, tc.want...); !slices.Equal(got, want) {
				t.Fatalf("issues = %q\nwant     %q", got, want)
			}
			// Linear coercion allocates at most about 17 times this input, and up to 37 under -race, whose sync.Pool can
			// drop the number regexp's 37 KB matcher state before each of the four coercions. Per-level copies allocated
			// 3,400 times the input and big.Int's octal parse 760.
			if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 64*uint64(len(input)) {
				t.Fatalf("Parse allocated %d bytes for a %d-byte input", allocated, len(input))
			}
		})
	}
}

func TestParseReturnsZodOutput(t *testing.T) {
	schema := Object{Fields: []Field{
		{"b", Optional{Inner: String{}}},
		{"a", Nullable{Inner: Number{}}},
		{"list", Default{Inner: Array{Element: Number{}}, Value: []jsvalue.Value{}}},
		{"absent", Optional{Inner: Number{}}},
	}}
	value, err := jsvalue.Parse([]byte(`{"x":1,"a":null,"b":"s","2":true}`))
	if err != nil {
		t.Fatal(err)
	}
	output, issues, _ := Parse(schema, value)
	if len(issues) != 0 {
		t.Fatalf("issues = %v", issues)
	}
	if got, want := string(jsvalue.Stringify(output)), `{"b":"s","a":null,"list":[]}`; got != want {
		t.Fatalf("output = %s, want %s", got, want)
	}
}
