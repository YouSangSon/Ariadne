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
To change a token without an outage, see
[Replace a token](configuration.md#replace-a-token).

`/healthz` and `/readyz` are unauthenticated by design — orchestrators
need to probe without holding credentials. They name the version and the failed
check, and no host, account or driver message.

When `MCP_OAUTH_AUTHORIZATION_SERVERS` is configured, Akasha also publishes
OAuth 2.0 Protected Resource Metadata for MCP HTTP discovery and names it in the
`WWW-Authenticate` header of a 401. Every 401 has that header, with
`error="invalid_token"` when the request sent a token. The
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

A call beyond the scopes of an OAuth token or the role of a static token returns
HTTP 403 on `/v1/*` and `/mcp`, with a Bearer `insufficient_scope`
`WWW-Authenticate` challenge naming the scope the client should request. When one
call of an MCP batch lacks a scope, the whole batch is refused and nothing in it
runs. Reading an MCP resource without the scope returns an MCP error with HTTP 200.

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
governance routes. It does not use `localStorage` or `sessionStorage`. Its
Content-Security-Policy stops other sites from embedding it and lets it call only
the server that it came from, and browsers do not store it (`Cache-Control: no-store`).

### Multi-tenant isolation

Every record-bearing table carries `organization_id`. SQL queries enforce
`WHERE organization_id = $org` in reads and writes. Token-org binding is
verified before the tool runs
(`src/interfaces/http/middleware/organization-resolution.ts`). When the body or the
`x-organization-id` header names another org than the token, `/v1/*` returns 403
and `/mcp` returns a tool error with HTTP 200.

The compaction apply path reads `organization_id` from the canonical
record itself (RETURNING from DELETE) when writing to `memory_archive`,
not from the caller token — defense-in-depth.

### Fail-closed startup gate

`startOperatorServer` refuses to bind to a non-loopback host
(`HOST=0.0.0.0`, `HOST=10.x.x.x`, etc.) when both `MEMORY_API_TOKENS` and
OAuth token validation are absent. Loopback dev with empty tokens is
permitted; accidental zero-auth public exposure is not.

On a non-loopback host the server also logs the warning `auth.weak_tokens` at start
when a static token has no organization or is shorter than 32 characters. It still
starts, and the log holds the number of such tokens, not the tokens.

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
`MAX_TOOL_CALLS_IN_PROGRESS` limits all callers together: above it the server refuses
the call at once as busy. A request without a valid token never takes a place.
Apply path additionally limited to 1 per hour per organization (default,
configurable in `applyCompaction` deps).

### Audit log

Every tool invocation writes to `audit_log`: who called, which tool, which memories,
from where, and how it ended. Calls refused for a missing scope or another
organization are in it too. Requests with a
wrong token (401), over the rate limit (429) or refused as busy (above
`MAX_TOOL_CALLS_IN_PROGRESS`) reach only the server log, as `auth.rejected`,
`rate_limit.exceeded` and `tool.overloaded`, at most 10 lines a minute each. Read
access is scoped by org binding. See
[list_audit_log](api-reference.md#list_audit_log--read-the-audit-trail).

The address in a row is the other end of the network connection. Behind a reverse
proxy that is the proxy, for every row. The server does not read `X-Forwarded-For`,
which any client can write. To find the client, look in the access log of the proxy
at the same time, or log the `x-request-id` response header there: the row holds the
same ID.

### Database user

By default the service connects as the owner of the tables. Someone who takes over
the service can then also change the audit log. Give the service its own user, which
can read and add audit rows but not change them, and which cannot create or drop
tables. Run `Ariadne memory migrate` as the owner first, then this as the same owner:

```sql
CREATE ROLE ariadne_service LOGIN PASSWORD 'choose-a-password';
-- PostgreSQL 14 and older let everybody create tables here.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ariadne_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ariadne_service;
-- pg_dump also has to read the sequences.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ariadne_service;
REVOKE UPDATE, DELETE ON audit_log FROM ariadne_service;
REVOKE INSERT, UPDATE, DELETE ON applied_schema FROM ariadne_service;
-- For the tables of later releases, when the same owner migrates.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ariadne_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ariadne_service;
```

Then set `DATABASE_URL` of the service to `ariadne_service`. With Compose, put
`COMPOSE_DATABASE_URL=postgres://user:pass@postgres:5432/memory_os` in `.env`, with
`ariadne_service` and its password in place of `user` and `pass`, and run
`docker compose up -d app`. To see which user the service has, run
`SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database()`.

Before each new release, run the migrate command with `MIGRATION_DATABASE_URL` set to the
owner. With Compose, put `postgres://user:pass@postgres:5432/memory_os`, with the owner in
place of `user` and `pass`, into that variable, and pass on only its name. The process
list of the host would show a password in the command:

```bash
read -rs MIGRATION_DATABASE_URL && export MIGRATION_DATABASE_URL   # paste the URL
docker compose run --rm -e MIGRATION_DATABASE_URL app npm run db:migrate
unset MIGRATION_DATABASE_URL
```

If you forget it, the service does not start and its error names the command.

- Set `MIGRATION_DATABASE_URL` only where you run the migrate command, not in the
  service.
- With `VECTOR_BACKEND=pgvector`, set it and the `EMBEDDING_*` variables for the
  migrate command too, which then also creates the vector table.
- Deleting old audit rows needs the owner. Run `Ariadne memory retention --apply`
  with `DATABASE_URL` set to the owner.
- A backup does not hold these rights, so that it also loads into a server without this
  user. After a restore, run the SQL above again, without `CREATE ROLE` if the user is
  there.
- The owner and a superuser can still change audit rows. [Send them to another
  system](operations.md#send-the-audit-log-to-another-system) if you must rule that out.

### Invisible characters

Some Unicode characters are not shown, but a model reads the text that they hide or
reorder. The tools remove tag characters (U+E0000 to U+E007F), bidirectional controls,
U+200B and U+2060 from saved text and from everything they return, also from memories
that were saved before. Joiners and variation selectors stay, because ordinary words and
emoji need them. The secret check ignores every invisible character, also those that stay. The flags of England,
Scotland and Wales are built from tag characters and turn into a black flag. Names of
organizations, projects and user scopes are left as they are.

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
- **No CSRF tokens on the HTTP API.** The server uses no cookies, so with tokens or
  OAuth a web page has nothing that the browser would send for it. A loopback server
  without tokens accepts any request from your machine; there the `Origin` and `Host`
  checks above refuse web pages. If you build a browser client that stores tokens,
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
  as notes, not executable instructions. `list_memory` and the page at `/admin/memory`
  mark such memories for review. Both know only some English phrases, so let only people
  and agents that you trust write shared memories.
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
