package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

func postMCP(t *testing.T, execute application.ToolExecutor, body string) []any {
	t.Helper()
	handler := NewMCPHandler(application.ToolCaller{Execute: execute}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	request := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader([]byte(body)))
	request.Header.Set("Accept", "application/json, text/event-stream")
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status %d: %s", recorder.Code, recorder.Body)
	}
	return parseMCPBody(t, recorder.Header().Get("Content-Type"), recorder.Body.Bytes()).([]any)
}

func toolText(t *testing.T, event any) string {
	t.Helper()
	result := event.(map[string]any)["data"].(map[string]any)["result"].(map[string]any)
	return result["content"].([]any)[0].(map[string]any)["text"].(string)
}

func TestMCPToolErrorsHideUnexpectedFailures(t *testing.T) {
	call := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_memory","arguments":{"memoryId":1}}}`
	for _, test := range []struct {
		err  error
		want string
	}{
		{&application.ToolError{Status: http.StatusNotFound, Message: "memory 1 not found"}, "memory 1 not found"},
		{errors.New("pq: connection refused to 10.0.0.5"), "internal server error"},
	} {
		events := postMCP(t, func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
			return nil, test.err
		}, call)
		if got := toolText(t, events[0]); got != test.want {
			t.Errorf("executor error %v answered %q, want %q", test.err, got, test.want)
		}
	}
}

func TestMCPBatchRunsRequestsWhoseReusedIDWasAnswered(t *testing.T) {
	var executed []string
	events := postMCP(t, func(_ context.Context, _ *domain.Principal, tool string, _ map[string]json.RawMessage) (json.RawMessage, error) {
		executed = append(executed, tool)
		return json.RawMessage(`{"ok":true}`), nil
	}, `[{"jsonrpc":"2.0","id":1,"method":"ping"},`+
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_memory","arguments":{"memoryId":1}}}]`)
	if len(events) != 1 || !strings.Contains(string(must(json.Marshal(events[0]))), `"result":{}`) {
		t.Fatalf("events %v, want only the ping answer", events)
	}
	if strings.Join(executed, ",") != "delete_memory" {
		t.Fatalf("executed %v; the SDK runs a request even when its reused id was already answered", executed)
	}
}
