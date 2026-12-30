> **English** | [한국어](configuration.ko.md)

# Configuration reference

Akasha is configured entirely through environment variables. There are
no config files or runtime flags. This document is the canonical reference
for every variable the project reads.

For a copy-paste template, see [.env.example](../.env.example) at the repo
root. The `install.sh` wrapper auto-creates `.env` from that template on
first run.

## How config flows

```
.env (your file)
   ├─→ docker compose substitution     (compose.yaml's ${VAR:-default})
   └─→ Node process.env                (read by src/config.ts)
```

Everything inside Postgres / Qdrant containers comes from the compose layer.
The Node app reads from `process.env` directly via `resolveServiceConfig` in
`src/config.ts`. Values supplied to `compose up` propagate to both.

## Validation behavior

Variables marked **required** throw at startup if missing or invalid. This is
intentional — fail-closed beats running with an undefined value silently.
Optional variables use their documented defaults when unset, but explicitly
configured whitespace-only values are invalid.

The fail-closed gate also refuses to bind to a non-loopback host
(`HOST=0.0.0.0`, `HOST=10.x.x.x`, etc.) when both `MEMORY_API_TOKENS` and
OAuth token validation are absent — preventing accidental zero-auth public
exposure.

## Required

| Variable | Default | Notes |
|---|---|---|
| `MEMORY_API_TOKENS` | — | Comma-separated static bearer tokens. Required for non-loopback binds unless OAuth token validation is configured. See [Auth](#auth) below. |

`OPENAI_API_KEY` is **not** required for default operation. The default
embedding provider is `transformers` (free local ONNX). Set `OPENAI_API_KEY`
only when you set `EMBEDDING_PROVIDER=openai`. See [Embeddings](#embeddings).

## Postgres

The compose-bundled Postgres is the default. To use an external instance, set
`DATABASE_URL` and `COMPOSE_DATABASE_URL` to its address.

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | (computed) | Full URL used by commands on the host. Takes precedence over `POSTGRES_*`. The compose `app` container does not read it. |
| `COMPOSE_DATABASE_URL` | built from `POSTGRES_*` | Full URL used by the compose `app` container. |
| `MIGRATION_DATABASE_URL` | (none) | Only for `Ariadne memory migrate` (`npm run db:migrate`), which uses it before `DATABASE_URL`. Set it to the owner of the tables when the service runs as a [user with fewer rights](security.md#database-user). |
| `POSTGRES_USER` | `memory` | |
| `POSTGRES_PASSWORD` | (none) | Required by `compose.yaml`. `./install.sh` generates it. |
| `POSTGRES_DB` | `memory_os` | |
| `POSTGRES_HOST` | `127.0.0.1` (host process) / `postgres` (compose) | |
| `POSTGRES_PORT` | `5432` | |
| `PG_POOL_MAX` | `10` | Maximum connections per Node process pool. Increase only when Postgres has matching connection capacity. Writes use at most half of them, see [Calls to Qdrant and OpenAI](#calls-to-qdrant-and-openai). |
| `PG_IDLE_TIMEOUT_MS` | `30000` | Milliseconds before an idle client is closed. |
| `PG_CONNECT_TIMEOUT_MS` | `5000` | Milliseconds to wait for a new pool connection before failing. |
| `PG_KEEPALIVE_DELAY_MS` | `30000` | Milliseconds of silence before TCP keep-alive probes check that the other side is still there. |
| `PG_STATEMENT_TIMEOUT_MS` | `30000` | Postgres cancels a statement that runs longer. |
| `PG_LOCK_TIMEOUT_MS` | `10000` | Postgres cancels a statement that waits longer for a lock, for example while another write changes the same memory. That caller gets a 503 and can try again. |
| `PG_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `60000` | Postgres closes a session that leaves a transaction open for longer without a statement. |
| `PG_QUERY_TIMEOUT_MS` | `PG_STATEMENT_TIMEOUT_MS` + `5000` | The server gives up on a connection that does not answer a query for longer, and opens a new one. |

When the compose-managed Postgres is used, `DATABASE_URL` is auto-built from
the `POSTGRES_*` parts (with host=`postgres` inside the network). When running
the migration script from the host, `install.sh` rewrites the host to
`127.0.0.1:5432` for reachability.

`PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, and `PG_CONNECT_TIMEOUT_MS` tune the
Node Postgres client pool used by runtime services and migrations. They are
plain decimal positive integers; whitespace, fractional, scientific, or
prefixed number formats are rejected at startup.

### Time limits

The settings from `PG_KEEPALIVE_DELAY_MS` on take whole numbers from `0` to
`2147483647`. `0` turns a limit off.

The limits apply to the connections that answer requests and run the sweepers.
Migrations, the index setup at startup, and `reindex_memory` may take minutes.
They use up to two more connections per server process, which have no such
limits. `npm run db:migrate` and `pg_dump` have none either.

A migration that changes the schema waits at most 5 seconds for a table, lets the
queries behind it pass, and tries again, 5 times in all. Then it stops with an error
and has changed nothing. Start it again when the backup or other long transaction has
ended. A migration that waits for another migration has no limit.

### Encrypted connections

Add `?sslmode=verify-full` to `DATABASE_URL` and use an `https` address for
`QDRANT_URL` when the database is on another machine. The process logs a warning
(`connection.plain_text`) at start when either is missing. It does not warn about
this machine, `host.docker.internal`, or a name without a dot such as `postgres`,
which it takes for a container on the same network. Add
`&sslrootcert=/path/to/ca.pem` for a private certificate authority.

When the network drops without a word, the database host keeps the lost sessions
and their locks until its own TCP keep-alive notices. On Linux that takes about
two hours unless you lower `tcp_keepalives_idle` in Postgres.

### PgBouncer

Use session pooling. The server holds advisory locks across statements, and
transaction pooling breaks them.

The server sends the statement, lock, and idle-in-transaction limits when it
connects. PgBouncer refuses the connection (`unsupported startup parameter`)
until you allow them in `pgbouncer.ini`:

```ini
ignore_startup_parameters = statement_timeout,lock_timeout,idle_in_transaction_session_timeout
```

You can also set the three settings to `0`. Postgres then applies none of the
three in both cases. `PG_QUERY_TIMEOUT_MS` still works.

## Vector backend

| Variable | Default | Notes |
|---|---|---|
| `VECTOR_BACKEND` | `qdrant` | `qdrant` (default) or `pgvector`. When `pgvector`, vectors are stored in Postgres — no Qdrant service needed and Qdrant credentials are not required. Switching backends requires a `reindex_memory`. |

### pgvector — admin prerequisite

When `VECTOR_BACKEND=pgvector`, the `vector` Postgres extension must be installed before the app starts. The app checks for the extension at boot and throws a clear error if it is absent — it does **not** run `CREATE EXTENSION` itself (that requires superuser, which the app role typically lacks on managed Postgres).

**Docker / local** (the `pgvector/pgvector:pg16` image ships the extension; the `postgres` superuser can run):

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

**RDS / Cloud SQL / Supabase**: enable the extension through the managed extension panel or a one-time superuser migration script. Supabase enables it by default in new projects. On RDS, use `rds_superuser` via a migration.

Once the extension exists, the app role creates the table and the indexes (table-owner privileges are sufficient). With a [service user that has fewer rights](security.md#database-user), the migrate command creates them.

## Qdrant

Qdrant variables are only required when `VECTOR_BACKEND=qdrant` (the default).

| Variable | Default | Notes |
|---|---|---|
| `QDRANT_URL` | `http://localhost:6333` | Address used by commands on the host. The compose `app` container uses it only when `COMPOSE_QDRANT_URL` is unset. |
| `COMPOSE_QDRANT_URL` | `http://qdrant:6333` | Address used by the compose `app` container. For an external Qdrant, set both to its address. |
| `QDRANT_API_KEY` | (none) | Required by `compose.yaml`. `./install.sh` generates it. |
| `QDRANT_COLLECTION_NAME` | `memory_chunks_v1` | Bumping the version triggers a reindex. |

When a process first opens the Memory services, it makes sure the collection
has a keyword payload index on `organization_id` with `is_tenant: true`. The
HTTP server does this on the first tool call, or right after it starts
listening when the sweeper is enabled; every CLI command does it too. This
needs Qdrant 1.11 or newer and a key or JWT that may manage collection indexes
(a full-access key or collection `rw`); compose and CI use v1.13.2 with a
full-access key. If the request fails, the service logs `vector.open_failed`,
saves and searches memories as text only, and sends the request again with the
next call. `/readyz` still reports Qdrant healthy when only the permission is
missing. A new collection gets the index before any point
is written. An existing collection, including one restored from an older
snapshot, gets it the next time the services open. Qdrant builds it from the
stored payloads, without a re-upload or a reindex, and the first tool call
waits for it to finish. Later opens send the same request, and Qdrant skips
segments that already have that index. If an operator changed this index's
schema, for example to `on_disk`, the next open replaces it with the schema
above.

The index lets Qdrant count an organization's points exactly and read a small
organization's points directly instead of checking every point's payload.
Qdrant also adds HNSW links for each organization that has more points in a
segment than the full-scan threshold (about 6,700 vectors at 384 dimensions),
but only when it builds that segment's graph. Without those links, such an
organization can lose most of its recall when it is a small share of a large
segment. In a local Qdrant v1.13.2 test with one 107,005-point segment,
organizations of 7,500 and 10,000 points scored recall@10 between 0 and 0.11
without the index and 1.0 when the index existed before the points were
loaded. Smaller organizations scored 1.0 either way. A 25,000-point
organization, a quarter of that segment, rose from 0.18-0.71 to 0.76-0.86 and
did not reach 1.0.

An existing collection that gets the index at startup keeps its old graph, so
its recall does not change. To rebuild the graph in place, set `payload_m` to
the collection's `m` (16 by default). If `payload_m` already has that value,
the request changes nothing:

```bash
curl -fsS -X PATCH "$QDRANT_URL/collections/$QDRANT_COLLECTION_NAME" \
  -H "api-key: $QDRANT_API_KEY" -H 'Content-Type: application/json' \
  -d '{"hnsw_config": {"payload_m": 16}}'
```

Qdrant then rebuilds the segments in the background. The 107,005-point test
collection took about 32 seconds.

A database keeps the password it was created with. To change it, run
`ALTER ROLE memory PASSWORD '...'` first and then update `POSTGRES_PASSWORD`.

## Calls to Qdrant and OpenAI

| Variable | Default | Notes |
|---|---|---|
| `REMOTE_CALL_TIMEOUT_MS` | `10000` | How long one call to Qdrant or to the OpenAI embeddings API may take. A whole number from `1` to `600000`. |

A call to OpenAI that fails or takes too long is repeated once. Both together
take at most twice the limit, even when OpenAI asks for a longer pause. Calls to
Qdrant are not repeated, but the [ingest sweeper](#ingest-sweeper) repeats the
indexing. The calls that prepare the collection when the services open have 30
seconds each.

A write keeps its Postgres connection while it waits for these calls. All writes
together use at most half of `PG_POOL_MAX`, so calls that only read from Postgres
still find a free connection when Qdrant or OpenAI hangs. Set `PG_POOL_MAX` to 2
or more for this. Further writes wait for their turn. After 30 seconds they get a
503 and can be tried again.

## Server bind (HTTP API)

| Variable | Default | Notes |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind interface. `0.0.0.0` exposes off-box; pair with `MEMORY_API_TOKENS` or OAuth token validation. |
| `PORT` | `8787` | Plain decimal integer from 1 to 65535. |
| `NODE_ENV` | unset | `production` enables connection pooling defaults. |

## Embeddings

| Variable | Default | Notes |
|---|---|---|
| `EMBEDDING_PROVIDER` | `transformers` | `transformers` (free local ONNX, default), `openai` (paid API), or `local` (deterministic stub for CI). |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | 1536-dim. Bumping requires reindex. |
| `TRANSFORMERS_EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | Hugging Face ONNX model id; the default has 384 dimensions and is loaded at one fixed revision. Set matching `EMBEDDING_DIMENSIONS` for another model. |
| `EMBEDDING_DIMENSIONS` | `384` | Plain decimal positive integer vector size for `transformers` and `local` providers. |
| `EMBEDDING_MODEL` | `local-deterministic-v1` | Only meaningful when `EMBEDDING_PROVIDER=local`. |

The transformer chunker counts model tokens, including special tokens, and uses the smaller of the configured chunk target and tokenizer limit. The default model currently allows 512 input tokens. Original UTF-16 offsets and bounded overlap are preserved. Other providers keep their existing chunking behavior. Search queries and direct embedding inputs must fit the model limit; overlong inputs return an explicit error.

### Choosing a provider — cost vs. quality vs. setup

| Provider | Cost | Semantic quality | Setup |
|---|---|---|---|
| `openai` | Paid API; see [pricing](https://openai.com/api/pricing) | Evaluate on your own corpus | Set `OPENAI_API_KEY` |
| `transformers` | No embedding API fee; uses local CPU/RAM | Depends on model, language and corpus; see the measured multilingual limits below | Installed by the project (`@huggingface/transformers`); model files download on first use |
| `local` | Free | **None — semantically meaningless**, exact-match only | Zero setup, but unsuitable for real retrieval |

The default runs `Xenova/all-MiniLM-L6-v2` locally via ONNX. The installed
Transformers.js runtime owns its model cache (`env.cacheDir`; normally `.cache`
relative to the library installation in Node). Confirm that path in the target
runtime before preparing an offline deployment.

**Switching providers requires a reindex** — different vector dimensions or
content semantics produce incompatible Qdrant points. Run
the `reindex_memory` MCP tool or `POST /v1/memory/reindex` after switching.
For a step-by-step switch between `openai` and `transformers`, see
[docs/migrations/openai-to-transformers.md](migrations/openai-to-transformers.md)
(includes `curl` commands for recreating the Qdrant collection at the new
dimension).

<a id="multilingual-retrieval"></a>
### Experimental multilingual retrieval

The default model missed 9 of 18 Korean/Japanese/Chinese and cross-language
smoke questions. Multilingual MPNet found all 18 in the top 5, but ranked an audit
export ahead of the billing export for one Chinese question. Its stricter
language-direction qualification remains **RED**. The questions and their
expected answers are in `tests/eval/fixtures/queries-multilingual.json`; the
thresholds are `MULTILINGUAL_REQUIREMENTS` in `tests/eval/retrieval.eval.test.ts`.

To evaluate the existing configurable provider in a separate Qdrant index:

```dotenv
VECTOR_BACKEND=qdrant
EMBEDDING_PROVIDER=transformers
TRANSFORMERS_EMBEDDING_MODEL=Xenova/paraphrase-multilingual-mpnet-base-v2
EMBEDDING_DIMENSIONS=768
QDRANT_COLLECTION_NAME=memory_multilingual_experiment_v1
```

Use a new collection name. Pause ordinary queries/writes, reindex every required
organization and project/user scope from canonical records, and verify completion
before serving the new model. A 384-dimensional collection cannot accept these
vectors. Preserve the old index for rollback; switching the model name alone
does not migrate vectors. Retrieval was measured with Qdrant, not pgvector;
the experiment did not exercise an existing-index migration or rollback.

This is an opt-in experiment, not a default-model change or broad language
certification. The [model card](https://huggingface.co/sentence-transformers/paraphrase-multilingual-mpnet-base-v2)
describes the model; our two questions per direction are a small smoke corpus.
The retrieval result does not calibrate automatic repeat detection or semantic
compaction thresholds for this model. Leave semantic deduplication disabled and
independently validate repeat judgments before using them for automation.

## Auth

`MEMORY_API_TOKENS` is a comma-separated list of bearer tokens. Each token may
optionally be bound to an organization with `:` syntax:

The token value itself must not contain `:`. Akasha reads an
entry as `token`, `token:org` or `token:org:role` and rejects any other form at
startup.

```bash
# Single token, any org:
MEMORY_API_TOKENS=dev-token

# Multi-token rotation (deploy with both, rotate clients, then drop old):
MEMORY_API_TOKENS=old-token,new-token

# Org-bound (multi-tenant): each token can only read/write its bound org.
MEMORY_API_TOKENS=alpha-token:dev-team,beta-token:finance-team

# Mixed:
MEMORY_API_TOKENS=alpha-token:dev-team,legacy-token

# With a role:
MEMORY_API_TOKENS=agent-token:dev-team:write,operator-token:dev-team:admin
```

Use long random tokens, such as the output of `openssl rand -hex 32`. The audit log
names a token by a short hash, and a short or common token could be guessed from it.
On a non-loopback host the server logs the warning `auth.weak_tokens` at start when a
token is shorter than 32 characters or has no organization. Static tokens are meant for
machines; let people sign in with OAuth.

### Token roles

| Role | Can call |
| --- | --- |
| `read` | Search, lists, graph and impact, context packs, goal run reads, compaction preview |
| `write` | The same, and save memories and record goal runs |
| `admin` | Every tool, including update, delete, tag, unarchive, reindex, applied compaction and the audit log |
| none | The same as `admin` |

A call beyond the role answers **403** `insufficient_scope` on `/v1/*` and `/mcp` and is
recorded in the audit log. The roles match the OAuth scopes, except that `akasha:write` alone
does not include reading.

### Replace a token

1. Make a new token with `openssl rand -hex 32` and add it to `MEMORY_API_TOKENS` next to
   the old one, with the same organization and role. Restart the server
   (`docker compose up -d app`). Both tokens work now.
2. Give the new token to every client.
3. Check that no client still uses the old token. The audit log names it by a hash:

   ```bash
   printf 'token:%s\n' "$(printf %s "$OLD_TOKEN" | openssl dgst -sha256 -r | cut -c1-12)"
   ```

   Call [`list_audit_log`](api-reference.md#list_audit_log--read-the-audit-trail) with this
   `actor` and `since` set to the time of step 2. It must return no entries.
4. Remove the old token from `MEMORY_API_TOKENS` and restart. It now gets a **401**.

If a token leaked, do step 4 first and give out the new token afterwards. Then read the
audit log with the `actor` of the old token to see what it did.

Blank entries inside a configured comma list are rejected: leading commas,
trailing commas, repeated commas, and whitespace-only entries are invalid.
Set the whole value empty (`MEMORY_API_TOKENS=`) only for loopback local
development with auth disabled.

When a token has an org binding:
- Requests automatically inherit `organizationId = <bound org>`.
- A request body or `x-organization-id` header that disagrees → **403** on `/v1/*`, a tool
  error on `/mcp`.

When a token has no binding (legacy form):
- Requests use `organizationId` from the `x-organization-id` header, or else from
  the body or the MCP tool arguments. The header works the same on `/mcp`.
- If neither supplies one, the default-strict guard refuses the read with a
  clear error pointing the operator at the three available fixes (token-org
  binding, header, body). Bind tokens to orgs in production.
- To opt into the historical org-blind behavior — e.g. a single-tenant
  install with no plans to add a second tenant — set
  `LEGACY_ANONYMOUS_SEARCH=true` in `.env`. The flag is read on every
  request, so flips take effect without a restart. This flag now gates
  **all** read paths: `retrieve_memory` (search), `compact_memory` dry-run
  (`listMemory`), and the vector-hydration step (`getMemoryRecordsByIds`).
  Without it, every read that omits an org throws an operational error.

### OAuth/OIDC protected-resource discovery and JWT validation

Akasha can advertise OAuth 2.0 Protected Resource Metadata for MCP Streamable
HTTP clients and validate JWT access tokens issued by the configured
authorization servers. Static `MEMORY_API_TOKENS` continue to work; HTTP
clients may authenticate with either a configured static token or a JWT whose
issuer, audience, signature, expiry, and scope pass validation. Origin checks
and rate limiting still apply.

Leave `MCP_OAUTH_AUTHORIZATION_SERVERS` unset to disable discovery. When it is
set, `MCP_OAUTH_RESOURCE_URL` is required and the app serves metadata
unauthenticated at:

- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/mcp`

A 401 then has a `WWW-Authenticate` challenge with `resource_metadata` and `scope`
parameters, and `error="invalid_token"` when the request sent a token. The metadata
names each authorization server exactly as you wrote it, so write the issuer as the
provider does, with or without a final slash.

OAuth access tokens are accepted only when:
- `iss` matches one of `MCP_OAUTH_AUTHORIZATION_SERVERS`.
- `aud` contains `MCP_OAUTH_RESOURCE_URL`.
- The signature verifies against the issuer's JWKS.
- The token has an expiry (`exp`) and a subject (`sub`).
- The token is not expired or not-yet-valid, allowing
  `MCP_OAUTH_JWT_CLOCK_TOLERANCE_SECONDS`.
- The token carries the scope required by the requested tool.

When the JWKS or the issuer metadata cannot be loaded, OAuth requests get **503**
with `Retry-After`, not 401, so clients keep their token. Static tokens still work.
Metadata must name the configured issuer in its `issuer` field, as RFC 8414
requires. If your provider names another one, set `MCP_OAUTH_JWKS_URLS`.

Scopes:
- `akasha:read` — `search_memory`, `build_context_pack`,
  `list_memory`, `inspect_memory_graph`, `get_goal_run`, `list_goal_runs`,
  `build_goal_context`, `check_repeat_attempt`, `list_workspace_roots`,
  `classify_memory_candidate`, and dry-run `compact_memory`.
- `akasha:write` — `add_memory`, `add_memory_interactive`,
  `start_goal_run`, `record_iteration`, `complete_goal_run`, and
  `abandon_goal_run`.
- `akasha:admin` — `reindex_memory`, `unarchive_memory`, `list_audit_log`,
  `update_memory`, `delete_memory`, `tag_memory`, and `compact_memory` with
  `dryRun: false`.
- `akasha:memory` — compatibility umbrella scope that satisfies all of the
  above.

If the JWT contains `MCP_OAUTH_ORGANIZATION_CLAIM` (default:
`organization_id`) as a non-empty string, Akasha treats it like a token-org
binding: requests inherit that `organizationId`, and conflicting body/header
org values are refused in the same way. A JWT without the claim is not bound: the request
itself names the organization. With more than one organization, set up the identity
provider so that every token carries the claim.

| Variable | Default | Notes |
|---|---|---|
| `MCP_OAUTH_AUTHORIZATION_SERVERS` | unset → disabled | Comma-separated HTTPS issuer URLs for authorization servers. Blank entries are rejected when set. |
| `MCP_OAUTH_RESOURCE_URL` | required when enabled | Public protected resource URL. Use the externally reachable HTTPS URL, normally `https://.../mcp`. |
| `MCP_OAUTH_SCOPES` | `akasha:memory` | Comma-separated scopes advertised in metadata and space-delimited in the challenge header. Blank entries are rejected when set. |
| `MCP_OAUTH_JWKS_URLS` | discovered from issuer metadata | Optional comma-separated HTTPS JWKS URLs. When set, provide one URL per authorization server. Blank entries are rejected. |
| `MCP_OAUTH_JWT_ALGORITHMS` | `RS256,RS384,RS512,PS256,PS384,PS512,ES256,ES384,ES512,EdDSA` | Accepted JWS `alg` values. Blank entries are rejected when set. |
| `MCP_OAUTH_JWT_CLOCK_TOLERANCE_SECONDS` | `60` | Clock skew tolerance for `exp` / `nbf`. |
| `MCP_OAUTH_JWT_TYPE` | unset | Optional required JWT `typ` header, e.g. `at+jwt`. If set, it must contain non-whitespace text. Set `at+jwt` if your provider marks its access tokens so (RFC 9068): an ID token is then refused. Leave unset for provider compatibility. |
| `MCP_OAUTH_ORGANIZATION_CLAIM` | `organization_id` | JWT claim used as the org binding when present. If set, it must contain non-whitespace text. |
| `MCP_OAUTH_JWKS_TIMEOUT_MS` | `5000` | Timeout for each JWKS and issuer metadata request. |
| `MCP_OAUTH_RESOURCE_NAME` | unset | Optional human-readable `resource_name`. If set, it must contain non-whitespace text. |
| `MCP_OAUTH_RESOURCE_DOCUMENTATION_URL` | unset | Optional HTTPS URL emitted as `resource_documentation`. If set, it must contain non-whitespace text. |

## Personal / single-tenant use

`organization_id` is just a string label, not a "company" or "account" concept —
there is no separate signup or user system. Record-bearing tables default writes
to `'default'` when the caller omits an org, but read paths are strict by
default: pass `organizationId` (or bind the token to an org) for
search/context-pack/compact reads unless you explicitly set
`LEGACY_ANONYMOUS_SEARCH=true`. For one-person use, pick one org label and use
it consistently.

Three personal setups, in order of increasing isolation:

| Use case | `MEMORY_API_TOKENS` | `HOST` | What you get |
|---|---|---|---|
| Local solo, no auth | (empty) | `127.0.0.1` | Writes can use the `'default'` org. Pass `organizationId: "default"` on reads, or opt into `LEGACY_ANONYMOUS_SEARCH=true`. |
| Local solo, token-protected | `mytoken` (no `:`) | `127.0.0.1` or LAN | Token verified. Pass `x-organization-id: default` or body `organizationId` for strict read paths. |
| Future-proof single tenant | `mytoken:team-a` | any | Requests are isolated under one named tenant via the token binding — adding a second person later is one more comma-separated entry, no schema change. |

Multi-tenancy is the **N=1 special case** of the same code path, so there is no
"personal mode" flag and no separate query path to maintain. If you want strict
per-user isolation later (e.g. SaaS-style serving multiple individuals), issue
each person their own `token:org` pair — the org filter at the SQL and Qdrant
layers handles the rest.

## Rate limit

| Variable | Default | Notes |
|---|---|---|
| `RATE_LIMIT_PER_MINUTE` | unset → no limit (compose deployments default to **60**) | Positive integer token-bucket cap, keyed per token. Each message of an MCP batch counts. Recommended in production. |
| `MAX_TOOL_CALLS_IN_PROGRESS` | `200` | Positive integer. Tool calls of all callers together that may run at once in one process. Above it the server refuses a call at once instead of letting it wait: the HTTP API answers **503** with `Retry-After`, and MCP returns a tool error that says to try again. Other requests do not count. |

This limiter is in-memory and process-local. In multi-replica deployments,
each app replica has its own bucket, so the effective limit can scale with
replica count. Put a shared reverse-proxy or edge limiter in front of Akasha
(for example NGINX `limit_req_zone`/`limit_req` or Cloudflare rate limiting
rules) when you need a deployment-wide quota.

The compaction-apply path has a separate, stricter limit (1 per hour per
org by default) hard-coded in `applyCompaction` deps. It can be tuned by
constructing the orchestrator differently in custom integrations.

## Fixed limits

These have no setting. A request beyond one is refused with an error that names it.

| What | Limit |
|---|---|
| Body of an HTTP or MCP request, and so one memory saved over HTTP | 1 MB (**413**) |
| Results of `search_memory` and `build_context_pack` | 100 |
| Memories read by `list_memory`, `compact_memory` and `inspect_memory_graph` | 5,000 a call |
| Results of `inspect_memory_impact` and `list_audit_log` | 1,000 a call |
| Memories in `build_goal_context` | 200 |
| Wait of a write for its turn when all write connections are busy | 30 seconds (**503**) |

There is no limit on the number of memories, projects or users. Watch the size of the
disk, and see [Table growth](operations.md#table-growth) for the tables to clean up. The
settings with a limit are in [Time limits](#time-limits), [Rate limit](#rate-limit) and
[Resource limits](deployment.md#pre-deployment-checklist).

## Compaction sweeper

The sweeper retries Qdrant cleanup for archived records whose in-line delete
failed. Off by default — opt in on one continuously running HTTP replica, or
run a dedicated `npm run start:worker` process with this flag set.

| Variable | Default | Notes |
|---|---|---|
| `COMPACTION_SWEEP_ENABLED` | `false` | Truthy values: `true`, `1`, `yes` (case-insensitive). All others = false. |
| `COMPACTION_SWEEP_INTERVAL_MS` | `30000` | Tick interval. Must be ≥ 1000. |

When enabled, each tick processes up to 100 pending rows and gives up after 300
attempts, about a day (rows then move to `qdrant_status='failed'` for ops review). An attempt
is counted when it starts (the inline cleanup right after archiving, then each
sweeper delete), so a row whose worker crashes mid-cleanup still reaches the limit.
Rows claimed but never started are not charged.

## Ingest sweeper

The ingest sweeper re-indexes memory records whose Qdrant upsert was interrupted
by a crash, or that were saved while Qdrant or the embedding service was down
(`indexPending: true` in the answer). Without it, those records stay in the
backlog, and only text search finds them; with it enabled, a later sweep
indexes them. Off by default — opt in on one continuously running
HTTP replica, or run a dedicated `npm run start:worker` process with this flag
set.

| Variable | Default | Notes |
|---|---|---|
| `INGEST_SWEEP_ENABLED` | `false` | Truthy values: `true`, `1`, `yes` (case-insensitive). All others = false. `compose.yaml` sets `true` when you leave it empty. |
| `INGEST_SWEEP_INTERVAL_MS` | `30000` | Tick interval in ms. Must be ≥ 1000. |

When enabled, each tick claims up to 100 due rows and gives up after 300 attempts,
about a day (rows then move to `qdrant_status='failed'` for ops review). An attempt is counted
when the sweeper starts work on a row, so a row whose worker crashes mid-sweep still
reaches the limit. Rows claimed but never started are not charged. Backoff is
exponential: 1 s, 2 s, 4 s, 8 s, capped at 5 min.

## Backup

| Variable | Default | Notes |
|---|---|---|
| `BACKUP_DIR` | `./.developer-memory-os/backups` | Where `npm run backup:create` writes. |
| `BACKUP_TARGET_HOST` | unset | Optional SSH/scp target for off-host replication. Leave empty to keep `backup:create` local-only; `backup:verify` then checks only the local files. |
| `BACKUP_TARGET_DIR` | `BACKUP_DIR` | Optional remote directory used by backup copy and verification scripts. If set, it must contain non-whitespace text. |
| `BACKUP_ENCRYPTION_KEY_FILE` | unset | Optional file containing a 32-byte AES key (hex, base64, or raw bytes). If set, it must contain non-whitespace text. When set, backup artifacts are encrypted with AES-256-GCM before off-host copy. |
| `BACKUP_ENCRYPTION_KEEP_PLAINTEXT` | `false` | Set `true` only for local debugging; accepts trimmed, case-insensitive `true` or `false`. Any other configured value fails before encryption starts. By default plaintext artifacts are removed after encrypted `.enc` artifacts and manifest checksums are written. |

See [docs/operations.md](operations.md) for the backup/restore workflow.

## Logging and MCP identity

| Variable | Default | Notes |
|---|---|---|
| `LOG_LEVEL` | `info` in production, `debug` otherwise | Case-insensitive pino log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`. Logs go to stderr so MCP stdio JSON-RPC stays clean. |
| `DEVELOPER_MEMORY_USER_ID` | see [User scopes](#user-scopes) | User scope for calls that name none. Set it only on a server that one person uses, because everyone who names none shares it. If set, it must contain non-whitespace text. |
| `DMO_CWD` | `process.cwd()` | MCP stdio startup working directory override; mainly useful when launching the built CLI from another directory. If set, it must contain non-whitespace text. |

### User scopes

A memory or goal run with `scope: "user"` belongs to one person. The credential of
the call decides whose it is:

| Caller | Scope when the call names none | May name another `userScopeId` |
|---|---|---|
| OAuth token | The person's own: `oauth-` and a hash of issuer and subject | Only with `akasha:admin` |
| Static token | `DEVELOPER_MEMORY_USER_ID`; if unset, the call fails with 400 | Yes, any in its organization |
| No token (loopback server, MCP stdio) | `DEVELOPER_MEMORY_USER_ID`, then the Git email, then the OS username | Yes |

A static token names no person. Whoever holds it can read every user scope of its
organization, so use OAuth when several people keep private memories on one
server. A search without a scope to use returns project memories only.

This prints the scope of the OAuth user `alice`, without the prefix `oauth-`. Write
the issuer without a final slash:

```bash
printf '%s\n%s' https://issuer.example alice | shasum -a 256 | cut -c1-32
```

Before this rule existed, a shared server put the user memories of everyone into the
scope of the account it runs under. Find such scopes with:

```sql
SELECT scope_id, count(*) FROM memory_records WHERE scope_type = 'user' GROUP BY scope_id;
```

With static tokens, set `DEVELOPER_MEMORY_USER_ID` to that scope to keep using it.
With OAuth, someone with `akasha:admin` can list it by `userScopeId`, and each person
saves their own part again.

## Restore smoke

`npm run restore:smoke` is an operator verification helper, not part of normal
request serving. It restores the newest manifest from `BACKUP_DIR` into an
isolated compose project and validates search/context-pack behavior.

| Variable | Default | Notes |
|---|---|---|
| `RESTORE_POSTGRES_URL` | required | Connection string for the isolated restore Postgres. |
| `RESTORE_QDRANT_URL` | required for Qdrant manifests | URL for the isolated restore Qdrant. Pgvector manifests skip Qdrant restore. |
| `RESTORE_SMOKE_POSTGRES_RESTORE_CMD` | required | Shell command that restores `RESTORE_SMOKE_POSTGRES_ARTIFACT_PATH`. |
| `RESTORE_SMOKE_QDRANT_RESTORE_CMD` | required for Qdrant manifests | Shell command that restores `RESTORE_SMOKE_QDRANT_ARTIFACT_PATH`. Pgvector manifests skip this command. |
| `RESTORE_SMOKE_PROJECT` | `restore-smoke` | Docker Compose project name for the isolated stack. If set, it must contain non-whitespace text. |
| `RESTORE_SMOKE_PROJECT_KEY` | `project-alpha` | Project key used by smoke-search and context-pack checks. If set, it must contain non-whitespace text. |
| `RESTORE_SMOKE_ORGANIZATION_ID` | unset | Optional organization id passed to strict search/context-pack checks. If set, it must contain non-whitespace text. Set this for default-strict restores unless you intentionally use `LEGACY_ANONYMOUS_SEARCH=true`. |
| `RESTORE_SMOKE_USER_SCOPE_ID` | unset | Optional user scope included in restore checks. If set, it must contain non-whitespace text. |
| `RESTORE_SMOKE_SEARCH_QUERY` | `continue work` | Query used by the restored search check. If set, it must contain non-whitespace text. |
| `RESTORE_SMOKE_PACK_TASK` | `continue work` | Task text used by the restored context-pack check. If set, it must contain non-whitespace text. |
| `RESTORE_APP_PORT` | `18787` | Host port expected for the isolated app service. Plain decimal integer from 1 to 65535. |

## Common configurations

### Local solo dev (loopback, no auth needed)

```bash
EMBEDDING_PROVIDER=local
MEMORY_API_TOKENS=
HOST=127.0.0.1
```

Loopback bind + empty tokens = the fail-closed gate permits this in dev.
Embedding stays offline. No external API key required.

### Single-user with OpenAI

```bash
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-...
MEMORY_API_TOKENS=YOUR_GENERATED_TOKEN
HOST=127.0.0.1
PORT=8787
```

### Multi-tenant production

```bash
HOST=0.0.0.0
PORT=8787
DATABASE_URL=postgres://memory:STRONG_PW@db.internal:5432/memory_os
COMPOSE_DATABASE_URL=postgres://memory:STRONG_PW@db.internal:5432/memory_os
QDRANT_URL=https://qdrant.internal:6333
COMPOSE_QDRANT_URL=https://qdrant.internal:6333
QDRANT_API_KEY=STRONG_QDRANT_KEY
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-prod-...
MEMORY_API_TOKENS=team-a-token:team-a,team-b-token:team-b,ops-token:ops
RATE_LIMIT_PER_MINUTE=300
COMPACTION_SWEEP_ENABLED=true
NODE_ENV=production
```

Pair with TLS at the reverse proxy layer; see
[docs/deployment.md](deployment.md).
