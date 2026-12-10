package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestHarnessPrintsItsURLAndAnswersInitialize(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader, writer := io.Pipe()
	ran := make(chan error, 1)
	go func() { ran <- run(ctx, writer) }()

	url, err := bufio.NewReader(reader).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	url = strings.TrimSpace(url)
	if !strings.HasPrefix(url, "http://127.0.0.1:") || !strings.HasSuffix(url, "/mcp") {
		t.Fatalf("printed URL %q, want a loopback /mcp URL", url)
	}
	request, err := http.NewRequest(http.MethodPost, url, strings.NewReader(
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json, text/event-stream")
	response, err := (&http.Client{Timeout: 5 * time.Second}).Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("initialize answered %d %s (%v)", response.StatusCode, body, err)
	}
	_, data, found := strings.Cut(string(body), "data: ")
	var message struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct{ Name string }
		}
	}
	if !found || json.Unmarshal([]byte(strings.TrimSpace(data)), &message) != nil ||
		message.Result.ProtocolVersion != "2025-11-25" || message.Result.ServerInfo.Name != "developer-memory-os" {
		t.Fatalf("initialize answered %s, want the Memory server's 2025-11-25 result", body)
	}

	cancel()
	select {
	case err := <-ran:
		if err != nil {
			t.Fatalf("run = %v after cancellation, want a clean shutdown", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not return after cancellation")
	}
}
