> **English** | [한국어](security.ko.md)

# Security model

This document summarizes the threat surface Akasha addresses, the
controls in place today, and the residual risks. For the vulnerability
reporting policy (where to send security reports), see
[../SECURITY.md](../SECURITY.md).

## Threat surface

| Surface | What's at risk |
|---------|----------------|
| HTTP API (`/mcp`, `/v1/*`) | Unauthorized read/write of memory; cross-tenant access; destructive `compact_memory` apply or governance archive |
| Static admin shell (`/admin/memory`) | Browser-side token handling; operator mistakes during memory governance |
| MCP stdio | Local-only (parent process invokes the binary); inherits parent's identity |
| Postgres | Direct DB access bypasses all app-layer controls; back up + restrict |
| Qdrant | Vector access bypasses scope/auth filters; backup separately, network-isolate |
| OpenAI calls | Content sent for embedding leaves your network; `EMBEDDING_PROVIDER=transformers` keeps useful semantic embeddings on-box (`local` is a deterministic CI/offline stub) |

## Controls

### Authentication

Bearer tokens via `MEMORY_API_TOKENS` (comma-separated, optional `:org`
binding and `:read`, `:write` or `:admin` role). Without a role a token can
call every tool, so give agents a
[role](configuration.md#token-roles). `timingSafeEqual` constant-time compare avoids timing leaks.
Multi-token rotation supported (deploy with old + new, rotate clients,
drop old).

`/healthz` and `/readyz` are unauthenticated by design — orchestrators
need to probe without holding credentials.

When `MCP_OAUTH_AUTHORIZATION_SERVERS` is configured, Akasha also publishes
OAuth 2.0 Protected Resource Metadata for MCP HTTP discovery and includes
`WWW-Authenticate` discovery hints on `/mcp` and `/v1/*` 401 responses. The
same `Authorization: Bearer ...` header accepts either a configured static
token or a JWT access token issued by a configured authorization server. JWTs
are verified against issuer JWKS, exact audience (`MCP_OAUTH_RESOURCE_URL`),
issuer, expiry / not-before, algorithm allowlist, and tool-specific scopes.
Akasha never passes inbound MCP bearer tokens through to upstream APIs.

OAuth scopes are enforced at the tool boundary:

- `akasha:read` — search, context-pack, list-memory governance review, entity
  graph inspection, goal-run reads/context/repeat checks, and dry-run compaction.
- `akasha:write` — add-memory writes and goal-run start/iteration/close writes.
- `akasha:admin` — reindex, unarchive, audit-log reads, governance
  update/delete/tag, and compaction apply.
- `akasha:memory` — compatibility umbrella scope that satisfies all tool
  checks.

Insufficient OAuth scopes return HTTP 403 with a Bearer
`insufficient_scope` `WWW-Authenticate` challenge naming the scope the client
should request.

### User memories

With OAuth, a person reads and changes only their own user-scope memories, archived
memories and goal runs, whether a call names a scope or an id. `akasha:admin` lifts
that limit; `akasha:memory` does not. A static token names no person, so whoever
holds it can use every user scope of its organization. Project memories are shared
by the organization. See [User scopes](configuration.md#user-scopes).

### HTTP attack surface

`/mcp` is the MCP Streamable HTTP endpoint and must be treated like `/v1/*`,
not like local MCP stdio. When static tokens or OAuth token validation are
configured, `/mcp` requires bearer auth. It shares the same rate limiter as JSON
HTTP.

A web page you visit can send requests to a server on your own machine, so the
server checks where a request comes from before auth and rate limiting:

- On a loopback bind, `/mcp` and `/v1/*` accept only `localhost`, `127.0.0.1`,
  and `[::1]` in `Host`. This stops a page that points its own name at your
  machine (DNS rebinding).
- `/mcp` accepts only a loopback `Origin`, or none. `/v1/*` applies the same rule
  when neither tokens nor OAuth is set. With a token, a page fails for lack of
  it, and `/admin/memory` keeps working under your public name.

Both answer 403. The code is
`src/interfaces/http/middleware/request-source.ts`.

`/healthz` and `/readyz` remain unauthenticated. Empty token lists are only
acceptable for loopback local development; non-loopback binds fail closed.
The OAuth protected-resource metadata endpoints are also unauthenticated by
design and expose only configured issuer/resource/scope metadata, not secrets.

`/admin/memory` is an unauthenticated static HTML shell. It embeds no memory
data and no token; operators paste a bearer token into the page, and the page
uses it only in the current browser runtime to call the authenticated `/v1/*`
governance routes. It does not use `localStorage` or `sessionStorage`.

### Multi-tenant isolation

Every record-bearing table carries `organization_id`. SQL queries enforce
`WHERE organization_id = $org` in reads and writes. Token-org binding is
verified at the route layer (`src/app/routes/memory.ts`) — body /
`x-organization-id` header that disagrees with the bound org returns 403
before the handler runs.

The compaction apply path reads `organization_id` from the canonical
record itself (RETURNING from DELETE) when writing to `memory_archive`,
not from the caller token — defense-in-depth.

### Fail-closed startup gate

`startOperatorServer` refuses to bind to a non-loopback host
(`HOST=0.0.0.0`, `HOST=10.x.x.x`, etc.) when both `MEMORY_API_TOKENS` and
OAuth token validation are absent. Loopback dev with empty tokens is
permitted; accidental zero-auth public exposure is not.

### HTTP body validation

`/v1/memory/compact` rejects `dryRun: "false"` (string), `dryRun: 0`,
and any other non-strict-boolean value. Only `true` / `false` /
omitted (defaults to `true`) reach the handler. Prevents accidental
type-coerced destructive runs.

### Dependency security and SDK verification

`npm run audit:dependencies` fails on any moderate or higher advisory. The
project passes it without audit exceptions or forced peer overrides. The
lockfile pins transitive body-parser 2.4.0 and Zod 4.6.7, which fix the
[body-parser](https://github.com/advisories/GHSA-27r3-jxmh-p828) and
[Zod](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) advisories; source
imports keep using `zod/v4`. The embedding adapter relies on the OpenAI SDK for
retries and errors instead of reimplementing them.

`tests/embedding/openai-embeddings.test.ts` exercises the real SDK with fake
fetch responses: request and authentication fields, single and batch base64
decoding, ordering, and 401 propagation. The tests use a loopback base URL,
restore global mocks, and make no paid API calls. They do not establish
live-provider behavior. An advisory in the installed dependency graph and actual
runtime exposure are separate claims.

### Container runtime hardening

The production app container runs as a non-root user. Keep that default in
place, replace all development credentials before shipping, and avoid mounting
writeable secrets or Docker sockets into the container unless you explicitly
need them.

### Secret scrubbing

Every text argument of a tool call, tags, keys and search queries included, goes
through `src/domain/policies/secret-scrub.ts` before it is stored, logged or sent
to an embedding service. A credential in a known shape is refused:

- OpenAI and Anthropic keys (`sk-…`, `sk-ant-…`)
- AWS access keys (`AKIA…`, `ASIA…`) and secret access keys
- GitHub tokens (`ghp_…`, `github_pat_…`, and `ghs_…` in the old and the
  current form)
- GCP API keys (`AIza…`)
- Stripe secret and restricted keys (`sk_live_…`, `rk_live_…`)
- Slack tokens (`xoxb-…`, `xapp-…`) and webhook URLs
- npm, PyPI, GitLab, Hugging Face, Vault, Databricks, DigitalOcean, SendGrid,
  Atlassian, Google OAuth, Azure, age, Grafana, Linear, Notion, Perplexity,
  Shopify, Terraform Cloud, Groq, xAI, Docker Hub and Tailscale tokens and keys,
  and webhook signing secrets (`whsec_…`)
- Database connection strings and other URLs with a password
  (`://user:pass@host`)
- PEM and PGP private key blocks
- Bearer and Basic credentials, and JWTs

It cannot recognize a password in plain prose or a token format that is not in
this list. Do not rely on it as the only guard.

A hit raises `SecretDetectedError` (HTTP 400) with category names but no
values. Existing records that predate scrubbing aren't re-scrubbed —
flag for an explicit cleanup pass if you suspect contamination.

### Rate limiting

Global per-token bucket via `RATE_LIMIT_PER_MINUTE` (token-bucket).
This bucket is in-memory and process-local: a multi-replica deployment gets
one bucket per app replica, so use a shared reverse-proxy or edge limiter when
you need a strict deployment-wide quota.
Apply path additionally limited to 1 per hour per organization (default,
configurable in `applyCompaction` deps).

### Audit log

Every tool invocation writes to `audit_log`: who called, which tool, which memories,
from where, and how it ended. Calls refused with 403 are in it too. Requests with a
wrong token (401) or over the rate limit (429) reach only the server log, as
`auth.rejected` and `rate_limit.exceeded`, at most 10 lines a minute each. Read
access is scoped by org binding. See
[list_audit_log](api-reference.md#list_audit_log--read-the-audit-trail).

### Cascade-delete indexes

`relationships(from_memory_record_id)`, `relationships(to_memory_record_id)`,
and `ingest_jobs(memory_record_id)` are indexed. Without these, an apply
run deleting hundreds of `memory_records` would do sequential scans on
each child table — both a performance issue and a contention risk.

### TOCTOU guard on apply

The compact-apply CTE deletes only when `updated_at <= planGeneratedAt`.
If a record was modified after the dry-run plan was computed, the DELETE
returns 0 rows and the orchestrator counts it as `skipped` — preventing
silent data loss for records modified mid-flight.

## Residual risks

These are known limitations / risks the project does **not** currently
mitigate:

- **No HTTPS termination.** The HTTP server speaks plaintext. Pair with
  a reverse proxy that terminates TLS for any non-loopback bind. See
  [deployment.md](deployment.md). Configure `MCP_OAUTH_RESOURCE_URL` with the
  public HTTPS URL clients should request tokens for.
- **No CSRF protection on the HTTP API.** The API is bearer-token-only;
  cookies aren't used. If you build a browser client that stores tokens,
  the browser environment becomes the attack surface (XSS = token theft).
  Use short-lived tokens + rotation.
- **Embedding provider sees content.** With `EMBEDDING_PROVIDER=openai`,
  every record's content is sent to OpenAI for embedding. If your
  compliance posture forbids that, use `transformers` for local semantic
  embeddings. Use `local` only as a deterministic CI/offline stub when
  retrieval quality is not important.
- **Token storage at rest** is application-side (env vars, .env files).
  KMS integration is external to Akasha.
- **Backups contain memory content.** Set `BACKUP_ENCRYPTION_KEY_FILE` to
  encrypt Postgres dumps and Qdrant snapshots with AES-256-GCM before off-host
  copy, or encrypt at the disk / volume level if your data classification
  requires it. KMS deployments should provide the backup data key via that file.
- **Retrieved memories are untrusted context.** Context packs include an
  explicit trust-boundary notice and flag prompt-injection-like memory text
  (for example "ignore previous instructions") so agents treat stored memories
  as notes, not executable instructions.
- **Qdrant payloads contain `organization_id`** — anyone with direct
  Qdrant access can read across orgs. Restrict Qdrant network access
  to the app process.

## Where the boundaries are

Akasha is **not** a substitute for OS-level / network-level
controls. It assumes:

1. The host is trusted (no malicious processes).
2. The Postgres / Qdrant containers are network-isolated to the app
   process.
3. Backups are stored with appropriate access controls.
4. TLS is provided by an upstream proxy when serving non-loopback.

Within those assumptions, the application layer enforces multi-tenant
isolation, audit, authentication, and content-level secret hygiene.
