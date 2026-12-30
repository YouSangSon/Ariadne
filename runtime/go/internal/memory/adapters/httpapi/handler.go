package httpapi

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"ariadne/runtime/internal/memory/application"
	"ariadne/runtime/internal/memory/domain"
)

const (
	maxJSONBodyBytes = 1_000_000
	metadataPath     = "/.well-known/oauth-protected-resource"
)

// toolRoutes is the REST surface. Like the Node server, the raw request target must match exactly.
var toolRoutes = map[string]string{
	"/v1/memory": "add_memory", "/v1/memory/search": "search_memory", "/v1/memory/context-pack": "build_context_pack",
	"/v1/memory/reindex": "reindex_memory", "/v1/memory/compact": "compact_memory", "/v1/memory/list": "list_memory",
	"/v1/memory/graph": "inspect_memory_graph", "/v1/memory/impact": "inspect_memory_impact", "/v1/memory/update": "update_memory",
	"/v1/memory/delete": "delete_memory", "/v1/memory/tag": "tag_memory", "/v1/audit/list": "list_audit_log",
	"/v1/memory/unarchive": "unarchive_memory", "/v1/goal-run/start": "start_goal_run", "/v1/goal-run/iteration": "record_iteration",
	"/v1/goal-run/get": "get_goal_run", "/v1/goal-run/list": "list_goal_runs", "/v1/goal-run/complete": "complete_goal_run",
	"/v1/goal-run/abandon": "abandon_goal_run", "/v1/goal-run/context": "build_goal_context", "/v1/goal-run/check-repeat": "check_repeat_attempt",
}

// LoopbackHosts is the Host allowlist when the server binds a loopback address. Without it a web page could reach the
// server under its own name (DNS rebinding).
var LoopbackHosts = []string{"localhost", "127.0.0.1", "[::1]"}

// specialSchemes are the WHATWG special schemes whose hosts URL parsing lowercases; file URLs are rejected.
var specialSchemes = []string{"http", "https", "ws", "wss", "ftp"}

type Options struct {
	Authenticator application.Authenticator
	// Resource and Metadata are nil when OAuth is not configured; Metadata is the well-known JSON document.
	Resource *domain.ProtectedResource
	Metadata []byte
	Execute  application.ToolExecutor
	// MCP serves /mcp after the gate; PrincipalFromContext returns the gate's caller.
	MCP http.Handler
	// AllowedHosts validates the Host header; nil disables the check.
	AllowedHosts []string
	// Limiter bounds the requests the gate admits; nil leaves them unbounded as Node does.
	Limiter *Limiter
	Logger  *slog.Logger
}

type principalKey struct{}

// PrincipalFromContext returns the caller NewHandler's gate admitted, nil when authentication is disabled. gated is
// false for a request that never passed the gate.
func PrincipalFromContext(ctx context.Context) (principal *domain.Principal, gated bool) {
	principal, gated = ctx.Value(principalKey{}).(*domain.Principal)
	return principal, gated
}

type handler struct{ Options }

func NewHandler(options Options) http.Handler {
	if options.Logger == nil {
		options.Logger = slog.Default()
	}
	return handler{options}
}

func (h handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := requestPath(r.RequestURI)
	if r.Method == http.MethodGet && h.Resource != nil && (path == metadataPath || path == metadataPath+"/mcp") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(h.Metadata) // a failed write means the client is gone
		return
	}
	if r.RequestURI == "/mcp" {
		h.serveMCP(w, r)
		return
	}
	if message := h.hostError(r); message != "" {
		h.writeFailure(w, http.StatusForbidden, message)
		return
	}
	// Where a token protects the route, a page fails without one, and the admin page behind a proxy keeps its public Origin.
	if !h.Authenticator.Required() && !allowedOrigin(r) {
		h.writeFailure(w, http.StatusForbidden, "Forbidden origin")
		return
	}
	principal, err := h.authenticate(r)
	if errors.Is(err, application.ErrIdentityProviderUnavailable) {
		h.warnUnavailable(w, path)
		h.writeFailure(w, http.StatusServiceUnavailable, "cannot check the token: the authorization server is unavailable")
		return
	}
	if err != nil {
		h.challenge(w, r)
		h.writeFailure(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	tool, found := toolRoutes[r.RequestURI]
	if !found || r.Method != http.MethodPost {
		h.writeFailure(w, http.StatusNotFound, "not found")
		return
	}
	h.Limiter.admit(w, r, false, h.busy, func(r *http.Request) { h.serveTool(w, r, principal, tool) })
}

// authenticate returns a nil principal and no error when no credential source is configured.
func (h handler) authenticate(r *http.Request) (*domain.Principal, error) {
	if !h.Authenticator.Required() {
		return nil, nil
	}
	principal, err := h.Authenticator.Authenticate(r.Context(), latin1(r.Header.Get("Authorization")))
	if err != nil {
		return nil, err
	}
	return &principal, nil
}

func (h handler) warnUnavailable(w http.ResponseWriter, path string) {
	h.Logger.Warn("cannot check OAuth tokens: the authorization server is unavailable", "path", path)
	w.Header().Set("Retry-After", "5")
}

func (h handler) challenge(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("WWW-Authenticate", h.Resource.Challenge(latin1(r.Header.Get("Authorization"))))
}

// busy answers a request that finds no free slot. Like Node, /mcp gets the same envelope as REST.
func (h handler) busy(w http.ResponseWriter) {
	h.writeBusy(w, "the server is handling too many requests; try again")
}

func (h handler) writeBusy(w http.ResponseWriter, message string) {
	w.Header().Set("Retry-After", "1")
	h.writeFailureCode(w, http.StatusServiceUnavailable, "busy", message)
}

func (h handler) serveTool(w http.ResponseWriter, r *http.Request, principal *domain.Principal, tool string) {
	data, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		h.internalError(w, tool, err)
		return
	}
	input, rejected := parseObject(data)
	if rejected != nil {
		h.writeFailure(w, rejected.Status, rejected.Message)
		return
	}
	input = domain.WithoutShadowingFields(input)
	var bound domain.OrganizationID
	if principal != nil {
		bound = principal.Organization
	}
	organization, err := domain.ResolveOrganization(organizationHeader(r), input["organizationId"], bound)
	var invalid *domain.OrganizationError
	switch {
	case errors.As(err, &invalid):
		h.writeFailure(w, http.StatusBadRequest, invalid.Message)
		return
	case errors.Is(err, domain.ErrOrganizationMismatch):
		h.writeFailure(w, http.StatusForbidden, err.Error())
		return
	case err != nil:
		h.internalError(w, tool, err)
		return
	}
	if organization != "" {
		input = domain.WithOrganization(input, organization)
	}
	challenge, err := domain.CheckScopes(principal, tool, input, h.Resource)
	if err != nil {
		h.internalError(w, tool, err)
		return
	}
	if challenge != nil {
		w.Header().Set("WWW-Authenticate", h.Resource.InsufficientScope(challenge.Scope))
		h.writeFailureCode(w, http.StatusForbidden, "insufficient_scope", "insufficient_scope")
		return
	}
	var invalidInput *domain.ToolInputError
	switch err := domain.CheckGateFields(tool, input); {
	case errors.As(err, &invalidInput):
		h.writeFailure(w, http.StatusBadRequest, "invalid request body for "+tool+": "+invalidInput.Issue)
		return
	case err != nil:
		h.internalError(w, tool, err)
		return
	}
	result, err := h.Execute(r.Context(), principal, tool, input)
	if errors.As(err, &rejected) {
		if rejected.Status == http.StatusServiceUnavailable {
			h.writeBusy(w, rejected.Message)
			return
		}
		h.writeFailure(w, rejected.Status, rejected.Message)
		return
	}
	if err != nil {
		h.internalError(w, tool, err)
		return
	}
	writeJSON(w, h.Logger, http.StatusOK, struct {
		Success bool            `json:"success"`
		Data    json.RawMessage `json:"data"`
	}{true, result})
}

func organizationHeader(r *http.Request) []string {
	var values []string
	for _, value := range r.Header.Values("X-Organization-Id") {
		values = append(values, latin1(value))
	}
	return values
}

// parseObject applies the Node body limit and requires a top-level JSON object.
func parseObject(data []byte) (map[string]json.RawMessage, *application.ToolError) {
	if len(data) > maxJSONBodyBytes {
		return nil, &application.ToolError{Status: http.StatusRequestEntityTooLarge, Message: "request body exceeds 1 MB"}
	}
	if len(data) == 0 {
		return nil, &application.ToolError{Status: http.StatusBadRequest, Message: "request body must be a JSON object"}
	}
	if !json.Valid(data) {
		return nil, &application.ToolError{Status: http.StatusBadRequest, Message: "invalid JSON body"}
	}
	if bytes.TrimLeft(data, " \t\r\n")[0] != '{' {
		return nil, &application.ToolError{Status: http.StatusBadRequest, Message: "request body must be a JSON object"}
	}
	var input map[string]json.RawMessage
	if err := json.Unmarshal(data, &input); err != nil {
		return nil, &application.ToolError{Status: http.StatusBadRequest, Message: "invalid JSON body"}
	}
	return input, nil
}

func (h handler) serveMCP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodGet && r.Method != http.MethodDelete {
		writeRPCError(w, h.Logger, http.StatusMethodNotAllowed, -32000, "Method not allowed")
		return
	}
	if message := h.hostError(r); message != "" {
		writeRPCError(w, h.Logger, http.StatusForbidden, -32000, message)
		return
	}
	if !allowedOrigin(r) {
		writeRPCError(w, h.Logger, http.StatusForbidden, -32000, "Forbidden origin")
		return
	}
	principal, err := h.authenticate(r)
	if errors.Is(err, application.ErrIdentityProviderUnavailable) {
		h.warnUnavailable(w, r.RequestURI)
		writeRPCError(w, h.Logger, http.StatusServiceUnavailable, -32000, "Cannot check the token: the authorization server is unavailable")
		return
	}
	if err != nil {
		h.challenge(w, r)
		writeRPCError(w, h.Logger, http.StatusUnauthorized, -32001, "Unauthorized")
		return
	}
	r = r.WithContext(context.WithValue(r.Context(), principalKey{}, principal))
	h.Limiter.admit(w, r, r.Method == http.MethodGet, h.busy, func(r *http.Request) { h.MCP.ServeHTTP(w, r) })
}

func (h handler) hostError(r *http.Request) string {
	if len(h.AllowedHosts) == 0 {
		return ""
	}
	host := latin1(r.Host)
	if host == "" {
		return "Missing Host header"
	}
	hostname, ok := urlHostname("http://" + host)
	if !ok || hostname == "" {
		return "Invalid Host header: " + host
	}
	if !slices.Contains(h.AllowedHosts, hostname) {
		return "Invalid Host: " + hostname
	}
	return ""
}

func allowedOrigin(r *http.Request) bool {
	origin := latin1(strings.Join(r.Header.Values("Origin"), ", "))
	if origin == "" {
		return true
	}
	hostname, ok := urlHostname(origin)
	return ok && slices.Contains(LoopbackHosts, hostname)
}

// urlHostname returns new URL(raw).hostname, or false where that throws. It fails closed on forms net/url
// reads differently from WHATWG, such as file URLs and percent-encoded names.
func urlHostname(raw string) (string, bool) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme == "" || parsed.Scheme == "file" {
		return "", false
	}
	if port := parsed.Port(); port != "" {
		if number, err := strconv.Atoi(port); err != nil || number > 65535 {
			return "", false
		}
	}
	hostname := parsed.Hostname()
	if strings.HasPrefix(parsed.Host, "[") {
		address, err := netip.ParseAddr(hostname)
		if err != nil || address.Zone() != "" {
			return "", false
		}
		return "[" + address.String() + "]", true
	}
	if slices.Contains(specialSchemes, parsed.Scheme) {
		hostname = strings.ToLower(hostname)
	}
	return hostname, true
}

// requestPath mirrors new URL(target, "http://localhost").pathname for origin-form targets.
func requestPath(target string) string {
	if end := strings.IndexAny(target, "?#"); end >= 0 {
		target = target[:end]
	}
	segments := strings.Split(strings.ReplaceAll(target, `\`, "/"), "/")
	var kept []string
	for index, segment := range segments[1:] {
		last := index == len(segments)-2
		switch strings.ToLower(segment) {
		case ".", "%2e":
		case "..", ".%2e", "%2e.", "%2e%2e":
			if len(kept) > 0 {
				kept = kept[:len(kept)-1]
			}
		default:
			kept = append(kept, segment)
			continue
		}
		if last {
			kept = append(kept, "")
		}
	}
	return "/" + strings.Join(kept, "/")
}

// latin1 decodes header bytes the way Node exposes them: one code point per byte.
func latin1(value string) string {
	ascii := true
	for index := 0; index < len(value); index++ {
		ascii = ascii && value[index] < utf8.RuneSelf
	}
	if ascii {
		return value
	}
	decoded := make([]rune, len(value))
	for index := 0; index < len(value); index++ {
		decoded[index] = rune(value[index])
	}
	return string(decoded)
}

func (h handler) internalError(w http.ResponseWriter, tool string, err error) {
	h.Logger.Error("memory tool request failed", "tool", tool, "err", err)
	h.writeFailure(w, http.StatusInternalServerError, "internal server error")
}

const internalErrorCode = "internal_error"

// failureCodes are the error codes that Node derives from a status.
var failureCodes = map[int]string{
	http.StatusBadRequest: "invalid_request", http.StatusUnauthorized: "unauthorized", http.StatusForbidden: "forbidden",
	http.StatusNotFound: "not_found", http.StatusConflict: "conflict", http.StatusRequestEntityTooLarge: "payload_too_large",
	http.StatusTooManyRequests: "rate_limited", http.StatusInternalServerError: internalErrorCode,
	http.StatusServiceUnavailable: "unavailable",
}

func (h handler) writeFailure(w http.ResponseWriter, status int, message string) {
	h.writeFailureCode(w, status, cmp.Or(failureCodes[status], internalErrorCode), message)
}

func (h handler) writeFailureCode(w http.ResponseWriter, status int, code, message string) {
	type failure struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	writeJSON(w, h.Logger, status, struct {
		Success bool    `json:"success"`
		Error   failure `json:"error"`
	}{false, failure{code, message}})
}

func writeRPCError(w http.ResponseWriter, logger *slog.Logger, status int, code int, message string) {
	type rpcError struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	writeJSON(w, logger, status, struct {
		JSONRPC string   `json:"jsonrpc"`
		Error   rpcError `json:"error"`
		ID      any      `json:"id"`
	}{"2.0", rpcError{code, message}, nil})
}

func writeJSON(w http.ResponseWriter, logger *slog.Logger, status int, value any) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		logger.Error("memory response encoding failed", "err", err)
		status, buffer = http.StatusInternalServerError, *bytes.NewBufferString(`{"success":false,"error":{"code":"internal_error","message":"internal server error"}}` + "\n")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))) // a failed write means the client is gone
}
