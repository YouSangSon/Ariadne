// Package composition assembles the Go Memory HTTP server the way Node startOperatorServer does.
package composition

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"time"

	"ariadne/runtime/internal/memory/adapters/httpapi"
	"ariadne/runtime/internal/memory/adapters/oauth"
	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

// Node http.Server defaults: headersTimeout, requestTimeout, keepAliveTimeout and --max-http-header-size.
const (
	readHeaderTimeout = 60 * time.Second
	readTimeout       = 300 * time.Second
	idleTimeout       = 5 * time.Second
	maxHeaderBytes    = 16 << 10
)

// writeTimeout bounds a non-stream response, which Node leaves open, so a client that never reads cannot hold a
// request slot. A GET /mcp stream renews its write deadline at every keep-alive.
const writeTimeout = 300 * time.Second

// DefaultLimits fill the zero fields of Config.Limits.
var DefaultLimits = httpapi.Limits{Requests: 16, Streams: 16, StreamLifetime: 30 * time.Minute}

const defaultShutdownGrace = 10 * time.Second

type Config struct {
	Host   string
	Port   int
	Tokens []domain.StaticToken
	// OAuth publishes the protected resource metadata and its challenges; nil turns them off.
	OAuth *oauth.Config
	// Verifier authenticates OAuth bearer tokens, normally oauth.NewVerifier(OAuth.Verifier, client, time.Now).
	// nil accepts static tokens only.
	Verifier application.OAuthVerifier
	// Execute runs authorized tool calls for REST and MCP alike.
	Execute application.ToolExecutor
	Logger  *slog.Logger
	// Limits takes DefaultLimits and ShutdownGrace takes 10 seconds where zero.
	Limits        httpapi.Limits
	ShutdownGrace time.Duration
}

type Server struct {
	http         *http.Server
	listener     net.Listener
	logger       *slog.Logger
	grace        time.Duration
	closeStreams context.CancelFunc
}

// listen is net.Listen. Tests replace it to get a bound address the system resolver would not give them.
var listen = net.Listen

// Listen checks the bind before it opens the port, and the bound address before it returns, so a misconfigured
// server never serves a request.
func Listen(c Config) (*Server, error) {
	server, err := assemble(c)
	if err != nil {
		return nil, err
	}
	listener, err := listen("tcp", net.JoinHostPort(c.Host, strconv.Itoa(c.Port)))
	if err == nil {
		if err = checkBoundAddress(c, listener.Addr()); err != nil {
			_ = listener.Close()
		}
	}
	if err != nil {
		server.closeStreams()
		return nil, err
	}
	server.listener = listener
	return server, nil
}

// checkBoundAddress applies the bind policy to the address the listener got. assemble checked the configured host,
// but the system resolves a name such as localhost and may map it to a reachable address.
func checkBoundAddress(c Config, bound net.Addr) error {
	ip := bound.(*net.TCPAddr).IP // Listen opens TCP
	if ip.IsLoopback() {
		return nil // all of 127.0.0.0/8 and ::1; the host policy names only 127.0.0.1 of them
	}
	if err := checkBind(c, ip.String()); err != nil {
		return fmt.Errorf("host %s bound %s: %w", c.Host, bound, err)
	}
	return nil
}

func checkBind(c Config, host string) error {
	if err := domain.CheckPublishedToken(c.Tokens, host); err != nil {
		return err
	}
	return domain.CheckBindAuthentication(len(c.Tokens), host, c.Verifier != nil)
}

func assemble(c Config) (*Server, error) {
	if err := checkBind(c, c.Host); err != nil {
		return nil, err
	}
	if c.Execute == nil {
		return nil, errors.New("memory server needs a tool executor")
	}
	if c.Limits.Requests < 0 || c.Limits.Streams < 0 || c.Limits.StreamLifetime < 0 || c.ShutdownGrace < 0 {
		return nil, errors.New("memory server limits must not be negative")
	}
	logger := cmp.Or(c.Logger, slog.Default())
	authenticator := application.NewAuthenticator(c.Tokens, c.Verifier)
	if !authenticator.Required() {
		logger.Warn("MEMORY_API_TOKENS not set — bearer auth is disabled", "event", "auth.disabled")
	}
	execute := application.WithVisibleText(c.Execute)
	options := httpapi.Options{Authenticator: authenticator, Execute: execute, Logger: logger}
	if c.OAuth != nil {
		resource := c.OAuth.ProtectedResource()
		metadata, err := json.Marshal(c.OAuth.Metadata)
		if err != nil {
			return nil, err
		}
		options.Resource, options.Metadata = &resource, metadata
	}
	if domain.IsLoopbackHost(c.Host) {
		options.AllowedHosts = httpapi.LoopbackHosts // Node's DNS rebinding defense for a loopback bind
	}
	// MCP tool calls share the REST executor and resource, so insufficient_scope names the gate's metadata URL.
	options.MCP = httpapi.NewMCPHandler(application.ToolCaller{Execute: execute, Resource: options.Resource}, logger)

	limits := httpapi.Limits{
		Requests:       cmp.Or(c.Limits.Requests, DefaultLimits.Requests),
		Streams:        cmp.Or(c.Limits.Streams, DefaultLimits.Streams),
		StreamLifetime: cmp.Or(c.Limits.StreamLifetime, DefaultLimits.StreamLifetime),
	}
	closing, closeStreams := context.WithCancel(context.Background())
	options.Limiter = httpapi.NewLimiter(limits, closing)
	return &Server{
		http: &http.Server{
			Handler:           httpapi.NewHandler(options),
			ReadHeaderTimeout: readHeaderTimeout,
			ReadTimeout:       readTimeout,
			WriteTimeout:      writeTimeout,
			IdleTimeout:       idleTimeout,
			MaxHeaderBytes:    maxHeaderBytes,
			ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelError),
		},
		logger:       logger,
		grace:        cmp.Or(c.ShutdownGrace, defaultShutdownGrace),
		closeStreams: closeStreams,
	}, nil
}

func (s *Server) Addr() net.Addr { return s.listener.Addr() }

// Serve answers requests until ctx ends, then shuts down. Streams end at once; other connections get the grace to
// finish before they close. A clean drain returns nil; DeadlineExceeded means some connection outlived the grace,
// which may be a client that never sent its request body rather than a tool call. Serve does not wait for
// handlers still running after the close, so the executor must honor its context.
func (s *Server) Serve(ctx context.Context) error {
	s.logger.Info("developer-memory-os listening on http://"+s.listener.Addr().String(), "event", "http.listening")
	served := make(chan error, 1)
	go func() { served <- s.http.Serve(s.listener) }()
	select {
	case err := <-served:
		s.closeStreams()
		_ = s.http.Close() // the listener failed; open connections must not keep serving
		return err
	case <-ctx.Done():
	}
	s.closeStreams()
	shutdown, cancel := context.WithTimeout(context.Background(), s.grace)
	defer cancel()
	err := s.http.Shutdown(shutdown)
	if err != nil {
		_ = s.http.Close() // drops the busy connections, which cancels their request contexts
	}
	<-served // http.ErrServerClosed
	return err
}
