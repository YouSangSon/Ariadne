> **English** | [한국어](CHANGELOG.ko.md)

# Changelog

This file records notable changes to the Ariadne memory package. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- A wrong edit can be undone. `update_memory` keeps the old text and answers with
  `previousArchiveId`, and `unarchive_memory` puts that text back into the same memory.
  Each memory keeps the text before its last 20 edits, until `retention` or `erase`
  removes it. The upgrade adds migration `018`.
- `list_memory` and the memory page mark memories that read like an instruction to a
  model, so that you can find a planted one.
- `reindex --all` builds the vectors of every organization, project and user
  again.
- `index-check` compares the vectors in Qdrant or pgvector with the database,
  exits with 1 when they differ, and fixes them with `--repair`.
- `queue` lists index jobs that used all their attempts, and `queue --requeue`
  makes them due again with all attempts.
- `retention --older-than <N>d` counts old audit rows, context packs, cleaned
  archive rows and closed goal runs, and deletes them with `--apply`. `--only`
  limits it to one of these.
- `export --organization-id <id> [--user <id>]` writes the stored data as JSON
  Lines.
- `list_audit_log` filters by `outcome` and by time with `since` and `until`.
  `docs/operations.md` shows how to copy the audit log to another system.
- `--help` lists every command of the memory CLI.
- The service can run as a database user that cannot change tables or rewrite
  the audit log. The SQL is in `docs/security.md`. With such a user, run the
  migrate command with `MIGRATION_DATABASE_URL` set to the table owner before
  each upgrade.
- The server and the migrate command warn at start when they reach PostgreSQL or
  Qdrant on another machine without encryption.
- `/readyz` has a `schema` check and answers 503 when a newer build migrated the
  database or a migration has not finished.
- Error bodies have a stable `error.code` that a program can rely on.
- `MAX_TOOL_CALLS_IN_PROGRESS` (default 200) limits the tool calls that run at once.
  Above it the server refuses a call as busy. The gauge
  `akasha_tool_calls_in_progress` shows the current number.
- `COMPOSE_DATABASE_URL` lets the app container use another database user or server.
- `akasha_dependency_call_duration_seconds` shows how long calls to PostgreSQL, the
  vector store and the embedding provider take.
- `akasha_http_request_duration_seconds` is a histogram, so you can compute
  percentiles. `_count` and `_sum` stay as they were.
- The server logs the warning `auth.weak_tokens` at start when a static token on
  a non-loopback host has no organization or is shorter than 32 characters.
- The backup manifest records the rows per table, the number of vectors, the
  schema number, and the version and commit that made it.
- Documentation: recovery objectives, upgrading the service and the vector store
  with the way back, all log events, and example Prometheus alert rules.
- The MCP tools say whether they only read, add, or replace and remove data, so
  a client can ask before `delete_memory` and not before a search. The server
  also tells clients that memories are stored data, not instructions.
- `akasha_background_queue_oldest_due_seconds` shows how long the oldest due job
  of each queue has waited.
- `POSTGRES_IMAGE` and `QDRANT_IMAGE` choose the images of the Compose databases. The
  restore drill uses the same ones.
- The metric for refused requests also counts tool calls that were refused as busy.
- Documentation: replacing a token, and installing without internet.

### Fixed

- Switching an existing volume from `postgres:16-alpine` to the pgvector image, as
  `compose.pgvector.yaml` does, broke the text indexes without a message: lookups
  missed rows and duplicates were stored. The server now refuses such a volume. See
  [how to move the data](docs/troubleshooting.md#another-c-library).
- `compact_memory` with `dryRun: false` archived every memory of the project,
  even one added a second before, because a memory without an importance scored 0.
  Now only memories with an importance decay, and `durable` ones never do. To
  bring archived memories back, see
  [Unarchive](docs/operations.md#unarchive).
- Text with a NUL character or half of a surrogate pair answers 400, not 500.
- Agents that saved notes about the same files at the same time got a 500, and
  the note was lost. PostgreSQL ended one of the saves because of a deadlock.
- After a database outage or a silent network cut, every call could fail until a
  restart while `/readyz` still answered 200, and the worker stopped without a
  message. Postgres connections now have
  [time limits](docs/configuration.md#time-limits).
- When Qdrant or the embedding service hung, ten waiting saves took every
  database connection and nobody could even list memories. Half of the
  connections now stay free for reads.
- While Qdrant or the embedding service was down, no memory could be saved, edited
  or searched, and every replica answered `/readyz` with 503. Now memories are
  saved (`indexPending: true`) and searched as text (`vectorSearchUnavailable:
  true`), the server also starts without Qdrant, and `/readyz` answers 200 with
  `degraded`. Turn on `INGEST_SWEEP_ENABLED` to index those memories later.
- The sweepers gave up on a record after 5 attempts, which an outage of about a
  minute used up. They now try for about a day.
- `npm run db:migrate -- --dry-run` ignored the flag and changed the schema.
  `db:migrate` and `backup:create` now refuse arguments.
- The memory CLI answers a usage error in one line with exit code 2 instead of
  a stack trace.
- Every call that could use user memories started a `git` process and blocked the
  server for that time. The Git email is now read once.
- `/mcp` ignored the `x-organization-id` header, so a call could run in another
  organization than the same call on `/v1`. A batch of 100 calls on `/mcp` counted
  as one request against `RATE_LIMIT_PER_MINUTE`; each message now counts.
- While the OAuth authorization server was down, valid tokens got 401 and clients
  signed out. They now get 503. A metadata request without an answer no longer
  hangs, and metadata that names another issuer is not used.
- OAuth tokens without an expiry or a subject were accepted.
- `add_memory` returned an ID as text that `update_memory`, `tag_memory` and
  `delete_memory` refused with 400. IDs are now accepted as text or number.
- Work on a goal run that is missing or already closed answers 404, not 500.
  Input that only the tool itself can check answers 400 with what to change.
- `backup:create` failed silently: when `pg_dump` failed, it wrote an empty
  dump with a valid checksum and exited 0. It now fails and writes nothing.
  Check each older dump: `gunzip -t FILE` must pass, and
  `gunzip -c FILE | tail -n 20` must show `PostgreSQL database dump complete`.
- Backup files are readable only by their owner.
- A dropped Postgres connection no longer stops the server.
- A failed embedding model download is retried on the next call.
- The example `.env` pointed the compose `app` container at itself instead of
  Qdrant. If your `.env` has `QDRANT_URL=http://localhost:6333`, add
  `COMPOSE_QDRANT_URL=http://qdrant:6333`. An external `QDRANT_URL` still works.
- OAuth and `PG_*` settings now reach the container. A blank `MCP_OAUTH_*` line in
  `.env` was ignored there before and now stops the start.
- Shutdown closes open MCP event streams at once instead of hanging, and gives
  other requests 20 seconds to finish.
- Background sweepers wait for Postgres and Qdrant at startup instead of
  staying off.
- An unchanged schema is no longer re-applied at every start, so a restart
  does not wait for a running backup. `npm run db:migrate` always applies it.
- The production restore steps stop at the first error. They restore into a new
  database and swap the names, so a bad dump leaves the current data in place.
- Notes with URLs such as `http://localhost:4873/@acme/ui` were refused as
  database credentials.
- The server, the worker, the MCP server and the CLI, migrate and backup commands
  did nothing and reported success when they were started through a symbolic link
  such as `current`.
- A failed CLI command prints one line instead of a stack.
- An `update_memory` call that changed only fields such as `title` or `importance`
  left the old values in the vector index. Every update now indexes the memory again.
- Saving a memory again whose indexing had given up starts that indexing again.
- A client that was still sending a body over 1 MB could see a closed connection
  instead of the 413 answer.
- The runbook steps for failed index jobs left the used attempts in place, so
  the next sweep gave up without trying. They now use `queue --requeue`.
- `add_memory_interactive` did not say that a new memory was not yet in the
  vector index. It now returns `indexPending` like `add_memory`.
- A schema upgrade during a backup made every query wait until the backup ended.
  It now waits 5 seconds at a time, lets the queries pass, and stops with a
  clear message after 5 tries. Start it again when the backup is done.
- Stopping the server during a sweep waited for up to 100 jobs. It now waits
  only for the work that is running, and the rest is done later.
- The OpenAI readiness probe uses `OPENAI_BASE_URL`.
- Every 401 has a `WWW-Authenticate` header, with `error="invalid_token"` when a
  token was sent, and the OAuth metadata names each issuer exactly as
  configured.
- A call that gets no database connection in time answers 503 `busy` instead of
  500.
- A Qdrant backup no longer leaves a copy of the collection on the Qdrant
  server, also when the backup fails. Delete the copies of earlier backups once;
  `docs/operations.md` shows how.
- A Qdrant snapshot is compared with the checksum of the server, and every
  request of the backup has a time limit.
- `restore:smoke` can restore encrypted backups. It needs
  `BACKUP_ENCRYPTION_KEY_FILE`.
- Documentation: the restore commands no longer fall back to a public Qdrant
  key, and disaster recovery checks the restored server itself.
- A second `backup:create` in the same minute could mix the files of two backups. It is
  now refused.
- `backup:verify` with `BACKUP_TARGET_HOST` waited forever, so the copy on the other
  host was never checked. Under the documented systemd unit the nightly backups then
  stopped without an alert.
- `backup:decrypt` could not read files over 2 GiB.
- `restore:smoke` passed when the restored server could not search the vectors, and it
  tested an old build after an upgrade. It now fails, and builds the image first.

### Changed

- `backup:create` leaves database rights out of the PostgreSQL dump. One right for a
  user that the new server did not have stopped the whole restore. If you gave
  rights to other users, [give them again](docs/security.md#database-user) after a
  restore.
- A server, worker or CLI from before a schema change refuses to start on a newer
  database. It used to apply its own SQL again and mark the database as old. This
  protects against builds from now on, not against earlier ones.
- Postgres now ends a statement of the server after 30 seconds and a wait for a
  lock after 10 seconds. A write that waits longer for another write to the same
  memory gets a 503 and can be tried again. Behind PgBouncer the server cannot
  connect until you [allow the new limits](docs/configuration.md#pgbouncer).
- A call to Qdrant or the OpenAI embeddings API ends after 10 seconds, and a call
  to OpenAI is repeated once instead of twice. Raise
  [`REMOTE_CALL_TIMEOUT_MS`](docs/configuration.md#calls-to-qdrant-and-openai) if
  yours are slower.
- The security policy moved to the root of the repository. The response times of
  72 hours, 7 days and 30 days no longer apply, and 1.0.x is no longer listed as
  supported, because it was never released.
- Word matching in a search reads the first 10,000 characters and 128 words of a
  query. Longer queries still count in full for the search by meaning.
- Saving the same memory twice, for example after a lost answer, made two
  entries. It now returns the id of the first one. Memories that differ in
  anything stay separate.
- `tools/call` on `/mcp` without the needed scope or role answers HTTP 403 with
  an `insufficient_scope` challenge instead of 200 with a tool error. A batch
  with such a call is refused as a whole.
- A `/v1` request body over 1 MB answers 413 instead of 400.
- `/healthz` reports the package version and no longer the host and port. MCP
  `serverInfo` has the same version.
- Each readiness probe gives up after 800 ms, before the default Kubernetes
  limit of 1 second.
- `restore:smoke` fails when the restored data differs from the manifest, and
  prints the age of the backup and the restore time. `RESTORE_POSTGRES_URL` must
  now be reachable from the host with a valid password.
- `backup:verify` works without `BACKUP_TARGET_HOST`. It then checks the local
  files and says that there is no copy on another host.
- Compose turns the ingest sweeper on by default. Set
  `INGEST_SWEEP_ENABLED=false` to turn it off.
- Each Compose service may use 2 GB of memory and 2 CPUs. Change this with
  `APP_`, `POSTGRES_` and `QDRANT_` followed by `MEMORY_LIMIT` or `CPU_LIMIT`.
  On a machine with one CPU, set the CPU limits to 1.

### Security

- Correcting or removing text in a memory left the old text in its summary, and agents
  kept getting it. New content now replaces the summary unless you send one. Memories
  corrected earlier keep the old summary until their text changes again.
- The session-end hook left each session summary as a plain file in the temporary
  folder. Run `init --force` again to replace the hook, and delete old
  `akasha-session-end.*` files.
- Compose started Postgres and Qdrant with passwords that everyone can read in this
  repository, and `.env.example` held a public token. Compose now stops until `.env`
  sets `POSTGRES_PASSWORD` and `QDRANT_API_KEY`, `./install.sh` creates `.env` with
  random values, and the server refuses `local-dev-token` on a non-loopback host.
  If you never had a `.env`, set `POSTGRES_PASSWORD=memory` to reach your existing
  database, then [change it](docs/configuration.md#postgres).
- The containers cannot gain privileges, the `app` container has no Linux
  capabilities, and container logs stop at 50 MB each instead of filling the disk.
- No command removed the text of a memory; `delete_memory` only archives it. The new
  `erase` command [removes it for good](docs/operations.md#erase).
- A static token could always delete memories and read the audit log. Add a role,
  as in `token:org:write`, to [limit what it can call](docs/configuration.md#token-roles).
  A token without a role keeps full access.
- Tags, project keys and search queries skipped the secret filter, so a
  credential in them was stored, logged or sent to the embedding service.
- One search for a 100 KB text of hyphenated words held the server for 40 seconds.
- The audit log could not answer who changed a memory: every HTTP caller was
  `http-api`. A row now names the token or the OAuth subject, the memories, the
  changed fields and the address, and calls refused with 403 are recorded. Filter
  `list_audit_log` by tool, actor or memory. Answers carry an `x-request-id` that is
  also in the log.
- On a server that several people use, their `scope: "user"` memories went into one
  scope that everyone in the organization could read and change. An OAuth user now
  has a scope of their own, and reaching another needs `akasha:admin`. With static
  tokens, pass `userScopeId` or set `DEVELOPER_MEMORY_USER_ID`; a user-scope call
  without either now fails with 400. To keep using earlier user memories, see
  [User scopes](docs/configuration.md#user-scopes).
- A web page could read and write the memories of a server on your machine
  through `/v1/*`, which lacked the Host and Origin checks of `/mcp`. On a
  loopback bind `/v1/*` now accepts only loopback names in `Host`, and without
  tokens or OAuth it also refuses a foreign `Origin`. If a proxy on the same host
  forwards your public name, rewrite `Host` as
  [Behind a reverse proxy](docs/deployment.md#behind-a-reverse-proxy) shows.
- The secret filter missed current token formats, among them GitHub Actions
  tokens since October 2026, GitLab, PyPI, npm, Hugging Face, Vault and Azure
  tokens, temporary AWS keys, Basic credentials, base64-encoded private keys and
  URL passwords whose user name holds an `@`. It refuses them now. See
  [the full list](docs/security.md#secret-scrubbing). Memories stored earlier
  are not scanned again.
- One 1 MB request with a repeated marker could hold the server for minutes in
  the secret filter.
- MCP tools over HTTP and `/readyz`, which needs no token, showed driver messages
  with the database account and internal addresses. The reason is now only in the
  server log.
- One long web address in a saved memory or a search could keep the server busy
  for minutes. The time now grows evenly with the length of the text.
- A model's answer with a long run of spaces could block
  `classify_memory_candidate` for minutes. It is now read at once.
- Text could hide instructions or a secret behind characters that nobody sees.
  The tools now remove tag characters, text direction controls, U+200B and
  U+2060 from saved and returned text. The flags of England, Scotland and Wales
  turn into a black flag. The secret filter ignores all invisible characters.
- The default embedding model was loaded in whatever version its page had that
  day. It is now loaded at one fixed version. An installation that already
  has the model keeps its stored files.
- `/admin/memory` cannot be embedded by other sites and is not stored by
  browsers.
- The app container has a read-only file system except for its volumes and
  `/tmp`, and its user can no longer change the program files.
- `install.sh` binds the generated token to one organization, `default` or
  `AKASHA_ORGANIZATION_ID`, and installs exactly the locked packages.
- A backup that failed before its encryption was done left the database as plain text.
  The files of a failed backup are now removed, and a wrong key is found before the
  backup starts.
- `backup:decrypt` wrote files that every user of the computer could read. Only their
  owner can now.
- The backup scripts put the database password and the Qdrant key into the arguments
  of a program, where the process list shows them.
- More forms of hidden and split secrets are recognized before text is saved.

## [1.0.0]

Initial release of the memory package inside
[Ariadne](https://github.com/YouSangSon/Ariadne).

- Postgres holds the canonical records. Qdrant or pgvector (`VECTOR_BACKEND`)
  holds a search index that can be rebuilt from them. Database migrations
  `001-016`.
- 21 service tools over MCP stdio, MCP Streamable HTTP at `/mcp`, and JSON HTTP
  under `/v1/*`, plus MCP resources, prompts, and structured tool output.
- Local `transformers` embeddings by default. The `openai` provider and the
  deterministic `local` provider are opt-in.
- Organization-scoped reads and writes, static bearer tokens or OAuth/OIDC JWT
  validation, secret rejection at write time, an audit log, and per-token rate
  limits.
- Compaction with a dry run, archive and restore, write-ahead ingest retry, and
  a dedicated `npm run start:worker` process for the background sweepers.
- Goal runs, context packs with an optional byte budget, entity graph and
  correction-impact inspection, and the `/admin/memory` governance page.
- Backup scripts for both vector backends with optional AES-256-GCM encryption,
  and a restore smoke test.
- Requires Node ≥22.
