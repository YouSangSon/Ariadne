// Command memory-conformance serves the composed Go Memory server for the MCP conformance suite. It is dev tooling,
// not a product entrypoint: tool calls reach a stub, and authentication is off because the bind is loopback.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"ariadne/runtime/internal/memory/composition"
	"ariadne/runtime/internal/memory/domain"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "memory-conformance:", err)
		os.Exit(1)
	}
}

// stubResult answers every authorized tool call, so the suite sees the server's own MCP behavior and no database.
func stubResult(context.Context, *domain.Principal, string, map[string]json.RawMessage) (json.RawMessage, error) {
	return json.RawMessage(`{"stub":true}`), nil
}

// run prints the MCP URL on an ephemeral loopback port, then serves until ctx ends.
func run(ctx context.Context, stdout io.Writer) error {
	server, err := composition.Listen(composition.Config{
		Host:    "127.0.0.1",
		Execute: stubResult,
		Logger:  slog.New(slog.NewTextHandler(os.Stderr, nil)),
	})
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(stdout, "http://%s/mcp\n", server.Addr()); err != nil {
		return err
	}
	return server.Serve(ctx)
}
