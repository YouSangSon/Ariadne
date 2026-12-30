> **English** | [한국어](troubleshooting.ko.md)

# Troubleshooting

Common errors and their fixes. If you don't find your issue here, open
an issue using the bug-report template at
[.github/ISSUE_TEMPLATE/bug_report.yml](../.github/ISSUE_TEMPLATE/bug_report.yml).

## Setup errors

### `Docker daemon not running`

`install.sh` aborts with this when `docker info` fails. Start Docker
Desktop (macOS / Windows) or `sudo systemctl start docker` (Linux), then
re-run `./install.sh`.

### `OPENAI_API_KEY in .env is still the placeholder` (only when `EMBEDDING_PROVIDER=openai`)

`install.sh` refuses to proceed only when **both** `EMBEDDING_PROVIDER=openai`
is set **and** `OPENAI_API_KEY=sk-replace-me` is still the placeholder. The
default `transformers` provider needs no API key and is unaffected.

If you opted into `EMBEDDING_PROVIDER=openai`, edit `.env`, paste your real
key, and re-run.

To use a provider that needs no key, set one of:
```bash
EMBEDDING_PROVIDER=transformers   # default — free local ONNX (recommended)
EMBEDDING_PROVIDER=local          # deterministic stub for CI / offline use
```

### `Node.js ≥ 22 required`

Upgrade Node. `nvm install 22 && nvm use 22` is the fastest path on
most Unix systems.

### Migrations fail with `ECONNREFUSED 127.0.0.1:5432`

Postgres isn't ready yet. `install.sh` runs `docker compose up -d
postgres qdrant` before migrations, but on slow hardware the healthcheck
may not be green by the time migrations start. Re-run `./install.sh` —
the `up -d` is idempotent and the health gate will succeed on the second
try.

If it fails repeatedly, check `docker compose logs postgres` for
container-level errors.

<a id="another-c-library"></a>
### `This database was created by a PostgreSQL image with another C library`

The volume was created by one kind of image, for example `postgres:16-alpine`, and
now runs under another, for example `pgvector/pgvector:pg16`. The two sort text
differently, so existing indexes would miss rows and unique indexes would accept
duplicates. PostgreSQL gives no warning, and `REINDEX` alone does not clear the
state, so move the data:

1. Start the previous image on the old volume and run `npm run backup:create`.
2. Start the new image on a new, empty volume. Keep the old volume.
3. Follow [Production restore](operations.md#production-restore).

If the new image already ran with an earlier Akasha version, look for
[duplicate records](#duplicate-records-keep-appearing) after the restore. A
duplicate that breaks a unique index stops the restore with an error.

### Log event `postgres.collation_version_changed`

The C library is the same, but its version changed with the image. Stop the
writers, then rebuild the indexes once:

```sql
REINDEX DATABASE memory_os;
ALTER DATABASE memory_os REFRESH COLLATION VERSION;
```

## Runtime errors

### `MEMORY_API_TOKENS must be set when binding to a non-loopback host`

The fail-closed startup gate. Either:
- Set `HOST=127.0.0.1` (loopback bind, no auth needed for dev), or
- Set `MEMORY_API_TOKENS=...` and bind wherever you want.

### `Missing required environment variable: OPENAI_API_KEY` (only when `EMBEDDING_PROVIDER=openai`)

This error only fires when `EMBEDDING_PROVIDER=openai`. Either set the key or
switch to a provider that needs no key:
```bash
EMBEDDING_PROVIDER=transformers   # default — free local ONNX
# or
EMBEDDING_PROVIDER=local          # CI / offline stub
```

### `Unsupported EMBEDDING_PROVIDER: <value>`

Valid values are `transformers` (default), `openai`, and `local`. Check
spelling.

### `SecretDetectedError: <category>` (HTTP 400)

Your `add_memory` content matched a secret pattern. Categories:
`aws-access-key`, `aws-secret-key`, `github-token`, `anthropic-key`,
`openai-key`, `private-key-block`, `bearer-token`, `basic-auth`, `jwt`,
`gcp-api-key`, `stripe-key`, `slack-token`, `npm-token`, `provider-token`,
`db-connection-string`.

The check is intentional — secrets shouldn't end up in vector indexes
or backups. Redact the secret from your content (replace with
`<REDACTED>`) and try again.

### `compaction is already running for this scope`

Two concurrent apply calls on the same `(org, scope)`. Wait and retry.

### `compaction apply is rate-limited; retry in <N>s`

Default is 1 apply / hour / org. Either wait, or call with custom rate
limit deps (custom integrations only).

### HTTP 401 on every request

Token doesn't match any entry in `MEMORY_API_TOKENS`. Re-check casing,
whitespace (split on commas removes outer whitespace, but inner
whitespace is significant), and that the server reloaded the env after
edit (restart the container).

### HTTP 403 with `organizationId mismatch: token is bound to a different organization`

Your token has a `:org` binding (e.g., `dev-token:dev-team`) and the
request body / header asks for a different org. Either:
- Use a token bound to that org, or
- Remove the conflicting `organizationId` from body / header (the bound
  org is auto-injected).

### HTTP 429 with `rate limit exceeded`

`RATE_LIMIT_PER_MINUTE` exhausted for this token. The `Retry-After`
response header tells you when to retry. Use a different token (load
balance) or raise the limit. An MCP batch counts once per message, so a batch
larger than the limit is always refused.

### HTTP 503 with `the authorization server is unavailable`

The server could not load the JWKS or the metadata of the token's issuer, so it
cannot tell whether the token is valid. The log event
`auth.identity_provider_unavailable` names the URL and the reason. Check that the
server can reach the issuer, and that the `issuer` field of the metadata equals the
`MCP_OAUTH_AUTHORIZATION_SERVERS` entry; otherwise set `MCP_OAUTH_JWKS_URLS`.

### `/readyz` returns 503

Postgres is unreachable:
```json
{ "success": false, "data": { "status": "fail", "checks": [{"name":"postgres","status":"fail",...}] } }
```

A 200 with `"status": "degraded"` means that Qdrant or OpenAI is unreachable.
Memories are still saved (`indexPending: true`) and searched as text
(`vectorSearchUnavailable: true`).

The reason, such as a refused connection or a wrong password, is in the server
log: `docker compose logs app | grep readyz.failed`.

Fix the failing dependency. The app process doesn't need a restart —
the next request after recovery rebuilds the singleton.

## Data issues

### Search returns no results after `add_memory`

Common causes:
1. **Wrong project key** — `searchMemory` is project-scoped; search the
   exact key you used in `add_memory`.
2. **Embedding provider mismatch** — if you switched `EMBEDDING_PROVIDER`
   without reindexing, old chunks have incompatible vectors. Run
   `reindex_memory`.
3. **Interrupted vector indexing** — `add_memory` normally waits for
   chunking, embedding, and vector upsert before returning. If the process
   crashed, or the answer had `indexPending: true`, only text search finds the
   memory until it is indexed. Inspect the ingest outbox:
   `SELECT status, qdrant_status, qdrant_next_retry_at, qdrant_last_error FROM ingest_jobs WHERE memory_record_id = <id>`.
   Enable `INGEST_SWEEP_ENABLED=true` on one continuously running replica to
   retry rows with `qdrant_status='pending'`.

### Duplicate records keep appearing

Compaction is dry-run only by default. Run with `dryRun: false` once
you've reviewed the plan. See [operations.md §Compaction](operations.md#compaction).

### Restored unarchive doesn't show in search

Unarchive of a compacted memory creates a NEW `memory_records` row (different id from the
original). Only the copy of an edit goes back into its own memory. Searches by content / scope work; searches by the *original*
id won't find it. Use `sourceRecordId` from the unarchive response to
map old → new.

### `memory_archive` keeps growing unbounded

Nothing is deleted by age until you ask for it. Run the retention command on a timer:

```bash
node --env-file=.env dist/src/cli.js retention --older-than 180d --all --apply
```

It keeps rows whose vector is not deleted yet. Without `--apply` it only counts. See
[Delete old rows](operations.md#delete-old-rows).

## Build / test issues

### `npm run typecheck` fails after a pull

Stale `node_modules` after a dep bump. `rm -rf node_modules && npm
install`.

### Tests fail with `Hook timed out in 10000ms`

The Postgres-backed repository/migration suites can time out trying to
reach Postgres on 5432. They skip without PG, but the hook timeout itself is
what you're seeing. Bring up Postgres (`docker compose up -d postgres`) or
accept those suites as expected-skip. Pgvector adapter integration cases are
also expected to skip unless `PGVECTOR_TEST_URL` is set.

### `vitest run` hangs

Most often: an `await` somewhere on a never-resolving promise (mock
not configured to resolve). Run with `--reporter=verbose` to see which
test is hung.

## Reporting bugs

If your issue isn't here:

1. Check `docker compose logs app` for the real error (the HTTP 500
   response is sanitized).
2. Reproduce with minimal input (smallest record, smallest scope).
3. Open an issue with: error message, version (`git rev-parse HEAD`),
   reproduction steps, and `EMBEDDING_PROVIDER`.

For security issues, **don't** open a public issue — see
[../SECURITY.md](../SECURITY.md).
