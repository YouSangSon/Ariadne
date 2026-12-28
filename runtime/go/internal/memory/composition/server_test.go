package composition

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ariadne/runtime/internal/memory/adapters/httpapi"
	"ariadne/runtime/internal/memory/domain"
)

func noExecutor(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(`{}`), nil
}

func TestListenRefusesAnUnauthenticatedRemoteBind(t *testing.T) {
	server, err := Listen(Config{Host: "0.0.0.0", Execute: noExecutor})
	want := domain.CheckBindAuthentication(0, "0.0.0.0", false)
	if server != nil || err == nil || err.Error() != want.Error() {
		t.Fatalf("Listen = %v, %v; want the bind refusal %q", server, err, want)
	}
}

func TestListenRefusesThePublishedExampleTokenOnARemoteBind(t *testing.T) {
	tokens, err := domain.ParseStaticTokens("generated,local-dev-token")
	if err != nil {
		t.Fatal(err)
	}
	if server, err := Listen(Config{Host: "0.0.0.0", Tokens: tokens, Verifier: stubVerifier{}, Execute: noExecutor}); server != nil || err == nil || !strings.Contains(err.Error(), "local-dev-token") {
		t.Fatalf("Listen = %v, %v; want the refusal of the example token", server, err)
	}
	if err := checkBind(Config{Tokens: tokens}, "127.0.0.1"); err != nil {
		t.Fatalf("loopback bind: %v", err)
	}
}

func TestBoundAddressMustBeLoopbackOnlyWithoutAuthentication(t *testing.T) {
	tokens, err := domain.ParseStaticTokens("alpha")
	if err != nil {
		t.Fatal(err)
	}
	open := Config{Host: "localhost"}
	for _, c := range []struct {
		config  Config
		ip      string
		refused bool
	}{
		{open, "127.0.0.1", false},
		{open, "127.0.0.2", false},
		{open, "::1", false},
		{open, "::ffff:127.0.0.1", false},
		{open, "0.0.0.0", true},
		{open, "::", true},
		{open, "192.0.2.1", true},
		{Config{Host: "localhost", Tokens: tokens}, "0.0.0.0", false},
		{Config{Host: "localhost", Verifier: stubVerifier{}}, "0.0.0.0", false},
	} {
		err := checkBoundAddress(c.config, &net.TCPAddr{IP: net.ParseIP(c.ip), Port: 8080})
		if refused := err != nil; refused != c.refused {
			t.Errorf("%d tokens, verifier %v, bound %s: refused = %v (%v), want %v", len(c.config.Tokens), c.config.Verifier != nil, c.ip, refused, err, c.refused)
		}
	}
}

// wildcardListener reports the wildcard address, as a listener would when the system maps localhost to 0.0.0.0.
type wildcardListener struct{ net.Listener }

func (wildcardListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4zero, Port: 8080} }

func TestListenClosesAnUnauthenticatedListenerThatBoundANonLoopbackAddress(t *testing.T) {
	var opened net.Listener
	defer func(original func(string, string) (net.Listener, error)) { listen = original }(listen)
	listen = func(network, _ string) (net.Listener, error) {
		var err error
		opened, err = net.Listen(network, "127.0.0.1:0")
		return wildcardListener{opened}, err
	}
	server, err := Listen(Config{Host: "localhost", Execute: noExecutor})
	if server != nil || err == nil {
		t.Fatalf("Listen = %v, %v; want a refusal of the wildcard bind", server, err)
	}
	if err := opened.Close(); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("closing the refused listener again = %v; Listen left it open", err)
	}
	tokens, err := domain.ParseStaticTokens("alpha")
	if err != nil {
		t.Fatal(err)
	}
	server, err = Listen(Config{Host: "localhost", Tokens: tokens, Execute: noExecutor})
	if err != nil {
		t.Fatalf("Listen with a token = %v; authentication allows any bound address", err)
	}
	_ = server.listener.Close()
	server.closeStreams()
}

func TestListenRequiresAnExecutor(t *testing.T) {
	if server, err := Listen(Config{Host: "127.0.0.1"}); server != nil || err == nil {
		t.Fatalf("Listen without an executor = %v, %v", server, err)
	}
}

func TestListenRejectsNegativeLimits(t *testing.T) {
	for _, c := range []Config{
		{Limits: httpapi.Limits{Requests: -1}},
		{Limits: httpapi.Limits{Streams: -1}},
		{Limits: httpapi.Limits{StreamLifetime: -time.Second}},
		{ShutdownGrace: -time.Second},
	} {
		c.Host, c.Execute = "127.0.0.1", noExecutor
		if server, err := Listen(c); server != nil || err == nil {
			t.Errorf("Listen(%+v) = %v, %v; want a refusal", c, server, err)
		}
	}
}

func TestListenWarnsOnlyWhenAuthenticationIsDisabled(t *testing.T) {
	tokens, err := domain.ParseStaticTokens("alpha")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		tokens []domain.StaticToken
		warned bool
	}{{nil, true}, {tokens, false}} {
		var log bytes.Buffer
		if _, err := assemble(Config{Host: "127.0.0.1", Tokens: c.tokens, Execute: noExecutor, Logger: slog.New(slog.NewJSONHandler(&log, nil))}); err != nil {
			t.Fatal(err)
		}
		if warned := strings.Contains(log.String(), `"level":"WARN"`) && strings.Contains(log.String(), `"event":"auth.disabled"`); warned != c.warned {
			t.Errorf("%d tokens: auth.disabled warning = %v, want %v; log %s", len(c.tokens), warned, c.warned, log.String())
		}
	}
}

func TestMCPHostAllowlistFollowsTheBindAddress(t *testing.T) {
	tokens, err := domain.ParseStaticTokens("alpha")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		host string
		want int
	}{{"127.0.0.1", http.StatusForbidden}, {"localhost", http.StatusForbidden}, {"0.0.0.0", http.StatusNotAcceptable}} {
		server, err := assemble(Config{Host: c.host, Tokens: tokens, Execute: noExecutor})
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader("{}"))
		request.Host = "evil.example"
		request.Header.Set("Authorization", "Bearer alpha")
		recorder := httptest.NewRecorder()
		server.http.Handler.ServeHTTP(recorder, request)
		if recorder.Code != c.want {
			t.Errorf("bind %s, Host evil.example: %d %s, want %d", c.host, recorder.Code, recorder.Body, c.want)
		}
	}
}

// blockingExecutor holds each tool call until release closes or the call's context ends.
type blockingExecutor struct {
	entered  chan struct{}
	release  chan struct{}
	canceled chan error
}

func newBlockingExecutor() *blockingExecutor {
	return &blockingExecutor{entered: make(chan struct{}, 32), release: make(chan struct{}), canceled: make(chan error, 32)}
}

func (b *blockingExecutor) execute(ctx context.Context, _ *domain.Principal, _ string, _ map[string]json.RawMessage) (json.RawMessage, error) {
	b.entered <- struct{}{}
	select {
	case <-b.release:
		return json.RawMessage(`{"done":true}`), nil
	case <-ctx.Done():
		b.canceled <- ctx.Err()
		return nil, ctx.Err()
	}
}

func receive[T any](t *testing.T, channel <-chan T, what string) T {
	t.Helper()
	select {
	case value := <-channel:
		return value
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
		var zero T
		return zero
	}
}

// startServer listens on an ephemeral loopback port and serves until the returned cancel runs.
func startServer(t *testing.T, config Config) (string, context.CancelFunc, <-chan error) {
	t.Helper()
	config.Host = "127.0.0.1"
	config.Logger = slog.New(slog.DiscardHandler)
	server, err := Listen(config)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() {
		served <- server.Serve(ctx)
		close(served) // a test that already received the result leaves cleanup a closed channel
	}()
	t.Cleanup(func() {
		cancel()
		<-served
	})
	return "http://" + server.Addr().String(), cancel, served
}

// openStream opens the standalone GET /mcp stream and returns its body once the headers arrive.
func openStream(t *testing.T, base string) io.ReadCloser {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, base+"/mcp", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Accept", "text/event-stream")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("stream answered %d", response.StatusCode)
	}
	return response.Body
}

// postTool sends a REST tool call in the background and returns its status.
func postTool(t *testing.T, base string) <-chan int {
	t.Helper()
	status := make(chan int, 1)
	go func() {
		response, err := http.Post(base+"/v1/goal-run/list", "application/json", strings.NewReader(`{"projectKey":"p"}`))
		if err != nil {
			status <- 0
			return
		}
		_, _ = io.Copy(io.Discard, response.Body)
		_ = response.Body.Close()
		status <- response.StatusCode
	}()
	return status
}

func TestServeEndsStreamsAndDrainsRequestsOnShutdown(t *testing.T) {
	executor := newBlockingExecutor()
	base, shutdown, served := startServer(t, Config{Execute: executor.execute})
	stream := openStream(t, base)
	status := postTool(t, base)
	receive(t, executor.entered, "the tool call")

	shutdown()
	streamEnded := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, stream)
		streamEnded <- err
	}()
	if err := receive(t, streamEnded, "the stream to end"); err != nil {
		t.Fatalf("stream ended with %v, want a clean end", err)
	}
	select {
	case err := <-served:
		t.Fatalf("Serve returned %v while a tool call was running", err)
	case <-time.After(50 * time.Millisecond):
	}

	close(executor.release)
	if got := receive(t, status, "the tool response"); got != http.StatusOK {
		t.Fatalf("draining tool call answered %d", got)
	}
	if err := receive(t, served, "Serve to return"); err != nil {
		t.Fatalf("Serve = %v after a clean drain", err)
	}
}

func TestServeCancelsRequestsAfterTheShutdownGrace(t *testing.T) {
	executor := newBlockingExecutor()
	base, shutdown, served := startServer(t, Config{Execute: executor.execute, ShutdownGrace: 50 * time.Millisecond})
	postTool(t, base)
	receive(t, executor.entered, "the tool call")

	shutdown()
	if err := receive(t, served, "Serve to return"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Serve = %v, want the grace deadline", err)
	}
	if err := receive(t, executor.canceled, "the tool call to be canceled"); !errors.Is(err, context.Canceled) {
		t.Fatalf("tool call ended with %v, want cancellation", err)
	}
}

func TestConfigLimitsReachTheHandler(t *testing.T) {
	executor := newBlockingExecutor()
	server, err := assemble(Config{Host: "127.0.0.1", Execute: executor.execute, Limits: httpapi.Limits{Requests: 1}, Logger: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	call := func() *http.Request {
		request := httptest.NewRequest(http.MethodPost, "/v1/goal-run/list", strings.NewReader(`{"projectKey":"p"}`))
		request.Host = "127.0.0.1"
		return request
	}
	go server.http.Handler.ServeHTTP(httptest.NewRecorder(), call())
	receive(t, executor.entered, "the tool call")
	defer close(executor.release)
	answered := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		recorder := httptest.NewRecorder()
		server.http.Handler.ServeHTTP(recorder, call())
		answered <- recorder
	}()
	select {
	case <-executor.entered:
		t.Fatal("a second call reached the executor with one request slot")
	case recorder := <-answered:
		if recorder.Code != http.StatusServiceUnavailable {
			t.Fatalf("second call with one request slot answered %d %s", recorder.Code, recorder.Body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("second call never answered")
	}
}

// getStatus sends GET /mcp as a stream client and returns the status once the headers arrive.
func getStatus(t *testing.T, base string) (int, io.ReadCloser) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, base+"/mcp", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Accept", "text/event-stream")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, response.Body
}

func TestDefaultLimitsApply(t *testing.T) {
	executor := newBlockingExecutor()
	base, _, _ := startServer(t, Config{Execute: executor.execute})
	defer close(executor.release)
	for range DefaultLimits.Requests {
		postTool(t, base)
		receive(t, executor.entered, "a tool call within the default limit")
	}
	if got := receive(t, postTool(t, base), "the call beyond the default limit"); got != http.StatusServiceUnavailable {
		t.Fatalf("call %d answered %d, want 503", DefaultLimits.Requests+1, got)
	}
	for range DefaultLimits.Streams {
		defer openStream(t, base).Close()
	}
	status, body := getStatus(t, base)
	_ = body.Close()
	if status != http.StatusServiceUnavailable {
		t.Fatalf("stream %d answered %d, want 503", DefaultLimits.Streams+1, status)
	}
}

func TestServeStopsServingWhenTheListenerFails(t *testing.T) {
	server, err := Listen(Config{Host: "127.0.0.1", Execute: noExecutor, Logger: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	served := make(chan error, 1)
	go func() { served <- server.Serve(context.Background()) }()
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	call := func() error {
		response, err := client.Post("http://"+server.Addr().String()+"/v1/goal-run/list", "application/json", strings.NewReader(`{"projectKey":"p"}`))
		if err != nil {
			return err
		}
		_, _ = io.Copy(io.Discard, response.Body)
		return response.Body.Close()
	}
	if err := call(); err != nil { // leaves a keep-alive connection open
		t.Fatal(err)
	}

	_ = server.listener.Close()
	if err := receive(t, served, "Serve to return"); err == nil {
		t.Fatal("Serve returned nil after its listener failed")
	}
	if err := call(); err == nil {
		t.Fatal("an open connection kept serving after Serve returned")
	}
}
