package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

// held keeps each admitted call open until its context ends or release runs, and reports entry and exit.
// The tests run in synctest bubbles, so a check after synctest.Wait sees every request that could make progress.
type held struct {
	entered  chan context.Context
	exited   chan error
	released context.Context
	release  context.CancelFunc
}

// newHeld releases every held call when t ends, so a failed test leaves no goroutine blocked in its bubble.
func newHeld(t *testing.T) *held {
	released, release := context.WithCancel(t.Context())
	return &held{entered: make(chan context.Context, 8), exited: make(chan error, 8), released: released, release: release}
}

func (h *held) wait(ctx context.Context) error {
	h.entered <- ctx
	select {
	case <-ctx.Done():
		h.exited <- ctx.Err()
		return ctx.Err()
	case <-h.released.Done():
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
	go handler.ServeHTTP(httptest.NewRecorder(), r)
	synctest.Wait()
	select {
	case ctx := <-h.entered:
		return ctx
	default:
		t.Fatalf("%s %s was not admitted", r.Method, r.RequestURI)
		return nil
	}
}

func (h *held) exit(t *testing.T) error {
	t.Helper()
	synctest.Wait()
	select {
	case err := <-h.exited:
		return err
	default:
		t.Fatal("no held request ended")
		return nil
	}
}

// serve expects an answer without admission; an admitted request would still be waiting in held.
func serve(t *testing.T, handler http.Handler, r *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { handler.ServeHTTP(recorder, r); close(done) }()
	synctest.Wait()
	select {
	case <-done:
		return recorder
	default:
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
	synctest.Test(t, func(t *testing.T) {
		h := newHeld(t)
		handler := h.limitedHandler(application.Authenticator{}, oneEach, context.Background())
		h.hold(t, handler, newRequest(http.MethodPost, toolTarget, ""))

		assertBusy(t, serve(t, handler, newRequest(http.MethodPost, "/v1/memory/search", "")), restBusy)
		assertBusy(t, serve(t, handler, newRequest(http.MethodPost, "/mcp", "")), mcpBusy)
		// Requests the handler refuses before a tool runs need no slot.
		assertStatus(t, serve(t, handler, newRequest(http.MethodGet, "/mcp?x=1", "")), http.StatusNotFound)
		assertStatus(t, serve(t, handler, newRequest(http.MethodPut, "/mcp", "")), http.StatusMethodNotAllowed)

		// A stream uses its own slot.
		h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))

		h.release()
		synctest.Wait() // the released calls return their slots
		assertStatus(t, serve(t, handler, newRequest(http.MethodPost, toolTarget, "")), http.StatusOK)
	})
}

func TestLimiterReleasesTheSlotWhenACallPanics(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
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
	})
}

func TestLimiterRejectsStreamsBeyondTheCap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := newHeld(t)
		handler := h.limitedHandler(application.Authenticator{}, oneEach, context.Background())
		h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))

		assertBusy(t, serve(t, handler, newRequest(http.MethodGet, "/mcp", "")), mcpBusy)
		h.hold(t, handler, newRequest(http.MethodPost, "/mcp", ""))
	})
}

// pendingVerifier stands in for an authorization server that never answers.
type pendingVerifier struct{ entered, release chan struct{} }

func (v pendingVerifier) Verify(ctx context.Context, _ string) (application.OAuthIdentity, error) {
	v.entered <- struct{}{}
	select {
	case <-ctx.Done():
	case <-v.release:
	}
	return application.OAuthIdentity{}, application.ErrInvalidToken
}

func TestLimiterAdmitsOnlyAuthenticatedCallers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		tokens, err := domain.ParseStaticTokens("static-token")
		if err != nil {
			t.Fatal(err)
		}
		verifier := pendingVerifier{entered: make(chan struct{}, 4), release: make(chan struct{})}
		defer close(verifier.release)
		h := newHeld(t)
		handler := h.limitedHandler(application.NewAuthenticator(tokens, verifier), oneEach, context.Background())

		// Bearer tokens still in OAuth verification occupy no slot.
		for _, target := range []string{toolTarget, "/mcp"} {
			go handler.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodPost, target, "Bearer forged.jwt"))
			synctest.Wait()
			select {
			case <-verifier.entered:
			default:
				t.Fatalf("POST %s did not reach the verifier", target)
			}
		}
		h.hold(t, handler, newRequest(http.MethodPost, toolTarget, "Bearer static-token"))
		h.hold(t, handler, newRequest(http.MethodGet, "/mcp", "Bearer static-token"))

		// With every slot taken, an unauthenticated caller still gets 401 and an authenticated one 503.
		assertStatus(t, serve(t, handler, newRequest(http.MethodPost, toolTarget, "")), http.StatusUnauthorized)
		assertStatus(t, serve(t, handler, newRequest(http.MethodPost, "/mcp", "")), http.StatusUnauthorized)
		assertBusy(t, serve(t, handler, newRequest(http.MethodPost, "/mcp", "Bearer static-token")), mcpBusy)
	})
}

func TestLimiterEndsStreamsAfterTheirLifetime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const lifetime = 30 * time.Minute
		h := newHeld(t)
		handler := h.limitedHandler(application.Authenticator{}, Limits{Requests: 2, Streams: 1, StreamLifetime: lifetime}, context.Background())
		stream := h.hold(t, handler, newRequest(http.MethodGet, "/mcp", ""))
		synctest.Sleep(lifetime - time.Nanosecond)
		if len(h.exited) != 0 {
			t.Fatal("stream ended before its lifetime")
		}
		time.Sleep(time.Nanosecond)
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
	})
}

func TestLimiterEndsStreamsWhenClosingAndLetsRequestsDrain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := newHeld(t)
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
		h.release()
		if err := h.exit(t); err != nil {
			t.Fatalf("tool call ended with %v, want a normal finish", err)
		}
	})
}

type unavailableVerifier struct{}

func (unavailableVerifier) Verify(context.Context, string) (application.OAuthIdentity, error) {
	return application.OAuthIdentity{}, application.ErrIdentityProviderUnavailable
}

// A 401 would make every client drop a good token and sign in again while the authorization server is down.
func TestUnavailableAuthorizationServerIsNotARejectedToken(t *testing.T) {
	handler := NewHandler(Options{Authenticator: application.NewAuthenticator(nil, unavailableVerifier{}), Logger: quietLogger})
	for _, target := range []string{"/mcp", "/v1/memory/search"} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, newRequest(http.MethodPost, target, "Bearer jwt"))
		if response.Code != http.StatusServiceUnavailable || response.Header().Get("Retry-After") != "5" || response.Header().Get("WWW-Authenticate") != "" {
			t.Errorf("%s: status %d, headers %v", target, response.Code, response.Header())
		}
	}
}
