package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

// held keeps each admitted call open until its context ends or release closes, and reports entry and exit.
// served counts the held requests until ServeHTTP returns, which is after their slots are back.
type held struct {
	entered chan context.Context
	exited  chan error
	release chan struct{}
	served  sync.WaitGroup
}

func newHeld() *held {
	return &held{entered: make(chan context.Context, 8), exited: make(chan error, 8), release: make(chan struct{})}
}

func (h *held) wait(ctx context.Context) error {
	h.entered <- ctx
	select {
	case <-ctx.Done():
		h.exited <- ctx.Err()
		return ctx.Err()
	case <-h.release:
		h.exited <- nil
		return nil
	}
}

// limitedHandler runs REST tool calls and /mcp through held behind the gate.
func (h *held) limitedHandler(authenticator application.Authenticator, limits Limits, closing context.Context) http.Handler {
	return NewHandler(Options{
		Authenticator: authenticator,
		Execute: func(ctx context.Context, _ *domain.Principal, _ string, _ map[string]json.RawMessage) (json.RawMessage, error) {
			if err := h.wait(ctx); err != nil {
				return nil, err
			}
			return json.RawMessage(`{}`), nil
		},
		MCP: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if h.wait(r.Context()) == nil {
				w.WriteHeader(http.StatusOK)
			}
		}),
		Limiter: NewLimiter(limits, closing),
		Logger:  quietLogger,
	})
}

const toolTarget = "/v1/goal-run/list"

func newRequest(method, target, authorization string) *http.Request {
	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader(`{"projectKey":"p"}`)
	}
	r := httptest.NewRequest(method, target, body)
	if authorization != "" {
		r.Header.Set("Authorization", authorization)
	}
	return r
}

// hold starts a request and returns the context it was admitted with.
func (h *held) hold(t *testing.T, handler http.Handler, r *http.Request) context.Context {
	t.Helper()
	h.served.Go(func() { handler.ServeHTTP(httptest.NewRecorder(), r) })
	select {
	case ctx := <-h.entered:
		return ctx
	case <-time.After(5 * time.Second):
		t.Fatalf("%s %s was never admitted", r.Method, r.RequestURI)
		return nil
	}
}

func (h *held) exit(t *testing.T) error {
	t.Helper()
	select {
	case err := <-h.exited:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("held request never ended")
		return nil
	}
}

// drain waits until every held request has returned from ServeHTTP.
func (h *held) drain(t *testing.T) {
	t.Helper()
	done := make(chan struct{})
	go func() { h.served.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("held requests never returned")
	}
}

// serve expects an answer without admission; a request that is admitted instead fails the test after 5 seconds.
func serve(t *testing.T, handler http.Handler, r *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { handler.ServeHTTP(recorder, r); close(done) }()
	select {
	case <-done:
		return recorder
	case <-time.After(5 * time.Second):
		t.Fatalf("%s %s was admitted instead of answered", r.Method, r.RequestURI)
		return nil
	}
}

func assertBusy(t *testing.T, recorder *httptest.ResponseRecorder, body string) {
	t.Helper()
	if recorder.Code != http.StatusServiceUnavailable || recorder.Header().Get("Retry-After") != "1" ||
		recorder.Header().Get("Content-Type") != "application/json" || recorder.Body.String() != body {
		t.Fatalf("got %d %v %s, want 503 busy %s", recorder.Code, recorder.Header(), recorder.Body, body)
	}
}

func assertStatus(t *testing.T, recorder *httptest.ResponseRecorder, status int) {
	t.Helper()
	if recorder.Code != status {
		t.Fatalf("got %d %s, want %d", recorder.Code, recorder.Body, status)
	}
}

const (
	restBusy = `{"success":false,"error":{"message":"server busy"}}`
	mcpBusy  = `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Server busy"},"id":null}`
)

var oneEach = Limits{Requests: 1, Streams: 1, StreamLifetime: time.Hour}

func TestLimiterRejectsRequestsBeyondTheCap(t *testing.T) {
	h := newHeld()
	handler := h.limitedHandler(application.Authenticator{}, oneEach, context.Background())
	h.hold(t, handler, newRequest(http.MethodPost, toolTarget, ""))

	assertBusy(t, serve(t, handler, newRequest(http.MethodPost, "/v1/memory/search", "")), restBusy)
	assertBusy(t, serve(t, handler, newRequest(http.MethodPost, "/mcp", "")), mcpBusy)
	// Requests the handler refuses before a tool runs need no slot.
	assertStatus(t, serve(t, handler, newRequest(http.MethodGet, "/mcp?x=1", "")), http.StatusNotFound)
	assertStatus(t, serve(t, handler, newRequest(http.MethodPut, "/mcp", "")), http.StatusMethodNotAllowed)

	// A stream uses its own slot.
	h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))

	close(h.release)
	h.drain(t)
	assertStatus(t, serve(t, handler, newRequest(http.MethodPost, toolTarget, "")), http.StatusOK)
}

func TestLimiterReleasesTheSlotWhenACallPanics(t *testing.T) {
	panicked := false
	handler := NewHandler(Options{
		Execute: func(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
			if !panicked {
				panicked = true
				panic("executor bug")
			}
			return json.RawMessage(`{}`), nil
		},
		Limiter: NewLimiter(oneEach, context.Background()),
		Logger:  quietLogger,
	})
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("the executor did not panic")
			}
		}() // net/http recovers a handler panic per connection the same way
		handler.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodPost, toolTarget, ""))
	}()
	assertStatus(t, serve(t, handler, newRequest(http.MethodPost, toolTarget, "")), http.StatusOK)
}

func TestLimiterRejectsStreamsBeyondTheCap(t *testing.T) {
	h := newHeld()
	handler := h.limitedHandler(application.Authenticator{}, oneEach, context.Background())
	h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))

	assertBusy(t, serve(t, handler, newRequest(http.MethodGet, "/mcp", "")), mcpBusy)
	h.hold(t, handler, newRequest(http.MethodPost, "/mcp", ""))
	close(h.release)
}

// pendingVerifier stands in for an authorization server that never answers.
type pendingVerifier struct{ entered, release chan struct{} }

func (v pendingVerifier) Verify(ctx context.Context, _ string) (application.OAuthIdentity, bool) {
	v.entered <- struct{}{}
	select {
	case <-ctx.Done():
	case <-v.release:
	}
	return application.OAuthIdentity{}, false
}

func TestLimiterAdmitsOnlyAuthenticatedCallers(t *testing.T) {
	tokens, err := domain.ParseStaticTokens("static-token")
	if err != nil {
		t.Fatal(err)
	}
	verifier := pendingVerifier{entered: make(chan struct{}, 4), release: make(chan struct{})}
	defer close(verifier.release)
	h := newHeld()
	defer close(h.release)
	handler := h.limitedHandler(application.NewAuthenticator(tokens, verifier), oneEach, context.Background())

	// Bearer tokens still in OAuth verification occupy no slot.
	for _, target := range []string{toolTarget, "/mcp"} {
		go handler.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodPost, target, "Bearer forged.jwt"))
		select {
		case <-verifier.entered:
		case <-time.After(5 * time.Second):
			t.Fatalf("POST %s never reached the verifier", target)
		}
	}
	h.hold(t, handler, newRequest(http.MethodPost, toolTarget, "Bearer static-token"))
	h.hold(t, handler, newRequest(http.MethodGet, "/mcp", "Bearer static-token"))

	// With every slot taken, an unauthenticated caller still gets 401 and an authenticated one 503.
	assertStatus(t, serve(t, handler, newRequest(http.MethodPost, toolTarget, "")), http.StatusUnauthorized)
	assertStatus(t, serve(t, handler, newRequest(http.MethodPost, "/mcp", "")), http.StatusUnauthorized)
	assertBusy(t, serve(t, handler, newRequest(http.MethodPost, "/mcp", "Bearer static-token")), mcpBusy)
}

func TestLimiterEndsStreamsAfterTheirLifetime(t *testing.T) {
	h := newHeld()
	handler := h.limitedHandler(application.Authenticator{}, Limits{Requests: 2, Streams: 1, StreamLifetime: 20 * time.Millisecond}, context.Background())
	stream := h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))
	if err := h.exit(t); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("stream ended with %v, want its lifetime", err)
	}
	if _, ok := stream.Deadline(); !ok {
		t.Fatal("stream context has no deadline")
	}
	// The lifetime belongs to streams only.
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		if _, ok := h.hold(t, handler, newRequest(method, "/mcp", "")).Deadline(); ok {
			t.Fatalf("%s /mcp got the stream lifetime", method)
		}
	}
	close(h.release)
}

func TestLimiterEndsStreamsWhenClosingAndLetsRequestsDrain(t *testing.T) {
	h := newHeld()
	closing, closeStreams := context.WithCancel(context.Background())
	handler := h.limitedHandler(application.Authenticator{}, oneEach, closing)
	post := h.hold(t, handler, newRequest(http.MethodPost, toolTarget, ""))
	h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))

	closeStreams()
	if err := h.exit(t); !errors.Is(err, context.Canceled) {
		t.Fatalf("stream ended with %v, want cancellation", err)
	}
	if post.Err() != nil {
		t.Fatal("closing canceled an in-flight tool call")
	}
	close(h.release)
	if err := h.exit(t); err != nil {
		t.Fatalf("tool call ended with %v, want a normal finish", err)
	}
}
