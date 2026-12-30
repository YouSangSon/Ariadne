package httpapi

import (
	"math"

	"ariadne/runtime/internal/memory/domain/jsvalue"
	"ariadne/runtime/internal/memory/domain/toolschema"
)

// requestField is a member of an MCP SDK request schema whose zod type check Go applies. Go checks the members
// the server reads; nested capability and client metadata (icons, roots, sampling) pass unchecked.
type requestField struct {
	name     string
	expected string // string, number, object or record
	optional bool
	fields   []requestField
}

var (
	taskParam        = requestField{name: "task", expected: "object", optional: true, fields: []requestField{{name: "ttl", expected: "number", optional: true}}}
	initializeParams = requestField{name: "params", expected: "object", fields: []requestField{
		{name: "protocolVersion", expected: "string"},
		{name: "capabilities", expected: "object"},
		{name: "clientInfo", expected: "object", fields: []requestField{
			{name: "name", expected: "string"},
			{name: "title", expected: "string", optional: true},
			{name: "version", expected: "string"},
			{name: "websiteUrl", expected: "string", optional: true},
			{name: "description", expected: "string", optional: true},
		}},
	}}
	listToolsParams = requestField{name: "params", expected: "object", optional: true, fields: []requestField{
		{name: "cursor", expected: "string", optional: true},
	}}
	callToolParams = requestField{name: "params", expected: "object", fields: []requestField{
		taskParam,
		{name: "name", expected: "string"},
		{name: "arguments", expected: "record", optional: true},
	}}
)

// requestIssues returns the zod issues, as the SDK serializes them, for a request's params.
func requestIssues(params *jsvalue.Object, schema requestField) []jsvalue.Value {
	var value jsvalue.Value
	if params != nil {
		value = params
	}
	return fieldIssues(nil, schema, value, params != nil)
}

func fieldIssues(parent []jsvalue.Value, field requestField, value jsvalue.Value, present bool) []jsvalue.Value {
	path := append(append([]jsvalue.Value{}, parent...), field.name)
	if !present && field.optional {
		return nil
	}
	if !present || !typeMatches(field.expected, value) {
		issue := jsvalue.NewObject()
		issue.Set("expected", field.expected)
		issue.Set("code", "invalid_type")
		if _, isNumber := value.(float64); isNumber && field.expected == "number" {
			issue.Set("received", toolschema.TypeName(value, true)) // z.number() names a non-finite input
		}
		issue.Set("path", path)
		issue.Set("message", "Invalid input: expected "+field.expected+", received "+toolschema.TypeName(value, present))
		return []jsvalue.Value{issue}
	}
	var issues []jsvalue.Value
	for _, member := range field.fields {
		memberValue, memberPresent := value.(*jsvalue.Object).Get(member.name)
		issues = append(issues, fieldIssues(path, member, memberValue, memberPresent)...)
	}
	return issues
}

func typeMatches(expected string, value jsvalue.Value) bool {
	switch expected {
	case "string":
		_, ok := value.(string)
		return ok
	case "number":
		number, ok := value.(float64)
		return ok && !math.IsInf(number, 0)
	}
	_, ok := value.(*jsvalue.Object)
	return ok
}

// toolList is the tools/list result: each tool's input and output schema as zod's draft-07 toJSONSchema renders
// them, with io "input" and "output".
func toolList() jsvalue.Value {
	var tools []jsvalue.Value
	for _, tool := range toolschema.Tools() {
		execution := jsvalue.NewObject()
		execution.Set("taskSupport", "forbidden")
		entry := jsvalue.NewObject()
		entry.Set("name", tool.Name)
		entry.Set("description", tool.Description)
		entry.Set("inputSchema", schemaDocument(tool.Input, false))
		entry.Set("annotations", annotations(tool.Hints))
		entry.Set("execution", execution)
		entry.Set("outputSchema", schemaDocument(tool.Output, true))
		tools = append(tools, entry)
	}
	result := jsvalue.NewObject()
	result.Set("tools", tools)
	return result
}

func annotations(hints toolschema.Hints) jsvalue.Value {
	out := jsvalue.NewObject()
	out.Set("readOnlyHint", hints.ReadOnly)
	if !hints.ReadOnly {
		out.Set("destructiveHint", hints.Destructive)
		out.Set("idempotentHint", hints.Idempotent)
	}
	out.Set("openWorldHint", false)
	return out
}

func schemaDocument(schema toolschema.Object, output bool) jsvalue.Value {
	document := jsvalue.NewObject()
	document.Set("$schema", "http://json-schema.org/draft-07/schema#")
	return merge(document, jsonSchema(schema, output))
}

// merge appends from's members after into's, as Object.assign does for new keys.
func merge(into *jsvalue.Object, from *jsvalue.Object) *jsvalue.Object {
	for _, key := range from.Keys() {
		value, _ := from.Get(key)
		into.Set(key, value)
	}
	return into
}

func jsonSchema(schema toolschema.Schema, output bool) *jsvalue.Object {
	out := jsvalue.NewObject()
	switch s := schema.(type) {
	case toolschema.String:
		out.Set("type", "string")
		bounds := aggregate(s.Checks)
		if bounds.has[minimum] {
			out.Set("minLength", bounds.values[minimum])
		}
		if bounds.has[maximum] {
			out.Set("maxLength", bounds.values[maximum])
		}
		for _, check := range s.Checks {
			if pattern, ok := check.(toolschema.Pattern); ok {
				if pattern.Format != "" {
					out.Set("format", pattern.Format)
				}
				out.Set("pattern", pattern.Regexp.String())
			}
		}
	case toolschema.Number:
		bounds := aggregate(s.Checks)
		if bounds.integer {
			out.Set("type", "integer")
		} else {
			out.Set("type", "number")
		}
		switch {
		case bounds.has[exclusiveMinimum] && (!bounds.has[minimum] || bounds.values[exclusiveMinimum] >= bounds.values[minimum]):
			out.Set("exclusiveMinimum", bounds.values[exclusiveMinimum])
		case bounds.has[minimum]:
			out.Set("minimum", bounds.values[minimum])
		}
		switch {
		case bounds.has[exclusiveMaximum] && (!bounds.has[maximum] || bounds.values[exclusiveMaximum] <= bounds.values[maximum]):
			out.Set("exclusiveMaximum", bounds.values[exclusiveMaximum])
		case bounds.has[maximum]:
			out.Set("maximum", bounds.values[maximum])
		}
	case toolschema.Boolean:
		out.Set("type", "boolean")
	case toolschema.Enum:
		values := make([]jsvalue.Value, len(s.Values))
		for index, value := range s.Values {
			values[index] = value
		}
		out.Set("type", "string")
		out.Set("enum", values)
	case toolschema.Literal:
		switch s.Value.(type) {
		case bool:
			out.Set("type", "boolean")
		case float64:
			out.Set("type", "number")
		case string:
			out.Set("type", "string")
		}
		out.Set("const", s.Value)
	case toolschema.Array:
		bounds := aggregate(s.Checks)
		if bounds.has[minimum] {
			out.Set("minItems", bounds.values[minimum])
		}
		if bounds.has[maximum] {
			out.Set("maxItems", bounds.values[maximum])
		}
		out.Set("type", "array")
		out.Set("items", jsonSchema(s.Element, output))
	case toolschema.Object:
		properties := jsvalue.NewObject()
		var required []jsvalue.Value
		for _, field := range s.Fields {
			properties.Set(field.Name, jsonSchema(field.Schema, output))
			if !skippable(field.Schema, output) {
				required = append(required, field.Name)
			}
		}
		out.Set("type", "object")
		out.Set("properties", properties)
		if len(required) > 0 {
			out.Set("required", required)
		}
		switch {
		case s.Keys == toolschema.Strict, s.Keys == toolschema.Strip && output:
			out.Set("additionalProperties", false)
		case s.Keys == toolschema.Passthrough:
			out.Set("additionalProperties", jsvalue.NewObject())
		}
	case toolschema.Optional:
		return jsonSchema(s.Inner, output)
	case toolschema.Nullable:
		null := jsvalue.NewObject()
		null.Set("type", "null")
		return anyOf([]jsvalue.Value{jsonSchema(s.Inner, output), null})
	case toolschema.Default:
		out.Set("default", s.Value)
		return merge(out, jsonSchema(s.Inner, output))
	case toolschema.Union:
		options := make([]jsvalue.Value, len(s.Options))
		for index, option := range s.Options {
			options[index] = jsonSchema(option, output)
		}
		return anyOf(options)
	}
	return out
}

// anyOf is zod's union output after compactTypeUnion folds bare type branches into a type list.
func anyOf(options []jsvalue.Value) *jsvalue.Object {
	out := jsvalue.NewObject()
	var types []jsvalue.Value
	for _, option := range options {
		object := option.(*jsvalue.Object)
		if len(object.Keys()) != 1 || object.Keys()[0] != "type" {
			out.Set("anyOf", options)
			return out
		}
		value, _ := object.Get("type")
		members, isList := value.([]jsvalue.Value)
		if !isList {
			members = []jsvalue.Value{value}
		}
		types = append(types, members...)
	}
	if len(types) == 1 {
		out.Set("type", types[0])
	} else {
		out.Set("type", types)
	}
	return out
}

// skippable reports a field the object's JSON Schema leaves out of required: optional in, or absent from the
// parsed output.
func skippable(schema toolschema.Schema, output bool) bool {
	switch s := schema.(type) {
	case toolschema.Optional:
		return true
	case toolschema.Default:
		return !output
	case toolschema.Nullable:
		return skippable(s.Inner, output)
	}
	return false
}

type bound uint8

const (
	minimum bound = iota
	exclusiveMinimum
	maximum
	exclusiveMaximum
)

type bounds struct {
	integer bool
	has     [4]bool
	values  [4]float64
}

func (b *bounds) narrow(which bound, value float64) {
	lower := which == minimum || which == exclusiveMinimum
	if !b.has[which] || lower && value > b.values[which] || !lower && value < b.values[which] {
		b.has[which], b.values[which] = true, value
	}
}

// aggregate is zod's aggregateChecks for the checks the catalog uses; .int() bounds a number to safe integers.
func aggregate(checks []toolschema.Check) bounds {
	var out bounds
	for _, check := range checks {
		switch c := check.(type) {
		case toolschema.MinLength:
			out.narrow(minimum, float64(c))
		case toolschema.MaxLength:
			out.narrow(maximum, float64(c))
		case toolschema.Integer:
			out.integer = true
			out.narrow(minimum, -maxSafeInteger)
			out.narrow(maximum, maxSafeInteger)
		case toolschema.Minimum:
			if c.Exclusive {
				out.narrow(exclusiveMinimum, c.Value)
			} else {
				out.narrow(minimum, c.Value)
			}
		case toolschema.Maximum:
			if c.Exclusive {
				out.narrow(exclusiveMaximum, c.Value)
			} else {
				out.narrow(maximum, c.Value)
			}
		}
	}
	return out
}
