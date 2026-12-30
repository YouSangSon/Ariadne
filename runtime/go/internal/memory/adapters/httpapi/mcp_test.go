package httpapi

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

const deleteCall = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_memory","arguments":{"memoryId":1}}}`

var quietLogger = slog.New(slog.NewTextHandler(io.Discard, nil))

// behindGate mounts an MCP handler the way an entrypoint must: behind NewHandler, here with authentication off.
func behindGate(mcp http.Handler) http.Handler {
	return NewHandler(Options{MCP: mcp, Logger: quietLogger})
}

func postMCP(handler http.Handler, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	request.Header.Set("Accept", "application/json, text/event-stream")
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func postEvents(t *testing.T, execute application.ToolExecutor, body string) []any {
	t.Helper()
	recorder := postMCP(behindGate(NewMCPHandler(application.ToolCaller{Execute: execute}, quietLogger)), body)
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
	for _, test := range []struct {
		err  error
		want string
	}{
		{&application.ToolError{Status: http.StatusNotFound, Message: "memory 1 not found"}, "memory 1 not found"},
		{errors.New("pq: connection refused to 10.0.0.5"), "internal server error"},
		{fmt.Errorf("pq: row 5 on 10.0.0.5 belongs to org-secret: %w", domain.ErrOrganizationMismatch), domain.ErrOrganizationMismatch.Error()},
	} {
		events := postEvents(t, func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
			return nil, test.err
		}, deleteCall)
		if got := toolText(t, events[0]); got != test.want {
			t.Errorf("executor error %v answered %q, want %q", test.err, got, test.want)
		}
	}
}

func TestMCPInputValidationErrorListsAtMostOneHundredIssues(t *testing.T) {
	for _, count := range []int{100, 101, 250} {
		tags := strings.TrimSuffix(strings.Repeat("1,", count), ",")
		events := postEvents(t, func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
			t.Error("a call with invalid arguments ran the executor")
			return nil, nil
		}, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tag_memory","arguments":{"memoryId":1,"tags":[`+tags+`]}}}`)
		var lines []string
		for index := range min(count, 100) {
			lines = append(lines, "Invalid input: expected string, received number at tags["+strconv.Itoa(index)+"]")
		}
		if count > 100 {
			lines = append(lines, "... and "+strconv.Itoa(count-100)+" more issues")
		}
		want := "MCP error -32602: Input validation error: Invalid arguments for tool tag_memory: " + strings.Join(lines, "\n")
		if got := toolText(t, events[0]); got != want {
			gotLines := strings.Split(got, "\n")
			t.Errorf("%d issues: %d lines ending %q, want %d lines ending %q", count, len(gotLines), gotLines[len(gotLines)-1], len(lines), lines[len(lines)-1])
		}
	}
}

// Each empty tag reports more than one issue, so the cap has to cut inside one array element's issues.
func TestMCPInputValidationErrorCapsIssuesWithinOneElement(t *testing.T) {
	tags := strings.TrimSuffix(strings.Repeat(`"",`, 60), ",")
	events := postEvents(t, func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
		t.Error("a call with invalid arguments ran the executor")
		return nil, nil
	}, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tag_memory","arguments":{"memoryId":"x","tags":[`+tags+`]}}}`)
	lines := strings.Split(toolText(t, events[0]), "\n")
	if len(lines) != 101 || lines[100] != "... and 21 more issues" {
		t.Fatalf("%d lines ending %q, want 100 issue lines and \"... and 21 more issues\"", len(lines), lines[len(lines)-1])
	}
}

func TestMCPBatchRunsRequestsWhoseReusedIDWasAnswered(t *testing.T) {
	var executed []string
	events := postEvents(t, func(_ context.Context, _ *domain.Principal, tool string, _ map[string]json.RawMessage) (json.RawMessage, error) {
		executed = append(executed, tool)
		return json.RawMessage(`{"ok":true}`), nil
	}, `[{"jsonrpc":"2.0","id":1,"method":"ping"},`+deleteCall+`]`)
	if len(events) != 1 || !strings.Contains(string(must(json.Marshal(events[0]))), `"result":{}`) {
		t.Fatalf("events %v, want only the ping answer", events)
	}
	if strings.Join(executed, ",") != "delete_memory" {
		t.Fatalf("executed %v; the SDK runs a request even when its reused id was already answered", executed)
	}
}

// A dual-era client tries a 2026-07-28 request first and, on a 400 whose body is not a modern error, falls back to
// initialize (2026-07-28 Streamable HTTP, Backward Compatibility). Modern errors use -32020 to -32099, such as
// HeaderMismatch -32020 and UnsupportedProtocolVersion -32022; -32000 is in the legacy implementation-defined range.
func TestMCPDualEraClientFallsBackToInitialize(t *testing.T) {
	const legacyVersion = "2025-11-25"
	handler := behindGate(NewMCPHandler(application.ToolCaller{}, quietLogger))
	var handled []any
	send := func(headers [][2]string, body string) (float64, any) {
		observed := observeMCP(t, handler, &handled, mcpFixtureRequest{Headers: headers, Body: body})
		return observed["status"].(float64), observed["body"]
	}
	result := func(body any) map[string]any {
		events, _ := body.([]any)
		if len(events) != 1 {
			return nil
		}
		value, _ := events[0].(map[string]any)["data"].(map[string]any)["result"].(map[string]any)
		return value
	}

	// The request shape follows the spec's server/discover and tools/call examples.
	modernMeta := `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",` +
		`"io.modelcontextprotocol/clientInfo":{"name":"ExampleClient","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}`
	for _, method := range []string{"server/discover", "tools/list"} {
		status, body := send([][2]string{{"MCP-Protocol-Version", "2026-07-28"}, {"Mcp-Method", method}},
			`{"jsonrpc":"2.0","id":1,"method":"`+method+`","params":{`+modernMeta+`}}`)
		response, _ := body.(map[string]any)
		failure, _ := response["error"].(map[string]any)
		if status != http.StatusBadRequest || failure["code"] != float64(-32000) {
			t.Fatalf("modern %s answered %v %v; want 400 with -32000 so a dual-era client falls back", method, status, body)
		}
	}

	status, body := send(nil, `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2026-07-28",`+
		`"capabilities":{},"clientInfo":{"name":"ExampleClient","version":"1.0.0"}}}`)
	if status != http.StatusOK || result(body)["protocolVersion"] != legacyVersion {
		t.Fatalf("initialize for 2026-07-28 answered %v %v; want the latest supported version %s", status, body, legacyVersion)
	}
	legacyHeader := [][2]string{{"MCP-Protocol-Version", legacyVersion}}
	if status, body := send(legacyHeader, `{"jsonrpc":"2.0","method":"notifications/initialized"}`); status != http.StatusAccepted {
		t.Fatalf("notifications/initialized answered %v %v", status, body)
	}
	status, body = send(legacyHeader, `{"jsonrpc":"2.0","id":3,"method":"tools/list"}`)
	if tools, _ := result(body)["tools"].([]any); status != http.StatusOK || len(tools) == 0 {
		t.Fatalf("tools/list after fallback answered %v %v", status, body)
	}
}

func TestMCPHandlerRefusesRequestsThatSkippedTheGate(t *testing.T) {
	executed := false
	handler := NewMCPHandler(application.ToolCaller{Execute: func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
		executed = true
		return json.RawMessage(`{}`), nil
	}}, quietLogger)
	if recorder := postMCP(handler, deleteCall); recorder.Code != http.StatusInternalServerError || executed {
		t.Fatalf("status %d, executed %v; a handler mounted without the gate must not run tools", recorder.Code, executed)
	}
}

func TestMCPStreamOutlivesTheServerWriteTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := httptest.NewTestServer(t, behindGate(mcpHandler{logger: quietLogger, keepAlive: 100 * time.Millisecond}))
		server.Config.WriteTimeout = 50 * time.Millisecond
		request := must(http.NewRequest(http.MethodGet, "http://example.com/mcp", nil))
		request.Header.Set("Accept", "text/event-stream")
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		stream := bufio.NewReader(response.Body)
		for range 2 {
			frame, err := stream.ReadString('\n')
			if err == nil {
				_, err = stream.ReadString('\n')
			}
			if err != nil || frame != ": keepalive\n" {
				t.Fatalf("read %q (%v); want keep-alives past the server's write timeout", frame, err)
			}
		}
	})
}

// pipeListener hands http.Server the server end of a net.Pipe. A pipe has no buffer, so a server write waits until
// the client reads, as on a socket whose buffers are full; httptest's in-memory network accepts every write at once.
type pipeListener chan net.Conn

func (l pipeListener) Accept() (net.Conn, error) {
	if conn, ok := <-l; ok {
		return conn, nil
	}
	return nil, net.ErrClosed
}

func (l pipeListener) Close() error { close(l); return nil }

func (pipeListener) Addr() net.Addr { return &net.TCPAddr{} }

// net/http writes a stream's closing chunk after the handler returns, under whatever write deadline the handler left.
// A stream that ends just before its next keep-alive must not leave the closing chunk the last keep-alive's spent
// deadline.
func TestMCPStreamEndGivesTheClosingChunkAFullKeepAlive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const keepAlive = 15 * time.Second
		limits := Limits{Requests: 1, Streams: 1, StreamLifetime: 2*keepAlive - time.Second}
		server := &http.Server{Handler: NewHandler(Options{
			MCP:     mcpHandler{logger: quietLogger, keepAlive: keepAlive},
			Limiter: NewLimiter(limits, context.Background()),
			Logger:  quietLogger,
		})}
		serverEnd, client := net.Pipe()
		defer client.Close()
		listener := make(pipeListener, 1)
		listener <- serverEnd
		go server.Serve(listener)
		defer server.Close()

		if _, err := io.WriteString(client, "GET /mcp HTTP/1.1\r\nHost: localhost\r\nAccept: text/event-stream\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		response, err := http.ReadResponse(bufio.NewReader(client), nil)
		if err != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("stream opened with %v, %v", response, err)
		}
		frame := make([]byte, len(": keepalive\n\n"))
		if _, err := io.ReadFull(response.Body, frame); err != nil || string(frame) != ": keepalive\n\n" {
			t.Fatalf("read %q (%v), want the keep-alive at 15s", frame, err)
		}
		// The stream ends at 29s, 1s before the deadline the keep-alive at 15s set; the client reads the end at 35s.
		time.Sleep(20 * time.Second)
		if rest, err := io.ReadAll(response.Body); err != nil || len(rest) != 0 {
			t.Fatalf("stream ended with %q, %v; want the closing chunk", rest, err)
		}
	})
}

func TestMCPRefusesACallWithoutTheRoleBeforeTheTransport(t *testing.T) {
	tokens, err := domain.ParseStaticTokens("reader:org:read")
	if err != nil {
		t.Fatal(err)
	}
	executed := 0
	caller := application.ToolCaller{Execute: func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
		executed++
		return json.RawMessage(`{"ok":true}`), nil
	}}
	handler := NewHandler(Options{
		Authenticator: application.NewAuthenticator(tokens, nil), MCP: NewMCPHandler(caller, quietLogger), Logger: quietLogger,
	})
	post := func(accept, body string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
		request.Header.Set("Authorization", "Bearer reader")
		request.Header.Set("Accept", accept)
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder
	}
	const accept = "application/json, text/event-stream"
	const read = `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_goal_runs","arguments":{"projectKey":"p"}}}`
	// The second case also has no usable Accept header: the scope check comes first.
	for _, test := range []struct{ accept, body string }{
		{accept, "[" + read + "," + deleteCall + "," + deleteCall + "]"}, {"text/plain", deleteCall},
	} {
		recorder := post(test.accept, test.body)
		if recorder.Code != http.StatusForbidden || executed != 0 ||
			recorder.Header().Get("WWW-Authenticate") != `Bearer error="insufficient_scope", realm="akasha", scope="akasha:admin"` ||
			recorder.Body.String() != `{"jsonrpc":"2.0","error":{"code":-32003,"message":"insufficient_scope"},"id":null}` {
			t.Errorf("%s: got %d %v %s after %d calls", test.body, recorder.Code, recorder.Header(), recorder.Body, executed)
		}
	}
	// Each refused call leaves an audit row, so an oversized batch is refused before its calls are looked at.
	oversized := "[" + strings.Repeat(deleteCall+",", maxBatchMessages) + deleteCall + "]"
	if recorder := post(accept, oversized); recorder.Code != http.StatusBadRequest {
		t.Errorf("batch of %d calls: got %d, want 400", maxBatchMessages+1, recorder.Code)
	}
	for _, body := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"no_such_tool"}}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call"}`, read,
	} {
		if recorder := post(accept, body); recorder.Code != http.StatusOK {
			t.Errorf("%s: got %d %s, want the transport's answer", body, recorder.Code, recorder.Body)
		}
	}
	if executed != 1 {
		t.Fatalf("%d calls ran, want only the permitted one", executed)
	}
}

func TestRESTExecutorErrorsCarryACode(t *testing.T) {
	for _, test := range []struct {
		status           int
		code, retryAfter string
	}{{http.StatusConflict, "conflict", ""}, {http.StatusServiceUnavailable, "busy", "1"}} {
		handler := NewHandler(Options{Logger: quietLogger, Execute: func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
			return nil, &application.ToolError{Status: test.status, Message: "m"}
		}})
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, newRequest(http.MethodPost, toolTarget, ""))
		want := `{"success":false,"error":{"code":"` + test.code + `","message":"m"}}`
		if recorder.Code != test.status || recorder.Body.String() != want || recorder.Header().Get("Retry-After") != test.retryAfter {
			t.Errorf("got %d %v %s, want %d %s", recorder.Code, recorder.Header(), recorder.Body, test.status, want)
		}
	}
}
