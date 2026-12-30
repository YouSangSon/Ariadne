package application

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"ariadne/runtime/internal/memory/domain"
	"ariadne/runtime/internal/memory/domain/jsvalue"
	"ariadne/runtime/internal/memory/domain/toolschema"
)

type recordedCall struct {
	tool  string
	input map[string]json.RawMessage
}

func callTool(t *testing.T, principal *domain.Principal, name, arguments string, result string, executeErr error) (jsvalue.Value, error, []recordedCall) {
	t.Helper()
	tool, found := toolschema.Lookup(name)
	if !found {
		t.Fatalf("no tool %s", name)
	}
	parsed, err := jsvalue.Parse([]byte(arguments))
	if err != nil {
		t.Fatal(err)
	}
	var calls []recordedCall
	caller := ToolCaller{
		Resource: &domain.ProtectedResource{MetadataURL: "https://memory.example/.well-known/oauth-protected-resource/mcp", ScopesSupported: []string{"akasha:read", "akasha:write"}},
		Execute: func(_ context.Context, _ *domain.Principal, tool string, input map[string]json.RawMessage) (json.RawMessage, error) {
			calls = append(calls, recordedCall{tool, input})
			return json.RawMessage(result), executeErr
		},
	}
	value, err := caller.Call(context.Background(), principal, nil, tool, parsed.(*jsvalue.Object))
	return value, err, calls
}

func TestToolCallValidatesBeforeAuthorizing(t *testing.T) {
	reader := &domain.Principal{Token: "r", Type: domain.OAuthAuth, Scopes: []string{"akasha:read"}}
	_, err, calls := callTool(t, reader, "compact_memory", `{"projectKey":"p","dryRun":"no"}`, `{}`, nil)
	var invalid *InvalidArgumentsError
	if !errors.As(err, &invalid) || len(invalid.Issues) != 1 || invalid.Issues[0].Message != "Invalid input: expected boolean, received string" || len(calls) != 0 {
		t.Fatalf("error %v, calls %v; want the schema issue and no call", err, calls)
	}
	_, err, calls = callTool(t, reader, "compact_memory", `{"projectKey":"p","dryRun":false}`, `{}`, nil)
	var denied *domain.InsufficientScopeError
	if !errors.As(err, &denied) || denied.Challenge.Scope != "akasha:admin" || len(calls) != 0 {
		t.Fatalf("error %v, calls %v; want insufficient admin scope", err, calls)
	}
}

func TestToolCallPassesValidatedInputWithTheBoundOrganization(t *testing.T) {
	bound := &domain.Principal{Token: "a", Organization: "org-a", Type: domain.StaticAuth}
	value, err, calls := callTool(t, bound, "search_memory", `{"query":"q","projectKey":"p","limit":1e2,"extra":1}`, `{"ok":true,"big":1e21}`, nil)
	if err != nil || len(calls) != 1 {
		t.Fatalf("error %v, calls %v", err, calls)
	}
	want := map[string]string{"projectKey": `"p"`, "query": `"q"`, "limit": "100", "organizationId": `"org-a"`}
	if len(calls[0].input) != len(want) {
		t.Fatalf("input %v, want %v", calls[0].input, want)
	}
	for key, raw := range want {
		if string(calls[0].input[key]) != raw {
			t.Fatalf("input %s = %s, want %s", key, calls[0].input[key], raw)
		}
	}
	if got := string(jsvalue.Stringify(value)); got != `{"ok":true,"big":1e+21}` {
		t.Fatalf("result %s", got)
	}
	_, err, calls = callTool(t, bound, "search_memory", `{"organizationId":" org-b","query":"q","projectKey":"p"}`, `{}`, nil)
	if !errors.Is(err, domain.ErrOrganizationMismatch) || len(calls) != 0 {
		t.Fatalf("error %v, calls %v; want an organization mismatch", err, calls)
	}
}

func TestContextToolsAnswerUnsupportedAfterAuthorization(t *testing.T) {
	value, err, calls := callTool(t, nil, "classify_memory_candidate", `{"content":"c"}`, `{}`, nil)
	if err != nil || len(calls) != 0 {
		t.Fatalf("error %v, calls %v", err, calls)
	}
	if got := string(jsvalue.Stringify(value)); got != `{"ok":true,"supported":false,"message":"Connected MCP client did not advertise sampling support."}` {
		t.Fatalf("result %s", got)
	}
	writer := &domain.Principal{Token: "w", Type: domain.OAuthAuth, Scopes: []string{"akasha:read"}}
	if _, err, _ := callTool(t, writer, "add_memory_interactive", `{}`, `{}`, nil); !errors.As(err, new(*domain.InsufficientScopeError)) {
		t.Fatalf("error %v, want insufficient scope", err)
	}
}

func TestToolCallReturnsExecutorErrors(t *testing.T) {
	rejected := &ToolError{Status: 400, Message: "projectKey is required"}
	if _, err, _ := callTool(t, nil, "delete_memory", `{"memoryId":1}`, ``, rejected); !errors.Is(err, rejected) {
		t.Fatalf("error %v, want the executor's rejection", err)
	}
	for _, result := range []string{`{`, `null`, `[1]`, `"done"`} {
		if _, err, _ := callTool(t, nil, "delete_memory", `{"memoryId":1}`, result, nil); err == nil {
			t.Errorf("executor result %s was accepted; MCP structured content must be an object", result)
		}
	}
}

func TestWithVisibleTextCleansTheInputAndTheResult(t *testing.T) {
	var seen map[string]json.RawMessage
	execute := WithVisibleText(func(_ context.Context, _ *domain.Principal, _ string, input map[string]json.RawMessage) (json.RawMessage, error) {
		seen = input
		return json.RawMessage(`{"title":"a\u2060b","projectKey":"p\u200b","big":12345678901234567890}`), nil
	})
	result, err := execute(t.Context(), nil, "add_memory", map[string]json.RawMessage{
		"projectKey": json.RawMessage(`"p\u200b"`), "content": json.RawMessage(`"pass\u200bword"`), "limit": json.RawMessage(`1e2`),
	})
	if err != nil {
		t.Fatal(err)
	}
	if string(seen["projectKey"]) != `"p\u200b"` || string(seen["content"]) != `"password"` || string(seen["limit"]) != `1e2` {
		t.Fatalf("the executor saw %s", seen)
	}
	if want := "{\"title\":\"ab\",\"projectKey\":\"p\u200b\",\"big\":12345678901234567000}"; string(result) != want {
		t.Fatalf("result %s, want %s", result, want)
	}
	failure := errors.New("failed")
	failing := WithVisibleText(func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
		return nil, failure
	})
	if _, err := failing(t.Context(), nil, "add_memory", nil); !errors.Is(err, failure) {
		t.Fatalf("error %v, want the executor's", err)
	}
}
