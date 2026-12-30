// Package toolschema ports the zod 4.6 schemas of the Node Memory tools. Parse reports the issues zod reports, in
// the same order and with the same English messages, and returns the value zod returns. It keeps the first
// keptIssues of them and counts the rest.
package toolschema

import (
	"math"
	"math/big"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"ariadne/runtime/internal/memory/domain"
	"ariadne/runtime/internal/memory/domain/jsvalue"
)

// Schema is String, Number, Boolean, Enum, Literal, Array, Object, Optional, Nullable, Default or Union.
// Adapters render JSON Schema from these exported fields.
type Schema interface{ schema() }

type (
	String struct{ Checks []Check }
	Number struct {
		Checks []Check
		// FromText also takes a positive decimal integer of up to 16 digits as text.
		FromText bool
	}
	Boolean struct{}
	Enum    struct{ Values []string }
	// Literal holds true, a float64 or a string.
	Literal struct{ Value jsvalue.Value }
	Array   struct {
		Element Schema
		Checks  []Check
	}
	Object struct {
		Fields []Field
		Keys   UnknownKeys
		Checks []Check
	}
	Optional struct{ Inner Schema }
	Nullable struct{ Inner Schema }
	Default  struct {
		Inner Schema
		Value jsvalue.Value
	}
	// Union appears only in output schemas, which Go renders but does not validate.
	Union struct{ Options []Schema }
)

type Field struct {
	Name   string
	Schema Schema
}

// UnknownKeys is how an object treats members its fields do not name.
type UnknownKeys uint8

const (
	Strip UnknownKeys = iota
	Strict
	Passthrough
)

// Check is MinLength, MaxLength, Pattern, Integer, Minimum, Maximum or Refine, applied in order.
type Check interface{ check() }

type (
	MinLength int
	MaxLength int
	Pattern   struct {
		Regexp *regexp.Regexp
		// Format is a JSON Schema format, and Message replaces zod's text for a plain pattern.
		Format, Message string
	}
	// Integer is zod's .int(): a safe integer.
	Integer struct{}
	Minimum struct {
		Value     float64
		Exclusive bool
	}
	Maximum struct {
		Value     float64
		Exclusive bool
	}
	// Refine reports Message, or zod's "Invalid input", when Holds is false.
	Refine struct {
		Message string
		Holds   func(jsvalue.Value) bool
	}
)

func (String) schema()   {}
func (Number) schema()   {}
func (Boolean) schema()  {}
func (Enum) schema()     {}
func (Literal) schema()  {}
func (Array) schema()    {}
func (Object) schema()   {}
func (Optional) schema() {}
func (Nullable) schema() {}
func (Default) schema()  {}
func (Union) schema()    {}

func (MinLength) check() {}
func (MaxLength) check() {}
func (Pattern) check()   {}
func (Integer) check()   {}
func (Minimum) check()   {}
func (Maximum) check()   {}
func (Refine) check()    {}

var decimalText = regexp.MustCompile(`^[1-9][0-9]{0,15}$`)

// Issue is one zod issue. Path holds string member names and int array indexes.
type Issue struct {
	Path    []any
	Message string
	flow    flow
}

// String formats the issue like the MCP SDK's getParseErrorMessage: the message, then " at " and a dot path whose
// later array indexes are bracketed.
func (i Issue) String() string {
	if len(i.Path) == 0 {
		return i.Message
	}
	var path strings.Builder
	for index, segment := range i.Path {
		switch segment := segment.(type) {
		case int:
			if index > 0 {
				path.WriteString("[" + strconv.Itoa(segment) + "]")
			} else {
				path.WriteString(strconv.Itoa(segment))
			}
		case string:
			if index > 0 {
				path.WriteByte('.')
			}
			path.WriteString(segment)
		}
	}
	return i.Message + " at " + path.String()
}

// flow is zod's issue continue flag: absent, true or false.
type flow uint8

const (
	abort flow = iota
	proceed
	halt
)

// keptIssues bounds the issues Parse stores, so a 1 MB input of invalid array items does not hold one issue per item.
const keptIssues = 100

// Parse validates value like zod safeParse. The output strips unknown members and applies defaults. It returns the
// first keptIssues issues in zod's order and how many zod reports in all.
func Parse(schema Schema, value jsvalue.Value) (jsvalue.Value, []Issue, int) {
	output := run(schema, value, true)
	return output.value, output.issues.kept, output.issues.total
}

type result struct {
	value   jsvalue.Value
	present bool
	issues  issues
}

// issues keeps the first keptIssues issues and counts the rest. aborts and halts cover every issue, kept or not,
// because zod's later checks read them.
type issues struct {
	kept          []Issue
	total         int
	aborts, halts bool
}

func (l *issues) add(issue Issue) {
	l.total++
	l.aborts = l.aborts || issue.flow != proceed
	l.halts = l.halts || issue.flow == halt
	if len(l.kept) < keptIssues {
		l.kept = append(l.kept, issue)
	}
}

// addAt adds a member's issues under its path segment. The first keptIssues of a concatenation come from the first
// keptIssues of each part, so an issue the member dropped would not be kept here either.
func (l *issues) addAt(segment any, member issues) {
	for _, issue := range member.kept[:min(len(member.kept), keptIssues-len(l.kept))] {
		issue.Path = append([]any{segment}, issue.Path...)
		l.kept = append(l.kept, issue)
	}
	l.total += member.total
	l.aborts = l.aborts || member.aborts
	l.halts = l.halts || member.halts
}

// run is zod's _zod.run for one schema; present is false for an absent member.
func run(schema Schema, value jsvalue.Value, present bool) result {
	out := result{value: value, present: present}
	switch s := schema.(type) {
	case String:
		if _, ok := value.(string); !ok || !present {
			out.issues.add(typeIssue("string", value, present))
		}
		runChecks(s.Checks, value, present, &out.issues)
	case Number:
		if text, ok := value.(string); ok && s.FromText && decimalText.MatchString(text) {
			value, _ = strconv.ParseFloat(text, 64)
			out.value = value
		}
		if number, ok := value.(float64); !ok || !present || math.IsInf(number, 0) || math.IsNaN(number) {
			out.issues.add(typeIssue("number", value, present))
		}
		runChecks(s.Checks, value, present, &out.issues)
	case Boolean:
		if _, ok := value.(bool); !ok || !present {
			out.issues.add(typeIssue("boolean", value, present))
		}
	case Enum:
		if text, ok := value.(string); !ok || !present || !slices.Contains(s.Values, text) {
			options := make([]jsvalue.Value, len(s.Values))
			for index, option := range s.Values {
				options[index] = option
			}
			out.issues.add(valueIssue(options))
		}
	case Literal:
		if !present || value != s.Value {
			out.issues.add(valueIssue([]jsvalue.Value{s.Value}))
		}
	case Array:
		return runArray(s, value, present)
	case Object:
		return runObject(s, value, present)
	case Optional:
		if !present {
			return out
		}
		return run(s.Inner, value, present)
	case Nullable:
		if present && value == nil {
			return out
		}
		return run(s.Inner, value, present)
	case Default:
		if !present {
			return result{value: s.Value, present: true}
		}
		return run(s.Inner, value, present)
	default:
		panic("toolschema: " + reflect.TypeOf(schema).Name() + " is not an input schema")
	}
	return out
}

func runArray(s Array, value jsvalue.Value, present bool) result {
	out := result{value: value, present: present}
	items, ok := value.([]jsvalue.Value)
	if !ok || !present {
		out.issues.add(typeIssue("array", value, present))
		runChecks(s.Checks, value, present, &out.issues)
		return out
	}
	// zod's capSize: an array over a leading size limit reports that limit alone, before reading any element.
	for _, check := range s.Checks {
		limit, isMax := check.(MaxLength)
		if !isMax {
			break
		}
		if len(items) > int(limit) {
			issue := lengthIssue(limit, value, present)
			issue.flow = halt
			out.issues.add(issue)
			return out
		}
	}
	parsed := make([]jsvalue.Value, len(items))
	for index, item := range items {
		element := run(s.Element, item, true)
		parsed[index] = element.value
		out.issues.addAt(index, element.issues)
	}
	out.value = parsed
	runChecks(s.Checks, parsed, true, &out.issues)
	return out
}

func runObject(s Object, value jsvalue.Value, present bool) result {
	out := result{value: value, present: present}
	input, ok := value.(*jsvalue.Object)
	if !ok || !present {
		out.issues.add(typeIssue("object", value, present))
		runChecks(s.Checks, value, present, &out.issues)
		return out
	}
	parsed := jsvalue.NewObject()
	declared := map[string]bool{}
	for _, field := range s.Fields {
		declared[field.Name] = true
		member, has := input.Get(field.Name)
		property := run(field.Schema, member, has)
		in, optionalOut := optionality(field.Schema)
		// zod's handlePropertyResult: an absent optional member contributes neither issues nor a value.
		if !has && optionalOut && in != required {
			continue
		}
		out.issues.addAt(field.Name, property.issues)
		if property.present {
			parsed.Set(field.Name, property.value)
		}
	}
	var unknown []jsvalue.Value
	for _, key := range input.Keys() {
		if declared[key] {
			continue
		}
		switch {
		case s.Keys == Strict:
			unknown = append(unknown, key)
		case s.Keys == Passthrough && key != "__proto__":
			member, _ := input.Get(key)
			parsed.Set(key, member)
		}
	}
	if len(unknown) > 0 {
		noun := "key"
		if len(unknown) > 1 {
			noun = "keys"
		}
		out.issues.add(Issue{Message: "Unrecognized " + noun + ": " + joinValues(unknown, ", "), flow: proceed})
	}
	out.value = parsed
	runChecks(s.Checks, parsed, true, &out.issues)
	return out
}

type optin uint8

const (
	required optin = iota
	optionalIn
	defaulted
)

// optionality is zod's optin and whether optout is "optional".
func optionality(schema Schema) (optin, bool) {
	switch s := schema.(type) {
	case Optional:
		if in, _ := optionality(s.Inner); in == defaulted {
			return defaulted, true
		}
		return optionalIn, true
	case Nullable:
		return optionality(s.Inner)
	case Default:
		return defaulted, false
	}
	return required, false
}

// runChecks is zod's runChecks: length checks run on any value with a length unless an issue explicitly halted,
// and every other check is skipped once an issue aborts.
func runChecks(checks []Check, value jsvalue.Value, present bool, list *issues) {
	aborted := list.aborts
	for _, check := range checks {
		switch check.(type) {
		case MinLength, MaxLength:
			if list.halts {
				continue
			}
			if _, has := lengthOf(value, present); !has {
				continue
			}
		default:
			if aborted {
				continue
			}
		}
		if issue, failed := apply(check, value, present); failed {
			list.add(issue)
			aborted = aborted || issue.flow != proceed
		}
	}
}

func apply(check Check, value jsvalue.Value, present bool) (Issue, bool) {
	switch c := check.(type) {
	case MinLength:
		length, _ := lengthOf(value, present)
		if text, ok := value.(string); ok && length >= float64(c) && length < 2*float64(c) {
			length = float64(utf8.RuneCountInString(text))
		}
		if length >= float64(c) {
			return Issue{}, false
		}
		return lengthIssue(c, value, present), true
	case MaxLength:
		length, _ := lengthOf(value, present)
		if text, ok := value.(string); ok && length > float64(c) {
			length = float64(utf8.RuneCountInString(text))
		}
		if length <= float64(c) {
			return Issue{}, false
		}
		return lengthIssue(c, value, present), true
	case Pattern:
		if c.Regexp.MatchString(value.(string)) {
			return Issue{}, false
		}
		message := c.Message
		if message == "" {
			message = "Invalid string: must match pattern /" + c.Regexp.String() + "/"
		}
		return Issue{Message: message, flow: proceed}, true
	case Integer:
		number := value.(float64)
		switch {
		case number != math.Trunc(number):
			return Issue{Message: "Invalid input: expected int, received number", flow: halt}, true
		case number > maxSafeInteger:
			return Issue{Message: "Too big: expected int to be <=" + numberText(maxSafeInteger), flow: proceed}, true
		case number < -maxSafeInteger:
			return Issue{Message: "Too small: expected int to be >=" + numberText(-maxSafeInteger), flow: proceed}, true
		}
	case Minimum:
		number := value.(float64)
		if number > c.Value || number == c.Value && !c.Exclusive {
			return Issue{}, false
		}
		return Issue{Message: "Too small: expected number to be " + bound(">", c.Exclusive) + numberText(c.Value), flow: proceed}, true
	case Maximum:
		number := value.(float64)
		if number < c.Value || number == c.Value && !c.Exclusive {
			return Issue{}, false
		}
		return Issue{Message: "Too big: expected number to be " + bound("<", c.Exclusive) + numberText(c.Value), flow: proceed}, true
	case Refine:
		if c.Holds(value) {
			return Issue{}, false
		}
		message := c.Message
		if message == "" {
			message = "Invalid input"
		}
		return Issue{Message: message, flow: proceed}, true
	}
	return Issue{}, false
}

const maxSafeInteger = 1<<53 - 1

func bound(direction string, exclusive bool) string {
	if exclusive {
		return direction
	}
	return direction + "="
}

// lengthOf reads JavaScript's value.length, coerced to a number, for the values zod's length checks accept.
func lengthOf(value jsvalue.Value, present bool) (float64, bool) {
	switch v := value.(type) {
	case string:
		return float64(jsvalue.UTF16Length(v)), present
	case []jsvalue.Value:
		return float64(len(v)), present
	case *jsvalue.Object:
		member, has := v.Get("length")
		return jsNumber(member), present && has
	}
	return 0, false
}

func lengthIssue(check Check, value jsvalue.Value, present bool) Issue {
	origin, unit := "unknown", ""
	switch value.(type) {
	case string:
		origin, unit = "string", " characters"
	case []jsvalue.Value:
		origin, unit = "array", " items"
	}
	verb := " to be "
	if unit != "" {
		verb = " to have "
	}
	if limit, isMin := check.(MinLength); isMin {
		return Issue{Message: "Too small: expected " + origin + verb + ">=" + strconv.Itoa(int(limit)) + unit, flow: proceed}
	}
	return Issue{Message: "Too big: expected " + origin + verb + "<=" + strconv.Itoa(int(check.(MaxLength))) + unit, flow: proceed}
}

func typeIssue(expected string, value jsvalue.Value, present bool) Issue {
	return Issue{Message: "Invalid input: expected " + expected + ", received " + TypeName(value, present)}
}

// TypeName is the received type zod's English messages print: parsedType, with non-finite numbers as JavaScript
// prints them.
func TypeName(value jsvalue.Value, present bool) string {
	if !present {
		return "undefined"
	}
	switch v := value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case string:
		return "string"
	case []jsvalue.Value:
		return "array"
	case *jsvalue.Object:
		return "object"
	case float64:
		if math.IsInf(v, 0) || math.IsNaN(v) {
			return numberText(v)
		}
	}
	return "number"
}

func valueIssue(options []jsvalue.Value) Issue {
	if len(options) == 1 {
		return Issue{Message: "Invalid input: expected " + primitiveText(options[0])}
	}
	return Issue{Message: "Invalid option: expected one of " + joinValues(options, "|")}
}

// joinValues is zod's joinValues: strings in double quotes without escaping.
func joinValues(values []jsvalue.Value, separator string) string {
	texts := make([]string, len(values))
	for index, value := range values {
		texts[index] = primitiveText(value)
	}
	return strings.Join(texts, separator)
}

func primitiveText(value jsvalue.Value) string {
	switch v := value.(type) {
	case string:
		return `"` + v + `"`
	case float64:
		return numberText(v)
	case bool:
		return strconv.FormatBool(v)
	}
	return "null"
}

// numberText is JavaScript's String(number).
func numberText(value float64) string {
	switch {
	case math.IsNaN(value):
		return "NaN"
	case math.IsInf(value, 1):
		return "Infinity"
	case math.IsInf(value, -1):
		return "-Infinity"
	}
	return jsvalue.NumberString(value)
}

// jsNumber is JavaScript's ToNumber for a JSON value.
func jsNumber(value jsvalue.Value) float64 {
	switch v := value.(type) {
	case nil:
		return 0
	case bool:
		if v {
			return 1
		}
		return 0
	case float64:
		return v
	case string:
		return stringNumber(v)
	case []jsvalue.Value:
		var text strings.Builder
		writeArrayText(&text, v)
		return stringNumber(text.String())
	}
	return math.NaN() // an object converts to "[object Object]"
}

// writeArrayText writes Array.prototype.join(",") over JSON values. Nested arrays write into the same builder, so
// deep nesting costs the length of the text once instead of once per level.
func writeArrayText(text *strings.Builder, values []jsvalue.Value) {
	for index, value := range values {
		writeElementText(text, index > 0, value)
		if nested, ok := value.([]jsvalue.Value); ok {
			writeArrayText(text, nested)
		}
	}
}

// writeElementText writes the separator and a non-array element. It stays out of line so the builder's temporaries do
// not grow writeArrayText's frame, which every nesting level pays on the goroutine stack.
//
//go:noinline
func writeElementText(text *strings.Builder, comma bool, value jsvalue.Value) {
	if comma {
		text.WriteByte(',')
	}
	switch v := value.(type) {
	case bool:
		text.WriteString(strconv.FormatBool(v))
	case float64:
		text.WriteString(numberText(v))
	case string:
		text.WriteString(v)
	case *jsvalue.Object:
		text.WriteString("[object Object]")
	}
}

var decimalLiteral = regexp.MustCompile(`^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

// stringNumber is JavaScript's StringToNumber.
func stringNumber(text string) float64 {
	text = strings.TrimFunc(text, domain.IsJSSpace)
	switch text {
	case "":
		return 0
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if len(text) > 2 && text[0] == '0' {
		if base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[text[1]]; base != 0 {
			// big.Int reads octal in quadratic time, even up to a stray digit, so settle long octal text first: past 342
			// significant digits it is at least 8^342 = 2^1026, beyond the largest float64.
			if base == 8 {
				switch {
				case strings.Trim(text[2:], "01234567") != "":
					return math.NaN()
				case len(strings.TrimLeft(text[2:], "0")) > 342:
					return math.Inf(1)
				}
			}
			integer, ok := new(big.Int).SetString(text[2:], base)
			if !ok || strings.ContainsAny(text[2:], "+-_") {
				return math.NaN()
			}
			number, _ := new(big.Float).SetInt(integer).Float64()
			return number
		}
	}
	if !decimalLiteral.MatchString(text) {
		return math.NaN()
	}
	number, _ := strconv.ParseFloat(text, 64) // a range error already holds JavaScript's ±Infinity or zero
	return number
}
