package httpapi

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

type mcpFixtureRequest struct {
	ID      string      `json:"id"`
	Method  string      `json:"method"`
	Target  string      `json:"target"`
	Headers [][2]string `json:"headers"`
	// Accept and ContentType are absent for the fixture default and null to omit the header.
	Accept      json.RawMessage `json:"accept"`
	ContentType json.RawMessage `json:"content_type"`
	Body        string          `json:"body"`
	BodyRepeat  *struct {
		Prefix string `json:"prefix"`
		Text   string `json:"text"`
		Count  int    `json:"count"`
	} `json:"body_repeat"`
	StreamMS int `json:"stream_ms"`
}

type mcpCorpus struct {
	StubResults map[string]json.RawMessage `json:"stub_results"`
	Scenarios   []struct {
		ID       string              `json:"id"`
		Server   fixtureServer       `json:"server"`
		Requests []mcpFixtureRequest `json:"requests"`
	} `json:"scenarios"`
	SchemaCalls []struct {
		ID        string  `json:"id"`
		Tool      string  `json:"tool"`
		Arguments *string `json:"arguments"`
	} `json:"schema_calls"`
}

type mcpExpected struct {
	Scenarios []struct {
		ID       string           `json:"id"`
		Requests []map[string]any `json:"requests"`
	} `json:"scenarios"`
	SchemaCalls []map[string]any `json:"schema_calls"`
}

var mcpRecordedHeaders = []string{"content-type", "cache-control", "x-accel-buffering", "allow", "www-authenticate", "mcp-session-id"}

// unportedMethods are Node MCP resources and prompts. The Go server advertises only tools, so they are unknown methods.
var unportedMethods = []string{"resources_list", "resources_templates_list", "prompts_list"}

func loadMCPContracts(t *testing.T) (mcpCorpus, mcpExpected) {
	t.Helper()
	var corpus mcpCorpus
	var expected mcpExpected
	for name, target := range map[string]any{"cases.json": &corpus, "expected.json": &expected} {
		data, err := os.ReadFile("../../../../../../contracts/memory/mcp-node-v1/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, target); err != nil {
			t.Fatal(err)
		}
	}
	return corpus, expected
}

// mcpFixtureHandler serves the gate and the MCP adapter over a registry stub that records each executed input.
func mcpFixtureHandler(t *testing.T, server fixtureServer, stubs map[string]json.RawMessage, handled *[]any) http.Handler {
	t.Helper()
	options := fixtureOptions(t, server)
	execute := func(_ context.Context, _ *domain.Principal, tool string, input map[string]json.RawMessage) (json.RawMessage, error) {
		encoded, err := json.Marshal(input)
		if err != nil {
			return nil, err
		}
		*handled = append(*handled, map[string]any{"tool": tool, "input": decodeJSON(t, encoded)})
		return stubs[tool], nil
	}
	options.MCP = NewMCPHandler(application.ToolCaller{Execute: execute, Resource: options.Resource}, nil)
	return NewHandler(options)
}

func decodeJSON(t *testing.T, data []byte) any {
	t.Helper()
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatalf("%v: %s", err, data)
	}
	return value
}

func optionalHeader(t *testing.T, raw json.RawMessage, fallback string) (string, bool) {
	t.Helper()
	if raw == nil {
		return fallback, true
	}
	var value *string
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatal(err)
	}
	if value == nil {
		return "", false
	}
	return *value, true
}

// observeMCP sends one fixture request and records what the Node golden generator records.
func observeMCP(t *testing.T, handler http.Handler, handled *[]any, request mcpFixtureRequest) map[string]any {
	t.Helper()
	body := []byte(request.Body)
	if request.BodyRepeat != nil {
		body = []byte(request.BodyRepeat.Prefix + strings.Repeat(request.BodyRepeat.Text, request.BodyRepeat.Count))
	}
	method := cmp.Or(request.Method, http.MethodPost)
	req := httptest.NewRequest(method, cmp.Or(request.Target, "/mcp"), bytes.NewReader(body))
	req.Host = "127.0.0.1:8787"
	if accept, present := optionalHeader(t, request.Accept, "application/json, text/event-stream"); present {
		req.Header.Add("Accept", wireBytes(accept))
	}
	if contentType, present := optionalHeader(t, request.ContentType, "application/json"); present {
		req.Header.Add("Content-Type", wireBytes(contentType))
	}
	for _, header := range request.Headers {
		req.Header.Add(header[0], wireBytes(header[1]))
	}
	if request.StreamMS > 0 {
		// A standalone GET stream stays open until the client leaves.
		ctx, cancel := context.WithTimeout(req.Context(), 20*time.Millisecond)
		defer cancel()
		req = req.WithContext(ctx)
	}
	*handled = []any{}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, req)
	headers := map[string]any{}
	for _, name := range mcpRecordedHeaders {
		if values := recorder.Header().Values(name); len(values) > 0 {
			headers[name] = strings.Join(values, ", ")
		}
	}
	return map[string]any{
		"id": request.ID, "status": float64(recorder.Code), "headers": headers,
		"body": parseMCPBody(t, recorder.Header().Get("Content-Type"), recorder.Body.Bytes()), "handled": *handled,
	}
}

// parseMCPBody turns SSE into its events, with each data line parsed as one JSON-RPC message.
func parseMCPBody(t *testing.T, contentType string, body []byte) any {
	t.Helper()
	if strings.HasPrefix(contentType, "text/event-stream") {
		events := []any{}
		for _, block := range strings.Split(string(body), "\n\n") {
			if block == "" {
				continue
			}
			event := map[string]any{}
			for _, line := range strings.Split(block, "\n") {
				name, value, _ := strings.Cut(line, ": ")
				if name == "data" {
					event[name] = decodeJSON(t, []byte(value))
				} else {
					event[name] = value
				}
			}
			events = append(events, event)
		}
		return events
	}
	if len(body) == 0 {
		return nil
	}
	var value any
	if json.Unmarshal(body, &value) != nil {
		return string(body)
	}
	return value
}

// goContract applies the documented differences of the Go server to a Node observation.
func goContract(t *testing.T, requestBody string, want map[string]any) map[string]any {
	t.Helper()
	events, isStream := want["body"].([]any)
	if !isStream {
		return want
	}
	for _, event := range events {
		data := event.(map[string]any)["data"].(map[string]any)
		if result, ok := data["result"].(map[string]any); ok {
			if capabilities, ok := result["capabilities"].(map[string]any); ok {
				delete(capabilities, "resources")
				delete(capabilities, "prompts")
			}
		}
	}
	if slices.Contains(unportedMethods, want["id"].(string)) {
		data := events[0].(map[string]any)["data"].(map[string]any)
		delete(data, "result")
		data["error"] = map[string]any{"code": float64(-32601), "message": "Method not found"}
	}
	// JSON-RPC lets a batch answer in any order; Node answers in completion order, Go in request order.
	if strings.HasPrefix(requestBody, "[") {
		slices.SortStableFunc(events, func(a, b any) int {
			return strings.Compare(eventID(t, a), eventID(t, b))
		})
	}
	return want
}

func eventID(t *testing.T, event any) string {
	t.Helper()
	encoded, err := json.Marshal(event.(map[string]any)["data"].(map[string]any)["id"])
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestNodeMCPScenarios(t *testing.T) {
	corpus, expected := loadMCPContracts(t)
	checked := 0
	for index, scenario := range corpus.Scenarios {
		var handled []any
		handler := mcpFixtureHandler(t, scenario.Server, corpus.StubResults, &handled)
		for requestIndex, request := range scenario.Requests {
			want := goContract(t, request.Body, expected.Scenarios[index].Requests[requestIndex])
			got := observeMCP(t, handler, &handled, request)
			if strings.HasPrefix(request.Body, "[") {
				got = goContract(t, request.Body, got)
			}
			gotJSON := decodeJSON(t, must(json.Marshal(got)))
			if !reflect.DeepEqual(gotJSON, decodeJSON(t, must(json.Marshal(want)))) {
				t.Errorf("%s/%s:\n got  %s\n want %s", scenario.ID, request.ID, must(json.Marshal(got)), must(json.Marshal(want)))
			}
			checked++
		}
	}
	if checked < 140 {
		t.Fatalf("only %d MCP scenario requests checked", checked)
	}
}

// Every Node schema call also runs through the HTTP transport, so the tool error text and the executed input are
// checked end to end.
func TestNodeMCPSchemaCalls(t *testing.T) {
	corpus, expected := loadMCPContracts(t)
	var handled []any
	handler := mcpFixtureHandler(t, fixtureServer{}, corpus.StubResults, &handled)
	for index, call := range corpus.SchemaCalls {
		arguments := ""
		if call.Arguments != nil {
			arguments = `,"arguments":` + *call.Arguments
		}
		name := string(must(json.Marshal(call.Tool)))
		observed := observeMCP(t, handler, &handled, mcpFixtureRequest{ID: call.ID, Body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":` + name + arguments + `}}`})
		events, _ := observed["body"].([]any)
		if observed["status"] != float64(http.StatusOK) || len(events) != 1 {
			t.Fatalf("%s: status %v, body %v", call.ID, observed["status"], observed["body"])
		}
		data := events[0].(map[string]any)["data"].(map[string]any)
		got := map[string]any{"id": call.ID}
		switch result, _ := data["result"].(map[string]any); {
		case result == nil:
			got["rpc_error"] = data["error"]
		case result["isError"] == true:
			got["error"] = result["content"].([]any)[0].(map[string]any)["text"]
		default:
			inputs := []any{}
			for _, entry := range handled {
				inputs = append(inputs, entry.(map[string]any)["input"])
			}
			got["handled"] = inputs
		}
		if want := expected.SchemaCalls[index]; !reflect.DeepEqual(decodeJSON(t, must(json.Marshal(got))), want) {
			t.Errorf("%s:\n got  %v\n want %v", call.ID, got, want)
		}
	}
	if len(corpus.SchemaCalls) < 1900 {
		t.Fatalf("only %d schema calls", len(corpus.SchemaCalls))
	}
}

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}
