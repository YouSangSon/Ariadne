package application

import (
	"context"
	"encoding/json"
	"fmt"

	"ariadne/runtime/internal/memory/domain"
	"ariadne/runtime/internal/memory/domain/jsvalue"
	"ariadne/runtime/internal/memory/domain/toolschema"
)

// ToolExecutor runs a validated, authorized tool call and returns its JSON result. principal is nil when
// authentication is disabled. REST and MCP share it.
type ToolExecutor func(ctx context.Context, principal *domain.Principal, tool string, input map[string]json.RawMessage) (json.RawMessage, error)

// ToolError rejects a call with a message the caller may see. REST answers with Status; MCP returns a tool error.
type ToolError struct {
	Status  int
	Message string
}

func (e *ToolError) Error() string { return e.Message }

// InvalidArgumentsError holds the zod issues for tools/call arguments that fail the tool's input schema: the first
// ones toolschema.Parse keeps, and how many there are in all.
type InvalidArgumentsError struct {
	Tool   string
	Issues []toolschema.Issue
	Total  int
}

func (e *InvalidArgumentsError) Error() string { return "invalid arguments for tool " + e.Tool }

// ToolCaller runs MCP tools/call like the Node server: the input schema first, then the scope and organization
// checks, then the executor.
type ToolCaller struct {
	Execute  ToolExecutor
	Resource *domain.ProtectedResource
}

// Call returns the tool's structured result. Client-context tools answer as unsupported after authorization,
// because a stateless HTTP request never negotiates roots, elicitation or sampling.
func (c ToolCaller) Call(ctx context.Context, principal *domain.Principal, tool toolschema.Tool, arguments *jsvalue.Object) (jsvalue.Value, error) {
	validated, issues, total := toolschema.Parse(tool.Input, arguments)
	if total > 0 {
		return nil, &InvalidArgumentsError{Tool: tool.Name, Issues: issues, Total: total}
	}
	object := validated.(*jsvalue.Object)
	input := make(map[string]json.RawMessage, len(object.Keys()))
	for _, key := range object.Keys() {
		value, _ := object.Get(key)
		input[key] = jsvalue.Stringify(value)
	}
	if principal != nil {
		authorized, err := domain.AuthorizeToolCall(*principal, tool.Name, input, c.Resource)
		if err != nil {
			return nil, err
		}
		input = authorized
	}
	if tool.ClientContext {
		return unsupported(tool.Name), nil
	}
	raw, err := c.Execute(ctx, principal, tool.Name, input)
	if err != nil {
		return nil, err
	}
	result, err := jsvalue.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("tool %s returned invalid JSON: %w", tool.Name, err)
	}
	if _, isObject := result.(*jsvalue.Object); !isObject {
		return nil, fmt.Errorf("tool %s did not return a JSON object, which MCP structured content requires", tool.Name)
	}
	return result, nil
}

// unsupported is the Node result for a client-context tool when the client advertised no capability.
func unsupported(tool string) jsvalue.Value {
	result := jsvalue.NewObject()
	result.Set("ok", true)
	switch tool {
	case "list_workspace_roots":
		result.Set("supported", false)
		result.Set("roots", []jsvalue.Value{})
		result.Set("message", "Connected MCP client did not advertise roots support.")
	case "add_memory_interactive":
		result.Set("action", "unsupported")
		result.Set("stored", false)
		result.Set("message", "Connected MCP client did not advertise elicitation support.")
	case "classify_memory_candidate":
		result.Set("supported", false)
		result.Set("message", "Connected MCP client did not advertise sampling support.")
	}
	return result
}
