package composition

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"ariadne/runtime/internal/memory/adapters/oauth"
	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

// These tests replay the Node goldens through assemble, so the protected resource read from the MCP_OAUTH_*
// environment, the loopback Host allowlist and the ToolCaller resource are checked as the server wires them.

type contractServer struct {
	Tokens      string `json:"tokens"`
	OAuthTokens map[string]struct {
		OrganizationID string   `json:"organizationId"`
		Scopes         []string `json:"scopes"`
	} `json:"oauth_tokens"`
	ProtectedResourceEnv map[string]string `json:"protected_resource_env"`
	LoopbackConfig       bool              `json:"loopback_config"`
}

type stubVerifier map[string]application.OAuthIdentity

func (v stubVerifier) Verify(_ context.Context, token string) (application.OAuthIdentity, error) {
	identity, ok := v[token]
	if !ok {
		return identity, application.ErrInvalidToken
	}
	return identity, nil
}

func loadContract(t *testing.T, contract string, corpus, expected any) {
	t.Helper()
	for name, target := range map[string]any{"cases.json": corpus, "expected.json": expected} {
		data, err := os.ReadFile("../../../../../contracts/memory/" + contract + "/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, target); err != nil {
			t.Fatal(err)
		}
	}
}

// contractServerHandler assembles the server the Node generator ran. Node bound no address, so the Host allowlist
// follows loopback_config; a server without authentication must bind loopback to start at all.
func contractServerHandler(t *testing.T, server contractServer, execute application.ToolExecutor) http.Handler {
	t.Helper()
	tokens, err := domain.ParseStaticTokens(server.Tokens)
	if err != nil {
		t.Fatal(err)
	}
	config := Config{Host: "0.0.0.0", Tokens: tokens, Execute: execute, Logger: slog.New(slog.DiscardHandler)}
	if server.OAuthTokens != nil {
		verifier := stubVerifier{}
		for token, identity := range server.OAuthTokens {
			verifier[token] = application.OAuthIdentity{Organization: domain.OrganizationID(identity.OrganizationID), Scopes: identity.Scopes}
		}
		config.Verifier = verifier
	}
	if server.ProtectedResourceEnv != nil {
		config.OAuth, err = oauth.LoadConfig(func(name string) (string, bool) {
			value, ok := server.ProtectedResourceEnv[name]
			return value, ok
		})
		if err != nil || config.OAuth == nil {
			t.Fatalf("OAuth environment %v: %v", server.ProtectedResourceEnv, err)
		}
	}
	if server.LoopbackConfig || len(tokens) == 0 && config.Verifier == nil {
		config.Host = "127.0.0.1"
	}
	assembled, err := assemble(config)
	if err != nil {
		t.Fatal(err)
	}
	return assembled.http.Handler
}

// latin1 turns a fixture header string into the bytes the Node oracle sent.
func latin1(value string) string {
	encoded := make([]byte, 0, len(value))
	for _, r := range value {
		encoded = append(encoded, byte(r))
	}
	return string(encoded)
}

func roundTrip(t *testing.T, value any) any {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestNodeHTTPContractsThroughTheAssembledServer(t *testing.T) {
	var corpus struct {
		Scenarios []struct {
			ID       string         `json:"id"`
			Server   contractServer `json:"server"`
			Requests []struct {
				ID         string      `json:"id"`
				Method     string      `json:"method"`
				Target     string      `json:"target"`
				Headers    [][2]string `json:"headers"`
				Body       *string     `json:"body"`
				BodyBase64 *string     `json:"body_base64"`
				BodyRepeat *struct {
					Text   string `json:"text"`
					Count  int    `json:"count"`
					Suffix string `json:"suffix"`
				} `json:"body_repeat"`
				OmitHost         bool `json:"omit_host"`
				ExpectGatePassed bool `json:"expect_gate_passed"`
			} `json:"requests"`
		} `json:"scenarios"`
	}
	var expected struct {
		Scenarios []struct {
			Requests []map[string]any `json:"requests"`
		} `json:"scenarios"`
	}
	loadContract(t, "http-node-v1", &corpus, &expected)
	checked := 0
	for index, scenario := range corpus.Scenarios {
		var handled any
		// The Node stub registry reports the tool, the gate fields and any key that differs from them only in case.
		handler := contractServerHandler(t, scenario.Server, func(_ context.Context, _ *domain.Principal, tool string, input map[string]json.RawMessage) (json.RawMessage, error) {
			observed := map[string]any{"tool": tool, "organizationId": nil, "dryRun": nil}
			gateKeys := []string{}
			for key, raw := range input {
				if slices.Contains([]string{"organizationid", "dryrun"}, strings.ToLower(key)) {
					gateKeys = append(gateKeys, key)
				}
				if key == "organizationId" || key == "dryRun" {
					var value any
					if err := json.Unmarshal(raw, &value); err != nil {
						return nil, err
					}
					observed[key] = value
				}
			}
			slices.Sort(gateKeys)
			observed["gate_keys"] = gateKeys
			handled = observed
			return json.Marshal(observed)
		})
		for requestIndex, request := range scenario.Requests {
			var body []byte
			switch {
			case request.Body != nil:
				body = []byte(*request.Body)
			case request.BodyBase64 != nil:
				decoded, err := base64.StdEncoding.DecodeString(*request.BodyBase64)
				if err != nil {
					t.Fatal(err)
				}
				body = decoded
			case request.BodyRepeat != nil:
				body = []byte(strings.Repeat(request.BodyRepeat.Text, request.BodyRepeat.Count) + request.BodyRepeat.Suffix)
			}
			req := httptest.NewRequest(request.Method, request.Target, bytes.NewReader(body))
			req.Host = "127.0.0.1:8787"
			if request.OmitHost {
				req.Host = ""
			}
			for _, header := range request.Headers {
				if strings.EqualFold(header[0], "host") {
					req.Host = latin1(header[1])
					continue
				}
				req.Header.Add(header[0], latin1(header[1]))
			}
			handled = nil
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, req)
			got := map[string]any{"id": request.ID}
			if request.ExpectGatePassed {
				// Behind the gate the real MCP adapter answers; only the gate answers 401, 403 or 405 for these methods.
				got["gate_passed"] = !slices.Contains([]int{http.StatusUnauthorized, http.StatusForbidden, http.StatusMethodNotAllowed}, recorder.Code)
			} else {
				var responseBody any = recorder.Body.String()
				var decoded any
				if json.Unmarshal(recorder.Body.Bytes(), &decoded) == nil {
					responseBody = decoded
				}
				header := func(name string) any {
					if value := recorder.Header().Get(name); value != "" {
						return value
					}
					return nil
				}
				got["status"] = recorder.Code
				got["content_type"] = header("Content-Type")
				got["www_authenticate"] = header("WWW-Authenticate")
				got["body"] = responseBody
				got["handler"] = handled
			}
			if want := expected.Scenarios[index].Requests[requestIndex]; !reflect.DeepEqual(roundTrip(t, got), want) {
				t.Errorf("%s/%s:\n got  %v\n want %v", scenario.ID, request.ID, roundTrip(t, got), want)
			}
			checked++
		}
	}
	if checked < 90 {
		t.Fatalf("only %d HTTP cases checked", checked)
	}
}

var mcpRecordedHeaders = []string{"content-type", "cache-control", "x-accel-buffering", "allow", "www-authenticate", "mcp-session-id"}

// TestNodeMCPContractsThroughTheAssembledServer compares status, recorded headers and executor input. The adapter
// tests compare the JSON-RPC bodies and the documented batch-order differences, so batches skip the executor order.
func TestNodeMCPContractsThroughTheAssembledServer(t *testing.T) {
	var corpus struct {
		StubResults map[string]json.RawMessage `json:"stub_results"`
		Scenarios   []struct {
			ID       string         `json:"id"`
			Server   contractServer `json:"server"`
			Requests []struct {
				ID          string          `json:"id"`
				Method      string          `json:"method"`
				Target      string          `json:"target"`
				Headers     [][2]string     `json:"headers"`
				Accept      json.RawMessage `json:"accept"`
				ContentType json.RawMessage `json:"content_type"`
				Body        string          `json:"body"`
				BodyRepeat  *struct {
					Prefix string `json:"prefix"`
					Text   string `json:"text"`
					Count  int    `json:"count"`
				} `json:"body_repeat"`
				StreamMS int `json:"stream_ms"`
			} `json:"requests"`
		} `json:"scenarios"`
	}
	var expected struct {
		Scenarios []struct {
			Requests []map[string]any `json:"requests"`
		} `json:"scenarios"`
	}
	loadContract(t, "mcp-node-v1", &corpus, &expected)
	// A fixture header is absent for its default and null to leave it out.
	optional := func(raw json.RawMessage, fallback string) (string, bool) {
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
	checked := 0
	for index, scenario := range corpus.Scenarios {
		handled := []any{}
		handler := contractServerHandler(t, scenario.Server, func(_ context.Context, _ *domain.Principal, tool string, input map[string]json.RawMessage) (json.RawMessage, error) {
			handled = append(handled, map[string]any{"tool": tool, "input": input})
			return corpus.StubResults[tool], nil
		})
		for requestIndex, request := range scenario.Requests {
			body := request.Body
			if request.BodyRepeat != nil {
				body = request.BodyRepeat.Prefix + strings.Repeat(request.BodyRepeat.Text, request.BodyRepeat.Count)
			}
			req := httptest.NewRequest(cmp.Or(request.Method, http.MethodPost), cmp.Or(request.Target, "/mcp"), strings.NewReader(body))
			req.Host = "127.0.0.1:8787"
			if accept, present := optional(request.Accept, "application/json, text/event-stream"); present {
				req.Header.Add("Accept", latin1(accept))
			}
			if contentType, present := optional(request.ContentType, "application/json"); present {
				req.Header.Add("Content-Type", latin1(contentType))
			}
			for _, header := range request.Headers {
				req.Header.Add(header[0], latin1(header[1]))
			}
			if request.StreamMS > 0 {
				ctx, cancel := context.WithTimeout(req.Context(), 20*time.Millisecond)
				defer cancel()
				req = req.WithContext(ctx)
			}
			handled = []any{}
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, req)
			headers := map[string]any{}
			for _, name := range mcpRecordedHeaders {
				if values := recorder.Header().Values(name); len(values) > 0 {
					headers[name] = strings.Join(values, ", ")
				}
			}
			want := expected.Scenarios[index].Requests[requestIndex]
			got := map[string]any{"status": recorder.Code, "headers": headers, "handled": handled}
			wantSubset := map[string]any{"status": want["status"], "headers": want["headers"], "handled": want["handled"]}
			if strings.HasPrefix(body, "[") {
				delete(got, "handled")
				delete(wantSubset, "handled")
			}
			if !reflect.DeepEqual(roundTrip(t, got), roundTrip(t, wantSubset)) {
				t.Errorf("%s/%s:\n got  %v\n want %v", scenario.ID, request.ID, roundTrip(t, got), wantSubset)
			}
			checked++
		}
	}
	if checked < 140 {
		t.Fatalf("only %d MCP cases checked", checked)
	}
}
