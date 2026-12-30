# Self-Hosted Operations

This runbook covers the active Postgres operator stack with Qdrant by default
or pgvector for Postgres-only deployments. SQLite remains only in historical
planning/design documents and is not part of the deployed runtime path.

## Deployment operations

Bring up the data plane and operator service:

```bash
(umask 077 && cp .env.example .env)
${EDITOR:-vim} .env   # set POSTGRES_PASSWORD, QDRANT_API_KEY, MEMORY_API_TOKENS
docker compose build app
docker compose up -d postgres qdrant
npm run build
docker compose run --rm app npm run db:migrate
docker compose up -d app
```

If the service has [its own database user](security.md#database-user), run the migrate
command from that section instead.

Check the private operator surface:

```bash
curl http://127.0.0.1:8787/healthz
```

Expected response:

```json
{"success":true,"data":{"ok":true,"version":"1.0.0"}}
```

## Nightly backups

Review the relevant environment variables, then run the packaged backup job:

```bash
npm run backup:create
```

Relevant variables:

- `BACKUP_DIR`
- `DATABASE_URL`
- `VECTOR_BACKEND`
- `QDRANT_URL`
- `QDRANT_COLLECTION_NAME` (optional, defaults to `memory_chunks_v1`)
- `QDRANT_API_KEY` (optional for unauthenticated local deployments)
- `BACKUP_TARGET_HOST` (optional; when non-empty, backup scripts copy artifacts with `ssh`/`scp`)
- `BACKUP_TARGET_DIR` (optional, defaults to `BACKUP_DIR` on the remote host)
- `BACKUP_ENCRYPTION_KEY_FILE` (optional; 32-byte AES data key, supplied
  directly or by your KMS/secret manager)
- `BACKUP_ENCRYPTION_KEEP_PLAINTEXT` (optional; defaults to false)

Set `BACKUP_ENCRYPTION_KEY_FILE` for every copy that leaves the host. Create a key with
`(umask 077 && openssl rand -hex 32 > akasha-backup-data-key)`, and [keep it and
`.env` away from the backups](deployment.md#off-host-backups).

With `VECTOR_BACKEND=qdrant`, `npm run backup:create` captures Postgres and
Qdrant snapshot data. The backup scripts create and copy:

- `postgres-YYYYMMDD-HHMM.sql.gz`
- `qdrant-YYYYMMDD-HHMM.snapshot`
- `qdrant-memory_chunks_v1-YYYYMMDD-HHMM.json`
- `manifest-YYYYMMDD-HHMM.json`

The Qdrant metadata sidecar name includes the collection name.

When `BACKUP_ENCRYPTION_KEY_FILE` is set, `backup:create` encrypts the
Postgres dump and Qdrant snapshot with AES-256-GCM, rewrites the manifest to
point at `.enc` artifacts, records ciphertext checksums, and removes plaintext
artifacts unless `BACKUP_ENCRYPTION_KEEP_PLAINTEXT=true`. If
`BACKUP_TARGET_HOST` is also set, only the encrypted artifacts, manifest, and
non-sensitive Qdrant metadata sidecar are copied off-box. KMS integration is
intentionally external: decrypt or write a data key to
`BACKUP_ENCRYPTION_KEY_FILE` immediately before the backup job, then remove it
after the job under your scheduler/secret-manager policy.

To decrypt one artifact before a restore command:

```bash
export BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/akasha-backup-data-key
export BACKUP_ENCRYPTED_INPUT=/var/lib/developer-memory-os/backups/postgres-YYYYMMDD-HHMM.sql.gz.enc
export BACKUP_DECRYPTED_OUTPUT=/var/lib/developer-memory-os/backups/postgres-YYYYMMDD-HHMM.sql.gz
npm run backup:decrypt
```

That is where the [production restore](operations.md#production-restore) looks for it. The
file holds every memory as plain text, so delete it after the restore.

With `VECTOR_BACKEND=pgvector`, vectors live in Postgres; Qdrant snapshot data
is not part of the logical data path. `npm run backup:create` now skips
`scripts/snapshot-qdrant.sh` for pgvector, so pgvector operators do not need
`QDRANT_URL` for backups. Use `npm run backup:create:qdrant` or
`npm run backup:create:pgvector` when you want the command to ignore the current
environment default.

### systemd timer example

`/etc/systemd/system/akasha-backup.service`:

```ini
[Unit]
Description=Akasha backup
Wants=network-online.target
After=network-online.target
# Tells you about a failure; see the alert unit below.
OnFailure=akasha-alert@%n.service

[Service]
Type=oneshot
WorkingDirectory=/opt/akasha
EnvironmentFile=/opt/akasha/.env
# DATABASE_URL in .env must use a host address such as 127.0.0.1.
ExecStart=/usr/bin/npm run backup:create
ExecStartPost=/usr/bin/npm run backup:verify
```

`/etc/systemd/system/akasha-backup.timer`:

```ini
[Unit]
Description=Run Akasha backup nightly

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true
Unit=akasha-backup.service

[Install]
WantedBy=timers.target
```

Enable it with:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now akasha-backup.timer
```

`/etc/systemd/system/akasha-alert@.service` sends the name of the failed unit. Use your
own command for mail or chat:

```ini
[Unit]
Description=Report the failure of %i

[Service]
Type=oneshot
ExecStart=/usr/local/bin/notify-operators "%i failed on %H"
```

For the weekly restore test, write `/etc/systemd/system/akasha-restore-smoke.service`
like the backup service, with `ExecStart=/usr/bin/npm run restore:smoke` and a second
`EnvironmentFile=` for the [`RESTORE_*` settings](#restore-smoke). Its timer has
`OnCalendar=Sun *-*-* 05:00:00`.

## Backup verification

Run the verification helper against the newest manifest:

```bash
npm run backup:verify
```

It passes only when the newest manifest is less than 24 hours old and every file in it
exists in `BACKUP_DIR` with the checksum of the manifest. When `BACKUP_TARGET_HOST` is
set, the manifest and the files on that host must match too. Without it the output says
that there is no copy on another host.

## Restore smoke

Run a disposable restore check against the newest manifest in `BACKUP_DIR`. It checks the
backup, not a running server.

For a complete local default-Qdrant proof that owns both source and restore
containers, ports, volumes, credentials, and its temporary backup directory,
run the repository runner. It refuses occupied ports and does not attach to an
existing deployment:

```bash
./tests/eval/run-backup-restore.sh
```

For authenticated HTTP MCP, set `RESTORE_SMOKE_API_TOKEN` to a token configured in the restored app's `MEMORY_API_TOKENS`. Set `RESTORE_SMOKE_EXPECTED_CONTENT` to check the recovered search content and the pack's selected memory ID and content. The disposable runner sets these automatically and also compares the restored Qdrant point ID, payload, and vector with the source.

Qdrant manifests require `RESTORE_QDRANT_URL` and
`RESTORE_SMOKE_QDRANT_RESTORE_CMD`. Pgvector manifests skip the Qdrant restore
step and validate with `VECTOR_BACKEND=pgvector`.

An encrypted backup needs `BACKUP_ENCRYPTION_KEY_FILE`. The files are decrypted into a
private folder below `TMPDIR`, the restore commands get those paths, and the folder is
removed at the end. `RESTORE_POSTGRES_URL` must work from the host, because the rows are
counted there. The disposable database gets its name and password from the same `.env`.

```bash
set -a; . ./.env; set +a
export RESTORE_POSTGRES_PORT=15432
export RESTORE_QDRANT_PORT=16333
export RESTORE_APP_PORT=18787
export RESTORE_POSTGRES_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${RESTORE_POSTGRES_PORT}/${POSTGRES_DB}"
export RESTORE_QDRANT_URL="http://127.0.0.1:${RESTORE_QDRANT_PORT}"
export RESTORE_SMOKE_API_TOKEN="${MEMORY_API_TOKENS%%[:,]*}"
export RESTORE_SMOKE_PROJECT_KEY="project-alpha"
export RESTORE_SMOKE_ORGANIZATION_ID="default"
export RESTORE_SMOKE_SEARCH_QUERY="continue work"
export RESTORE_SMOKE_PACK_TASK="continue work"
export RESTORE_SMOKE_POSTGRES_RESTORE_CMD='set -eu; sql="$(mktemp)"; trap "rm -f -- \"$sql\"" EXIT; gunzip -c "$RESTORE_SMOKE_POSTGRES_ARTIFACT_PATH" > "$sql"; psql -X -v ON_ERROR_STOP=1 "$RESTORE_POSTGRES_URL" < "$sql"'
export RESTORE_SMOKE_QDRANT_RESTORE_CMD='curl -fsS -H "api-key: $QDRANT_API_KEY" -X POST "$RESTORE_QDRANT_URL/collections/$RESTORE_SMOKE_QDRANT_COLLECTION_NAME/snapshots/upload?priority=snapshot" -F "snapshot=@$RESTORE_SMOKE_QDRANT_ARTIFACT_PATH"'
npm run restore:smoke
```

For Qdrant manifests, this helper:

- boots `docker compose -f compose.yaml -f compose.restore-smoke.yaml -p restore-smoke up -d postgres qdrant`
- resolves the newest manifest and artifact paths from `BACKUP_DIR`
- restores the newest Postgres dump into the isolated database
- restores the newest Qdrant snapshot into the isolated vector store
- compares the rows of every table, the schema number and the number of vectors with the manifest, and prints the age of the backup
- starts the `app` service only after both restores succeed and waits for `/readyz`; prints the time from the empty databases to the ready server
- runs one `search_memory` query and one `build_context_pack` call through the restored app's authenticated HTTP MCP endpoint
  using `RESTORE_SMOKE_ORGANIZATION_ID` when set (or `LEGACY_ANONYMOUS_SEARCH=true` for intentional legacy org-blind checks)
- tears the disposable environment down with `docker compose -f compose.yaml -f compose.restore-smoke.yaml -p restore-smoke down -v`

For pgvector manifests, it boots the pgvector compose overlay, restores only the
Postgres dump, skips the Qdrant snapshot command, and runs the same
search/context-pack checks with `VECTOR_BACKEND=pgvector`.

Manual teardown is still safe if a shell command fails mid-run:

```bash
docker compose -f compose.yaml -f compose.restore-smoke.yaml -p restore-smoke down -v
```
