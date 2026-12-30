> **English** | [한국어](operations.ko.md)

# Operations runbook

Day-2 procedures for running Akasha in production. For initial
deployment see [deployment.md](deployment.md).

## Recovery objectives

What a failure can cost with the setup in these documents. Nothing is backed up
until you set up the [schedule](#schedule).

| Data | Shipped schedule | Most data you can lose | Time to recover | How to lose less |
|---|---|---|---|---|
| PostgreSQL: all memories, audit log | Daily dump | 24 hours plus the time of one dump | `npm run restore:smoke` prints `restore time` for your data. Add the time to get a new host. | Dump more often, or use the point-in-time recovery of a managed PostgreSQL |
| Vectors (Qdrant or pgvector) | Daily, with the dump | Nothing for good: they are built from PostgreSQL | Restore the snapshot, or run `reindex --all`, which embeds every memory again | Not needed |
| `.parallax/impact.db` of the code package | None | Remembered facts since your last [copy](../../code/docs/operations.md). The index is built again from the repository. | Copy the file back and run `parallax index` | Copy it on a schedule |

These numbers hold only while the newest backup can be restored. Check that with
the [weekly restore test](#smoke-test-recommended-weekly).

## Backup

```bash
npm run backup:create
```

With `VECTOR_BACKEND=qdrant`, `npm run backup:create` captures Postgres
(`pg_dump` piped through gzip) plus Qdrant snapshot data into `BACKUP_DIR`,
then writes a manifest with checksums. Files are named
`postgres-YYYYMMDD-HHMM.sql.gz`, `qdrant-YYYYMMDD-HHMM.snapshot`,
`qdrant-memory_chunks_v1-YYYYMMDD-HHMM.json` (metadata sidecar), and
`manifest-YYYYMMDD-HHMM.json`.

The manifest also has the number of rows per table and of vectors, the schema
number, and the version and commit that made the backup. `restore:smoke` compares
the restored data with them. The snapshot is compared with the checksum that
Qdrant gives and is then deleted from the Qdrant server.

With `VECTOR_BACKEND=pgvector`, vectors live in Postgres; Qdrant snapshot data
is not part of the logical data path. `npm run backup:create` skips
`scripts/snapshot-qdrant.sh` for pgvector manifests, so pgvector backups require
`DATABASE_URL` and `BACKUP_DIR` but do not require `QDRANT_URL`. Use
`npm run backup:create:qdrant` or `npm run backup:create:pgvector` to force a
specific backend regardless of environment defaults.

### Schedule

Cron example (daily at 03:00):

```cron
0 3 * * * cd /opt/akasha && set -a && . ./.env && set +a && /usr/bin/npm run backup:create >>/var/log/akasha-backup.log 2>&1
```

The time in the file names has no seconds, so a second backup in the same minute is
refused. Cron does not read `.env`, so the command loads it. Backups run on the host:
set `DATABASE_URL` there, with `127.0.0.1:5432` as its host. The `pg_dump` on the host
must have the server's major version (16): an older one refuses to run, and a dump
from a newer one may not restore.

systemd timer alternative — see [docs/self-hosted-operations.md](self-hosted-operations.md)
for a working unit file.

### Off-host replication

Set `BACKUP_TARGET_HOST=user@host` in `.env` and the script appends an
scp copy after the local snapshot completes. Requires SSH key auth (no
passphrase) scoped to the destination's backup directory.

### Retention

The script does **not** auto-prune old backups. Manage retention with a
sibling cron job. It deletes only after the newest backup was verified: otherwise it
would remove the last good backup when new ones have failed for 30 days.

```cron
# Keep 30 days of backups
0 4 * * * cd /opt/akasha && set -a && . ./.env && set +a && /usr/bin/npm run backup:verify && find "$BACKUP_DIR" -type f -mtime +30 -delete
```

### Verification

`npm run backup:verify` validates the newest manifest is less than 24 hours
old, verifies local artifact checksums, and, when `BACKUP_TARGET_HOST` is set,
verifies the copies on that host. Without it, only the local files are checked, and
the output says so. Run it at the end of every backup cycle:

```cron
5 3 * * * cd /opt/akasha && set -a && . ./.env && set +a && /usr/bin/npm run backup:verify
```

### Snapshots left on the Qdrant server

Versions before this one left a full copy of the collection on the Qdrant server
with every backup. A backup that is killed can still leave one. List them, and
delete the ones you do not need:

```bash
SNAPSHOTS="${QDRANT_URL:-http://127.0.0.1:6333}/collections/${QDRANT_COLLECTION_NAME:-memory_chunks_v1}/snapshots"
curl -fsS -H "api-key: $QDRANT_API_KEY" "$SNAPSHOTS" | jq -r '.result[] | "\(.creation_time) \(.size) \(.name)"'
curl -fsS -H "api-key: $QDRANT_API_KEY" -X DELETE "$SNAPSHOTS/NAME"
```

## Table growth

`audit_log` and `context_pack_runs` grow with every call and are never pruned.
Archived copies and closed goal runs stay too. Decide how long you must keep them,
back up first, then delete older rows. Without `--apply` the command only counts:

```bash
node --env-file=.env dist/src/cli.js retention --older-than 180d --all
node --env-file=.env dist/src/cli.js retention --older-than 180d --all --apply
```

See [retention](#delete-old-rows) for what it keeps.

## Restore

### Smoke test (recommended weekly)

```bash
npm run restore:smoke
```

Spins up an isolated compose stack (`compose.restore-smoke.yaml`),
restores the latest backup, and runs assertions against the restored
data. It fails when a table, the schema number or the number of vectors differs from
the manifest, and it prints the age of the backup and the time that the restore took.
An encrypted backup needs `BACKUP_ENCRYPTION_KEY_FILE`.
**Doesn't touch production.** Treat any failure as a critical
alert — your backups are unreliable. Qdrant manifests require
`RESTORE_QDRANT_URL` and `RESTORE_SMOKE_QDRANT_RESTORE_CMD`; pgvector manifests
skip the Qdrant restore step and validate with `VECTOR_BACKEND=pgvector`.
[self-hosted-operations.md](self-hosted-operations.md#restore-smoke) has all settings
and a weekly timer.

### Production restore

Run the build that made the backup or a newer one. The manifest names its commit
(`productCommit`). [Decrypt](self-hosted-operations.md#nightly-backups) `.enc` files first.

```bash
set -eu
BACKUP=/var/lib/developer-memory-os/backups
set -a; . ./.env; set +a
# With pgvector: export COMPOSE_FILE=compose.yaml:compose.pgvector.yaml

DB=${POSTGRES_DB:-memory_os}
STAMP=YYYYMMDD-HHMM
DUMP="$BACKUP/postgres-$STAMP.sql.gz"
sql() { docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-memory}" "$@"; }

# 1. Stop traffic, and restore into a new database next to the current one.
#    A damaged or incompatible dump fails here, and the current data stays as it is.
docker compose stop app
gunzip -t "$DUMP"
gunzip -c "$DUMP" | tail -n 20 | grep "PostgreSQL database dump complete"
sql -d postgres -c "DROP DATABASE IF EXISTS \"${DB}_restored\"" -c "CREATE DATABASE \"${DB}_restored\""
gunzip -c "$DUMP" | sql --single-transaction -d "${DB}_restored"

# 2. Compare the rows with the manifest.
jq -r '.postgres.rowCounts // {} | to_entries[] | "\(.value) \(.key)"' "$BACKUP/manifest-$STAMP.json" |
while read -r expected table; do
  actual=$(sql -d "${DB}_restored" -At -c "SELECT count(*) FROM $table" </dev/null)
  [ "$actual" = "$expected" ] || { echo "$table has $actual rows, not $expected" >&2; exit 1; }
done

# 3. Swap the names. The previous database stays as ${DB}_old.
sql -d postgres --single-transaction \
  -c "ALTER DATABASE \"${DB}\" RENAME TO \"${DB}_old\"" \
  -c "ALTER DATABASE \"${DB}_restored\" RENAME TO \"${DB}\""

# 4. Restore the Qdrant snapshot when VECTOR_BACKEND=qdrant.
#    With pgvector the vectors are in the Postgres dump; skip this step.
QDRANT_COLLECTION_NAME=${QDRANT_COLLECTION_NAME:-memory_chunks_v1}
curl -fsS -H "api-key: ${QDRANT_API_KEY:?set it in .env}" -X POST \
  "${QDRANT_URL:-http://127.0.0.1:6333}/collections/${QDRANT_COLLECTION_NAME}/snapshots/upload?priority=snapshot" \
  -F "snapshot=@$BACKUP/qdrant-$STAMP.snapshot"

# 5. Resume traffic and verify.
docker compose up -d --wait app
curl -fsS http://localhost:8787/readyz
node dist/src/cli.js index-check --all
```

`index-check` runs on the host and needs the `DATABASE_URL` of the backup job. When it
reports differences, run it again with `--repair`.

The backup holds no rights of database users. If the service has [its own
user](security.md#database-user), run the SQL of that section in the restored database
before step 5. Grant the rights of other users again, too.

This needs free disk space for a second copy of the database. Step 3 fails without
changing anything while another client, such as a separate worker, is connected, or
when a `_old` database from an earlier restore still exists. When you no longer need
the previous data, drop the `_old` database. If Postgres itself cannot start, use the
disaster recovery steps.

For complete recovery from a destroyed host, follow [deployment.md
§Disaster recovery](deployment.md#disaster-recovery).

## Compaction

Two-phase model: **dry-run first, apply second.**

### Routine compaction (manual review)

The examples below send one token. Set it from the first entry of
`MEMORY_API_TOKENS`, without its `:org` suffix:

```bash
TOKEN=${MEMORY_API_TOKENS%%[:,]*}
```

```bash
# Dry-run shows what would be archived.
curl -X POST http://localhost:8787/v1/memory/compact \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectKey": "my-project"}' | jq

# Reviewing duplicateGroups + decayCandidates...

# Apply once satisfied.
curl -X POST http://localhost:8787/v1/memory/compact \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectKey": "my-project", "dryRun": false}' | jq
```

Exact duplicates are archived down to one copy. Decay archives a record only when
someone gave it an `importance` with `update_memory`, it is not `durable`, and its
score is below `decayThreshold`. The score is `importance` halved every
`halfLifeDays`. A record without an importance never decays.

Default rate limit: 1 apply / hour / org. Tune via custom orchestrator
deps if needed.

### Sweeper backlog

After an apply with Qdrant failures, `applyStats.qdrantPointsPending`
reports the backlog. Enable the sweeper to drain it:

```bash
COMPACTION_SWEEP_ENABLED=true
COMPACTION_SWEEP_INTERVAL_MS=30000
npm run start:worker
```

You can set the same env vars on one HTTP replica instead. In multi-replica
deploys, prefer one dedicated worker process and leave the flags disabled on
request-serving replicas.

Each tick atomically claims pending archive rows and pushes
`qdrant_next_retry_at` into a short visibility window. If a worker crashes
after claim, the row becomes due again when that window expires.

Then check the signal that matches where the sweeper runs. Sweeper loops emit
process log events, not audit-log rows. For an HTTP replica running the sweeper,
inspect the app logs:

```bash
docker compose logs --no-log-prefix --since 10m app \
  | jq 'select(.event=="compact.sweep_tick" or .event=="compact.sweep_tick_failed")'
```

In-process HTTP sweeper tick metrics are available on the HTTP process's
`/metrics` endpoint only when that process runs the sweeper:

```bash
curl -s http://localhost:8787/metrics \
  | grep '^akasha_sweeper_.*worker="compaction"'
```

Dedicated worker mode is different: use worker process logs for tick activity
from `npm run start:worker`, and use HTTP `/metrics` only for backlog gauges
such as `akasha_background_queue_rows{queue="compaction",...}`. Do not use the
HTTP `app` service logs as the dedicated-worker source unless that service is
the worker.

### Stuck rows

Rows with `qdrant_status='failed'` (300 attempts, about a day) need manual review:

```sql
SELECT id, organization_id, qdrant_attempt_count, qdrant_last_error
FROM memory_archive
WHERE qdrant_status = 'failed'
ORDER BY archived_at DESC;
```

Likely causes: Qdrant collection name mismatch (after a `QDRANT_COLLECTION_NAME`
change), permanent Qdrant outage, or schema drift. Once root cause is fixed,
put the rows back with [`queue --requeue`](#failed-index-jobs). Changing only
`qdrant_status` by hand is not enough: the row keeps its 300 attempts, so the next
sweep gives up without trying.
Treat failed rows as an operator-review queue rather than a silent background
retry forever.

## Ingest sweeper

Canonical creates, searchable edits, governance archives, and restores commit a
pending ingest job with the record change. The sweeper locks the record, rereads
the current job and canonical state, and repairs missing or legacy chunks before
indexing. Archived records are cleaned by organization and record ID, even if no
point IDs were recorded. Provider/model/dimensions/version mismatches require
an explicit `reindex_memory`; retries do not silently reinterpret old vectors.

After upgrading, run `reindex_memory` for each organization and project/user
scope that contains older records. Reindex uses a bounded snapshot of record IDs;
newer inserts are indexed by their own write jobs. Unchanged chunk layouts retain
their IDs. Active writers, reindex, compaction, and goal-run pin updates share
record locks; archive restoration also locks its archive ID.

Locks and short SQL transactions use one connection, including pgvector calls.
Qdrant calls happen after pending intent commits. A known connection failure
invalidates the reserved scope and rejects new DB/vector operations. This is not a distributed
transaction: a lost DB session cannot fence an already-sent Qdrant request.
After a connection-loss incident, verify cleanup and reindex affected scopes.

Enable it on exactly one continuously-running replica:

```bash
INGEST_SWEEP_ENABLED=true
INGEST_SWEEP_INTERVAL_MS=30000
npm run start:worker
```

For a shared worker process, set both ingest and compaction sweeper flags in the
same environment. For the old single-process topology, set them on one HTTP
replica instead.

Check failed ingest rows:

```sql
SELECT id, organization_id, memory_record_id, qdrant_attempts, qdrant_last_error
FROM ingest_jobs
WHERE qdrant_status = 'failed'
ORDER BY updated_at DESC;
```

After fixing the underlying cause, put the rows back with
[`queue --requeue`](#failed-index-jobs), which also resets their attempts.

## Memory governance

Open the static operator shell at:

```text
http://localhost:8787/admin/memory
```

The shell itself is unauthenticated and embeds no memory data or token. Enter
the API URL, bearer token, organization, and scope in the page; the actual
list/edit/tag/archive actions call the authenticated `/v1/*` governance API.
The page keeps the token only in the current browser runtime.

CLI equivalents:

```bash
# Review records, optionally filtering by tag or archived state.
curl -X POST http://localhost:8787/v1/memory/list \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectKey": "my-project", "tag": "ops", "limit": 50}' | jq

# Edit content or metadata. This refreshes entity and vector state.
curl -X POST http://localhost:8787/v1/memory/update \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryId": 42, "summary": "Updated operational summary"}' | jq

# Replace governance tags.
curl -X POST http://localhost:8787/v1/memory/tag \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryId": 42, "tags": ["ops", "reviewed"]}' | jq

# Archive one record through the recoverable archive path.
curl -X POST http://localhost:8787/v1/memory/delete \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryId": 42}' | jq
```

`list_memory`, `inspect_memory_graph`, and `inspect_memory_impact` are read-scoped for OAuth.
`update_memory`, `delete_memory`, and `tag_memory` require admin scope. If
`delete_memory` reports `indexCleanupPending: true` or
`qdrantPointsPending > 0`, enable the ingest sweeper and inspect `ingest_jobs`.
Compaction cleanup remains in `memory_archive` and uses the compaction sweeper.

## Unarchive

Restore archived records when an apply was a mistake:

```bash
# Find recent archives:
psql -c "SELECT id, source_record_id, archive_reason, archived_at
         FROM memory_archive
         WHERE organization_id='dev-team'
           AND archived_at > NOW() - INTERVAL '1 hour'
         ORDER BY archived_at DESC;"

# Restore them:
curl -X POST http://localhost:8787/v1/memory/unarchive \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"archiveIds": [42, 43, 44]}' | jq
```

The restored records get fresh BIGSERIAL ids; the response maps each to
its original `sourceRecordId` so callers can update references.

### Undo an edit

`update_memory` keeps the old text and answers with `previousArchiveId`. Give that ID to
`unarchive_memory` to put the text back into the same memory. The audit log has the
ID too, in `metadata.archiveIds` of the `update_memory` row, so you can find and undo the
edits of one caller later. `list_audit_log` filters by `tool`, `actor` and time.

The undo also replaces what others changed after that edit, and it brings back a memory
that was deleted since. It keeps the text that it replaces, so you can take it back. Tags
are not kept.

Each memory keeps the text before its last 20 edits. So editing a memory does not remove
personal data from the database: `erase` removes the memory with its copies. To remove
only the copies, use `retention --only archived-copies`. It keeps the copies of the last
day, and it also deletes the text of compacted memories, which is stored nowhere else.

## Erase

`delete_memory` archives a memory and keeps its text. To remove the text itself,
such as a leaked credential or the data of a person who left, run this on the
server. It needs the database settings of the server and shows what it would
remove:

```bash
node --env-file=.env dist/src/cli.js erase --organization-id dev-team --memory 42
```

Name one target: `--memory <id>`, `--project <key>`, `--user <scope id>` or
`--all` for the whole organization. Add `--apply` to erase. This cannot be undone.

It removes the memories, their archived copies, vectors, goal runs, compaction
runs and context packs. If it stops halfway, run it again. `sameTextMemoryIds` lists other memories
with the same text; erase them too if needed.

These copies stay, so handle them separately: backups and Qdrant snapshots, server
logs, and audit log rows, which hold IDs and callers but no memory text.

## Operator commands

Run these on the server with its database settings. `--help` lists every command.
Each one needs `--organization-id <id>`, or `--all` for every organization. The exit
code is 0 when the command is done, 1 when it failed or found a difference, and 2
for a wrong argument. Commands that change or export data write an audit row with
the actor `cli`.

### Rebuild all vectors

```bash
node --env-file=.env dist/src/cli.js reindex --all
```

Builds the vectors of every organization, project and user again. Use it after a
change of the embedding model or with an empty vector store. It goes on after a
project that fails, lists it under `failed`, and exits with 1. With the `openai`
provider every memory is a paid call.

### Compare the vectors with the database

```bash
node --env-file=.env dist/src/cli.js index-check --all
node --env-file=.env dist/src/cli.js index-check --all --repair
```

| Result | Meaning | What `--repair` does |
|---|---|---|
| `missing` | An active memory without all its vectors | Indexes the memory again |
| `outdated` | A vector of an older text or another embedding model | Indexes the memory again |
| `extra` | A vector that belongs to no active memory | Deletes the vector |

It works with Qdrant and pgvector and exits with 1 when it finds a difference, so a
timer can run it. `count` is exact; the ID lists stop at 1000. A memory that is being
saved during the check, or that waits for the ingest sweeper, can show up as a
difference. Run the check again before you look for a cause. `--repair` first deletes
all extra vectors. It stops without a change when no vector fits the database, because
the two then belong to different installations.

### Failed index jobs

```bash
node --env-file=.env dist/src/cli.js queue --all
node --env-file=.env dist/src/cli.js queue --all --requeue
```

Lists the ingest and compaction jobs that used all their attempts, at most 100 of
each per organization, with the last error. `--requeue` makes all failed jobs of the
organization due now and gives them all attempts again. Other jobs stay as they are.
The next sweep runs them, so a [sweeper](#ingest-sweeper) must be on.

### Delete old rows

```bash
node --env-file=.env dist/src/cli.js retention --older-than 180d --organization-id dev-team
```

Counts rows older than the given days. `--apply` deletes them in batches of 1000 and
cannot be undone. There is no default period. `--only` takes one of `audit-rows`,
`context-packs`, `archived-copies` and `goal-runs`, for data that you keep for different
times.

| Data | Age counts from | Always kept |
|---|---|---|
| Audit log | The call | |
| Context packs | The call | |
| Archived copies | The archiving | Copies whose vector is not deleted yet |
| Goal runs with their iterations | The end of the run | Active runs |

A deleted archived copy cannot be restored with `unarchive_memory`. Memories stay,
also those of a deleted goal run.

### Export

```bash
node --env-file=.env dist/src/cli.js export --organization-id dev-team > dev-team.jsonl
node --env-file=.env dist/src/cli.js export --organization-id dev-team --user alice > alice.jsonl
```

Writes one JSON object per line, `{"table": ..., "row": ...}`: sources, memories with
their tags, archived copies, goal runs and iterations, compaction runs, context packs
and audit rows. With `--user`, these are the rows of that person's scope, the context
packs with one of their memories, and the audit rows that name such a memory. Memories
in a project scope belong to the project and are not included. The number of rows goes
to stderr. Vectors, text chunks, index jobs, and the names and relations found in
the text are not included, because they are built from the memories.

The export reads page by page while the server runs, so it is not one moment in time.
For a restore use the [backup](#backup). The file holds the full text of the memories:
store it like the database.

### Send the audit log to another system

The owner of the database can change audit rows. If you must be able to prove that nobody
did, copy each period to a system that the owner cannot write to. This writes the rows of
all organizations for one day, one JSON object per line:

```bash
docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-memory}" -d "${POSTGRES_DB:-memory_os}" \
  -At -v since=2026-12-29T00:00:00Z -v until=2026-12-30T00:00:00Z > audit-2026-12-29.jsonl <<'SQL'
SELECT to_jsonb(audit_log) FROM audit_log
WHERE created_at >= :'since' AND created_at < :'until' ORDER BY id;
SQL
```

`since` is included and `until` is not, so the next run starts at the last `until` and no
row is missing or sent twice. End a period at least a minute ago, because a row gets its
time just before it is written. Copy a period before [retention](#delete-old-rows) deletes
its rows.

Without access to the database, a token with the `admin` role can read the rows of its own
organization with [`list_audit_log`](api-reference.md#list_audit_log--read-the-audit-trail) and the same `since`
and `until`.

## Monitoring

### Process logs

Akasha writes pino JSON to **stderr**. Wire your aggregator to
collect stderr from the app container:

```bash
docker compose logs --since 1h app | jq 'select(.level >= 40)'  # warn+
```

Every line has `time`, `level` (30 info, 40 warn, 50 error), `service` and `msg`. The
table lists every `event`. Lines of a tool call also have `requestId`, `tool`,
`organizationId`, `actor`, and `projectKey` and `scope` when the caller gave them.
`err` holds the reason.

| Event | Level | Other fields | Meaning and action |
|---|---|---|---|
| `auth.disabled` | warn |  | No token and no OAuth. Expected only in development. |
| `auth.weak_tokens` | warn | `unbound`, `short` | How many tokens on a network address have no organization or fewer than 32 characters. Replace them. |
| `auth.rejected` | warn | `address`, `requestId`, `via`, `path` | A request without a valid token. Many of them: a client with an old token, or an attack. |
| `auth.identity_provider_unavailable` | warn | `address`, `requestId`, `via`, `path`, `err` | OAuth tokens cannot be checked. Check the authorization server. |
| `rate_limit.exceeded` | warn | `actor`, `address`, `requestId`, `via`, `path` | A caller is over `RATE_LIMIT_PER_MINUTE`. |
| `tool.overloaded` | warn | `actor`, `address`, `requestId`, `via`, `tool` | Too many tool calls at once, so this one was refused. |
| `tool.denied` | warn | `reason` | A known caller asked for something its token does not allow. Also in the audit log. |
| `tool.start` | info |  | A tool call began. |
| `tool.complete` | info | `durationMs` | A tool call ended well. |
| `tool.error` | error | `durationMs`, `err` | A tool call failed. `err` has the reason that the caller does not see. |
| `http.tool_error` | error | `tool`, `err` | The HTTP route of a tool answered 500 or 503. |
| `mcp_http.tool_error` | error | `tool`, `err` | An MCP tool call failed inside the server. |
| `mcp_http.error` | error | `err` | An MCP request failed before it reached a tool. |
| `http.unhandled` | error | `err` | Unexpected error in an HTTP handler. Report it. |
| `audit.record_failed` | warn | `auditOutcome`, `tool`, `err` | An audit row was lost. Check PostgreSQL and its disk. |
| `http.listening` | info | `host`, `port` | The server started. |
| `http.listen_failed` | error | `err` | The port is taken or not allowed. |
| `http.shutdown_requests_dropped` | warn |  | Requests were still running after 20 seconds of a stop. |
| `http.shutdown_cleanup_failed` | error | `err` | A connection did not close during a stop. |
| `http.shutdown_failed` | error | `err` | The stop failed and the process ended with code 1. |
| `readyz.failed` | warn | `check`, `reason` | A dependency check failed. Logged once until it recovers or the reason changes. |
| `connection.plain_text` | warn | | The connection to PostgreSQL or Qdrant on another host is not encrypted. `msg` says which one. |
| `postgres.migration_waits` | warn | `attempt` | A schema upgrade waits because another session, such as a backup, uses a table. |
| `postgres.connection_lost` | warn | `err` | A connection ended or did not answer in time. The next call opens a new one. |
| `postgres.collation_version_changed` | warn | `recorded`, `actual` | See [troubleshooting.md](troubleshooting.md#log-event-postgrescollation_version_changed). |
| `vector.open_failed` | warn | `err` | Qdrant did not open. Memories are saved and searched as text until it does. |
| `search.vector_failed` | warn | `err` | One search used only text. |
| `memory.index_pending` | warn | `err` | A memory is saved but not indexed. The ingest sweeper indexes it. |
| `memory.delete_vector_cleanup_failed` | warn | `memoryId`, `organizationId`, `qdrantPointCount`, `err` | A memory is archived but its vectors remain. The ingest sweeper removes them. |
| `background_queue_metrics.collect_failed` | error | `err` | The queue sizes in `/metrics` are missing. |
| `background_workers.started` | info | `workers` | The sweepers of this process run. |
| `background_workers.bootstrap_retry` | error | `err`, `retryMs` | The sweepers wait for PostgreSQL or the vector store. |
| `background_workers.start_failed` | error | `err` | The HTTP server runs without its sweepers. Fix the reason and restart. |
| `background_worker.started` | info | `workers` | The separate worker process started. |
| `background_worker.no_workers_enabled` | warn |  | The worker process has nothing to do. Set a `*_SWEEP_ENABLED` variable. |
| `background_worker.start_failed` | error | `err` | The worker process ended with code 1. |
| `background_worker.shutdown` | info | `signal` | The worker process stops. |
| `background_worker.shutdown_failed` | error | `err` | The stop failed and the process ended with code 1. |
| `ingest.sweep_loop_started` | info | `intervalMs` | The ingest sweeper runs. |
| `ingest.sweep_loop_stopped` | info |  | The ingest sweeper stopped. |
| `ingest.sweep_start_failed` | error | `err` | The ingest sweeper did not start. Check its settings. |
| `ingest.sweep_tick` | info | `scanned`, `completed`, `retried`, `failed` | One sweep that found work. |
| `ingest.sweep_tick_failed` | error | `err` | One sweep failed. The loop goes on. |
| `ingest.sweep_record_busy` | warn | `jobId`, `memoryRecordId` | Another write holds the memory. A later sweep retries it. |
| `ingest.sweep_no_chunks` | info | `jobId`, `memoryRecordId` | The memory has no text to index. |
| `ingest.sweep_mark_failed` | error | `jobId`, `err` | The result of a job could not be saved. The job runs again. |
| `ingest.sweep_retry_failed` | warn | `jobId`, `memoryRecordId`, `attempt`, `err` | One attempt failed. A later sweep tries again. |
| `ingest.sweep_giveup` | warn | `jobId`, `memoryRecordId`, `attempt`, `err` | A job used all attempts. See the failed rows of the [ingest sweeper](#ingest-sweeper). |
| `compact.replay` | info | `compactionRunId`, `archived` | A repeated apply returned its first result. |
| `compact.semantic_embed_failed` | warn | `err` | Similar memories were not compared in this run. |
| `compact.qdrant_delete_failed` | warn | `archiveId`, `recordId`, `err` | The compaction sweeper retries it. |
| `compact.mark_pending_failed` | error | `archiveId`, `err` | The error was not saved in the row. The row is still retried. |
| `compact.mark_run_failed` | error | `runId`, `err` | A failed run is still shown as pending. |
| `compact.sweep_loop_started` | info | `intervalMs` | The compaction sweeper runs. |
| `compact.sweep_loop_stopped` | info |  | The compaction sweeper stopped. |
| `compact.sweep_start_failed` | error | `err` | The compaction sweeper did not start. Check its settings. |
| `compact.sweep_tick` | info | `scanned`, `cleaned`, `retried`, `failed` | One sweep that found work. |
| `compact.sweep_tick_failed` | error | `err` | One sweep failed. The loop goes on. |
| `compact.sweep_mark_failed` | error | `archiveId`, `err` | The result of a cleanup could not be saved. It runs again. |
| `compact.sweep_retry_failed` | warn | `archiveId`, `attempt`, `err` | One attempt failed. A later sweep tries again. |
| `compact.sweep_giveup` | warn | `archiveId`, `attempt`, `err` | A cleanup used all attempts. See [stuck rows](#stuck-rows). |
| `compact.unarchive_failed` | error | `archiveId`, `err` | One archive was not restored. The answer lists it. |
| `compact.unarchive_index_pending` | error | `archiveId`, `restoredRecordId`, `err` | The memory is restored. The ingest sweeper indexes it. |
| `compact.unarchive_vector_compensation_failed` | error | `archiveId`, `err` | Vectors of a failed restore remain. Run `index-check --repair`. |
| `compact.unarchive_sql_compensation_failed` | error | `archiveId`, `restoredRecordId`, `err` | A half restored memory remains. Delete `restoredRecordId`. |

**Never in an event:** memory text, search queries, task text, context packs, bearer
tokens, passwords and API keys. Organization, project and person IDs do appear. One
exception to know: `err` of a refused database statement can quote the value that
PostgreSQL refused. So treat the logs as confidential, and give them the same readers
as the database.

**How long to keep them:** Compose keeps at most 50 MB per container and drops older
lines. Send the logs to your own store when you need more. 90 days is a common start:
long enough to look into an incident, and short enough for personal IDs. Who called what is in
`audit_log`, which has its own [period](#table-growth).

### Health probes

- `GET /healthz` — process is alive (always 200 once up).
- `GET /readyz` — readiness gate. Always probes Postgres. It also probes
  Qdrant when `VECTOR_BACKEND=qdrant` and OpenAI when
  `EMBEDDING_PROVIDER=openai`. `VECTOR_BACKEND=pgvector` deployments do not
  require Qdrant for readiness. Each check may take 800 ms. Returns 503 when
  Postgres does not answer or its schema does not fit this version. When only Qdrant or
  OpenAI fails, it returns 200 with `"status": "degraded"`: memories
  are still saved and searched as text, so alert on `akasha_dependency_up` 0.

### Metrics

`GET /metrics` exposes native Prometheus text exposition
(`text/plain; version=0.0.4`) and is unauthenticated like `/healthz` and
`/readyz`.

Key series:

- `akasha_http_requests_total{method,route,status}`
- `akasha_http_request_duration_seconds_count{method,route,status}`
- `akasha_http_request_duration_seconds_sum{method,route,status}`
- `akasha_http_request_duration_seconds_bucket{method,route,status,le}`
- `akasha_tool_calls_in_progress`
- `akasha_tool_calls_total{tool,outcome}`
- `akasha_audit_write_failures_total`
- `akasha_sweeper_ticks_total{worker,status}`
- `akasha_sweeper_tick_duration_seconds_count{worker,status}`
- `akasha_sweeper_tick_duration_seconds_sum{worker,status}`
- `akasha_sweeper_rows_total{worker,outcome}`
- `akasha_background_queue_collect_success`
- `akasha_background_queue_rows{queue,state}`
- `akasha_background_queue_oldest_due_seconds{queue}`
- `akasha_dependency_up{name="postgres"}`
- `akasha_dependency_check_duration_seconds{name="postgres"}`
- `akasha_dependency_call_duration_seconds_count{dependency,outcome}`, with `_sum` and
  `_bucket{dependency,outcome,le}`

HTTP labels are deliberately low-cardinality and privacy-safe. `route` is a
static route name (`/v1/memory/search`, `/mcp`, `/healthz`, `/readyz`,
`/admin/memory`, `/metrics`, or `unknown`), never the raw URL or query string.
Metrics do not include bearer tokens, organization IDs, request bodies, search
queries, or memory content.

When tool calls are slow, `akasha_dependency_call_duration_seconds` shows which dependency
takes the time. `dependency` is `postgres`, `vector` or `embedding`, and `outcome` is `ok`
or `error`. A PostgreSQL call is one statement and includes the wait for a lock. With
pgvector, a vector call also counts as PostgreSQL calls. The 95th percentile of each:

```promql
histogram_quantile(0.95, sum by (dependency, le) (rate(akasha_dependency_call_duration_seconds_bucket[5m])))
```

Sweeper metrics are emitted only after a loop tick has run in the HTTP process.
`worker` is `compaction` or `ingest`; `status` is `success` or `error`;
`outcome` is a bounded row outcome such as `scanned`, `cleaned`, `completed`,
`retried`, or `failed`. If both sweepers are disabled, these series stay empty.

The dedicated `npm run start:worker` process currently has no HTTP metrics
listener. Prometheus scrape configs scrape configured targets; a process without
an HTTP listener is not a scrape target. Add a worker-local metrics endpoint or
sidecar only if Prometheus must scrape per-worker tick counters from that
process.

[prometheus-alerts.example.yml](prometheus-alerts.example.yml) has ready alert rules
for these series: service or dependency down, share of server errors, failed or
waiting queue rows, and lost audit rows.

Background queue gauges are collected on each `/metrics` scrape from Postgres.
`queue` is `ingest` or `compaction`; `state` is `pending`, `due`, or `failed`.
`due` means work is eligible for the next sweeper claim. If collection fails,
`akasha_background_queue_collect_success` is `0` and the scrape still returns
200 with no error details in the metrics body.

Dependency gauges use the most recent `/readyz` report. If `/readyz` has not
run yet, dependency metrics are omitted. `/metrics` does not call readiness
probes for Postgres, Qdrant, or OpenAI, but it does issue read-only Postgres
backlog count queries for the background queue gauges.

## Upgrade the memory service

The server migrates the database when it starts, and an older build refuses a newer
schema. So the way back is the backup from before the upgrade. Read the changelog
between the two versions first.

```bash
set -eu
cd /opt/akasha
set -a; . ./.env; set +a

# 1. Back up and verify. Note the commit: it is the build to go back to.
git rev-parse HEAD
npm run backup:create
npm run backup:verify

# 2. Stop the app, and a separate worker if you run one.
docker compose stop app

# 3. Get and build the new version.
git fetch && git checkout NEW_COMMIT_OR_TAG
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci && npm run build
docker compose build app

# 4. Migrate, then start.
docker compose run --rm app npm run db:migrate
docker compose up -d --wait app

# 5. Check.
curl -fsS http://localhost:8787/readyz
node dist/src/cli.js index-check --all
```

Memories saved between the backup and the stop are missing in the backup. To lose
none of them on the way back, run step 2 before step 1.

**Go back.** Check out the commit from step 1, build it as in step 3, and compare the
schema numbers:

```bash
docker compose exec -T postgres psql -U memory -d memory_os -At -c "SELECT version FROM applied_schema"
jq .schemaVersion "$BACKUP_DIR/manifest-YYYYMMDD-HHMM.json"
```

With the same number, start the old build on the current data. With a higher number in
the database, do the [production restore](#production-restore) with the backup from
step 1. Memories saved after that backup are then only in the `_old` database.

## Upgrade the vector store

| Store | Tested version | Also expected to work |
|---|---|---|
| PostgreSQL | 16 | |
| pgvector | 1.0.0 | |
| Qdrant | 1.13.2 | 1.14 and 1.15: the client 1.14.1 warns when the server is more than one minor version away |

Vectors can always be built again from PostgreSQL, so upgrade with an empty store
instead of converting the old files.

**Qdrant.** Back up first. Then set `QDRANT_IMAGE=qdrant/qdrant:NEW_VERSION` in `.env`,
where the restore drill finds it too: a snapshot cannot be restored into an older version.
Put a new volume into `compose.override.yaml`, which Compose reads on its own. The old
volume stays for the way back:

```yaml
volumes:
  qdrant_storage:
    name: akasha_qdrant_NEW_VERSION
```

```bash
docker compose stop app
docker compose up -d --wait qdrant app
node dist/src/cli.js reindex --all
node dist/src/cli.js index-check --all
```

The two commands need the host settings of the backup job (`DATABASE_URL`, `QDRANT_URL`,
`QDRANT_API_KEY`) and the embedding settings of the server. Until `reindex` is done,
search finds the other memories by their text only. To go back, remove `QDRANT_IMAGE` and
the override, run `docker compose up -d qdrant`, then `index-check --all --repair` for the
memories saved in between.

**pgvector.** Back up, use an image with the same PostgreSQL major version and the same
C library, and then update the extension as a database admin:

```bash
docker compose exec postgres psql -U memory -d memory_os -c "ALTER EXTENSION vector UPDATE"
node dist/src/cli.js index-check --all
```

Read the release notes of pgvector: some versions ask for a `REINDEX`. Going back needs
the backup.

**PostgreSQL major version.** The files of one major version do not open in another.
Back up, start the new version with an empty volume, and do the
[production restore](#production-restore).

## Schema migrations

All migrations are idempotent and applied at bootstrap. Migrations currently
span `001-018`; new migrations append the next unused number after that range.
To add a new migration:

1. Create `src/db/migrations/NNN_description.sql` (next sequence number, currently `019_*.sql`).
2. Append the filename to `MIGRATION_FILES` in `src/infrastructure/postgres/migrate.ts`.
3. Append the SQL to `embeddedPostgresMigrationSql` in the same file
   (production fallback when SQL files aren't on disk).
4. Use `CREATE … IF NOT EXISTS` and `ADD COLUMN IF NOT EXISTS`.

To verify locally without affecting your dev DB:

```bash
docker compose exec postgres psql -U memory -d memory_os -c "\d memory_archive"
```

## Common runbooks

### "Apply ran but Qdrant looks stale"

Check `qdrantPointsPending` in the apply response. If > 0, the sweeper
will drain (enable it if not already). Verify with:

```sql
SELECT qdrant_status, COUNT(*) FROM memory_archive GROUP BY 1;
```

### "Searches return nothing after migration"

You probably switched `EMBEDDING_PROVIDER` or `OPENAI_EMBEDDING_MODEL`
without reindexing. Run:

```bash
node --env-file=.env dist/src/cli.js reindex --all
node --env-file=.env dist/src/cli.js index-check --all
```

### "Server refuses to start with 'fail-closed' error"

Either set `MEMORY_API_TOKENS` (production) or bind to loopback
(`HOST=127.0.0.1`, dev). See `assertSafeAuthConfig` in
`src/app/server.ts`.

### "I lost my MEMORY_API_TOKENS — how do I recover?"

The tokens are in `.env`. If you lost the .env, generate new ones
(`openssl rand -hex 32`) and update both `.env` and every client. Old tokens
become invalid the moment the new `.env` is loaded (server restart).
