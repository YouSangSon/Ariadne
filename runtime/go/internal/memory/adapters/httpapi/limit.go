package httpapi

import (
	"context"
	"net/http"
	"time"
)

// Limits bounds work the Node server leaves unbounded.
type Limits struct {
	// Requests caps concurrent requests other than GET /mcp streams. Each may hold a 1 MB body and a tool response.
	Requests int
	// Streams caps concurrent GET /mcp streams. StreamLifetime ends each one; MCP clients reopen a closed stream.
	Streams        int
	StreamLifetime time.Duration
}

// Limiter holds the request and stream slots. NewHandler takes one only after the gate admits the caller, so
// requests that fail or are still verifying authentication never crowd out authenticated ones.
type Limiter struct {
	requests, streams chan struct{}
	lifetime          time.Duration
	closing           context.Context
}

// NewLimiter ends every stream when closing is canceled, so a graceful shutdown does not wait for clients that
// never leave; other requests keep their context and drain.
func NewLimiter(limits Limits, closing context.Context) *Limiter {
	return &Limiter{
		requests: make(chan struct{}, limits.Requests),
		streams:  make(chan struct{}, limits.Streams),
		lifetime: limits.StreamLifetime,
		closing:  closing,
	}
}

// admit runs serve in a free slot, or answers 503 through busy. A nil Limiter admits every request.
func (l *Limiter) admit(w http.ResponseWriter, r *http.Request, stream bool, busy func(), serve func(*http.Request)) {
	if l == nil {
		serve(r)
		return
	}
	slots := l.requests
	if stream {
		slots = l.streams
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		w.Header().Set("Retry-After", "1")
		busy()
		return
	}
	if stream {
		ctx, cancel := context.WithTimeout(r.Context(), l.lifetime)
		defer cancel()
		defer context.AfterFunc(l.closing, cancel)()
		r = r.WithContext(ctx)
	}
	serve(r)
}
