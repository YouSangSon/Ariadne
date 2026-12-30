> **English** | [한국어](deployment.ko.md)

# Deployment

This document covers production deployment of Akasha. For local
development setup, see [README.md](../README.md). For ops procedures
(backup, restore, compaction), see [operations.md](operations.md).

## Topology

The smallest production deployment is one host running three containers:
Postgres, Qdrant, and the app. The bundled `compose.yaml` is exactly that.

```
┌─────────── host ────────────┐
│  reverse-proxy (nginx/caddy)│ ← TLS, optional
│            │                │
│   port 8787│                │
│            ▼                │
│         ┌─app─┐             │
│         │     │             │
│  ┌──────┼─────┼──────┐      │
│  │      │     │      │      │
│  ▼      ▼     ▼      ▼      │
│ pg    qdrant ⌷⌷⌷ disk       │
└─────────────────────────────┘
```

For multi-replica deploys, use external Postgres + Qdrant (managed or
self-hosted) and run multiple `app` instances behind a load balancer.

## Pre-deployment checklist

- [ ] **Strong secrets** — set `POSTGRES_PASSWORD`, `QDRANT_API_KEY` and
      `MEMORY_API_TOKENS` to generated values (`openssl rand -hex 32`). Compose
      stops when one of the first two is missing. The server refuses the old
      example token `local-dev-token` on a non-loopback host.
- [ ] **Bind / TLS** — with Compose the port is published on `127.0.0.1` only. Without
      Compose, use `HOST=0.0.0.0` only behind a reverse proxy that
      terminates TLS. Direct internet exposure with `0.0.0.0` and no proxy
      is not supported.
- [ ] **Token-org binding** — production `MEMORY_API_TOKENS` should bind
      tokens to orgs (`token:org` syntax) to enforce multi-tenant isolation.
      Give agents the `write` or `read` [role](configuration.md#token-roles).
      Static tokens are for machines; let people sign in with OAuth.
- [ ] **Rate limit** — set `RATE_LIMIT_PER_MINUTE` to a sane production
      value (e.g., 300). Unset = unlimited, not recommended.
- [ ] **Background sweepers** — Compose turns the ingest sweeper on. Otherwise
      enable compaction/ingest sweepers on exactly
      one continuously-running HTTP replica, or run one dedicated
      `npm run start:worker` process with the sweeper env flags set.
- [ ] **Backups** — schedule `npm run backup:create` (cron / systemd timer)
      and verify with `npm run restore:smoke` periodically.
- [ ] **Resource limits** — each Compose service may use 2 GB of memory and 2 CPUs.
      Change them with `APP_MEMORY_LIMIT`, `APP_CPU_LIMIT` and the same names with
      `POSTGRES_` and `QDRANT_`. On a machine with one CPU set the CPU limits to `1`,
      or Docker refuses to start the containers.
- [ ] **Monitoring** — wire `/readyz` to your orchestrator's readiness probe
      and the pino logs (stderr) to your log aggregator. `/readyz` always
      probes Postgres, probes Qdrant only when `VECTOR_BACKEND=qdrant`, and
      probes OpenAI only when `EMBEDDING_PROVIDER=openai`. Returns 503 if
      Postgres is unreachable, so your orchestrator will drain traffic
      automatically. Qdrant or OpenAI alone gives 200 with `degraded`.

## Single-host compose deployment

The bundled `compose.yaml` is production-grade for single-host deployments:

```bash
# 1. Clone
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne/packages/memory

# 2. Production .env (don't reuse dev values!)
(umask 077 && cp .env.example .env)
${EDITOR:-vim} .env
#   - MEMORY_API_TOKENS with token:org bindings
#   - Strong POSTGRES_PASSWORD, QDRANT_API_KEY
#   - RATE_LIMIT_PER_MINUTE=300
#   - COMPACTION_SWEEP_ENABLED=true (or set this only on a dedicated worker)
#   - NODE_ENV=production
#   HOST has no effect here: Compose publishes the port on 127.0.0.1 only.

# 3. Build + run
docker compose up -d
docker compose exec app npm run db:migrate
docker compose logs -f app

# 4. Verify
curl http://localhost:8787/readyz | jq
```

For Postgres-only deployments, set `VECTOR_BACKEND=pgvector`, enable the
`vector` extension once as a database admin, and omit Qdrant credentials. The
bundled `compose.yaml` still needs a `QDRANT_API_KEY`, because it starts Qdrant.
`/readyz` will not probe Qdrant in this mode.

## Installing without internet

Prepare the files on a connected computer with the same processor type (`uname -m`).
Create `.env` there as in step 2 above, then run in `packages/memory`:

```bash
docker compose pull postgres qdrant
docker compose build app
docker compose up -d --wait postgres qdrant
docker compose run --rm app npm run db:migrate
docker compose run --rm app node dist/src/cli.js pack --organization-id default --project warm-up --task "load the model"
docker compose run --rm --no-deps app ls node_modules/@huggingface/transformers/.cache/Xenova
docker save -o akasha-images.tar $(docker compose config --images)
docker compose run --rm --no-deps -T app tar -C node_modules/@huggingface/transformers/.cache -c . > akasha-model.tar
```

`ls` must print `all-MiniLM-L6-v2`. An empty list means that the model could not be
downloaded; the reason is in the output of the command before it.

Copy the `Ariadne` folder without its `.env`, `akasha-images.tar` and `akasha-model.tar`
to the other computer. Create a new `.env` there, keep the folder names, because the image
of the service is named after its folder, and run in `packages/memory`:

```bash
docker load -i akasha-images.tar
docker compose run --rm --no-deps -T app tar -C node_modules/@huggingface/transformers/.cache -x < akasha-model.tar
docker compose up -d --no-build
docker compose exec app npm run db:migrate
curl http://localhost:8787/readyz
```

For an upgrade, repeat all steps. With `EMBEDDING_PROVIDER=openai` the service needs the
network, so leave the default. The commands outside the containers, such as the backup
job, also need `node_modules`: copy the folder after `npm ci && npm run build`.

## Behind a reverse proxy

### nginx

```nginx
server {
  listen 443 ssl http2;
  server_name memory.example.com;

  ssl_certificate     /etc/letsencrypt/live/memory.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/memory.example.com/privkey.pem;

  location / {
    proxy_pass         http://127.0.0.1:8787;
    proxy_set_header   Host              127.0.0.1;
    proxy_set_header   X-Real-IP         $remote_addr;
    proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;

    # Health probes don't need rate limiting at proxy layer.
    # The MCP/HTTP API has its own per-token bucket.
  }
}
```

The proxy forwards external traffic to the loopback port. Compose publishes the port
only there. Without Compose, set `HOST=127.0.0.1` in `.env`.

An app that binds to loopback accepts only loopback names in `Host` on `/mcp` and
`/v1/*`, so the proxy must rewrite the header. Forwarding the public name returns 403.

Set `MEMORY_API_TOKENS` or OAuth before you add the proxy. On loopback the app
starts without them, and the proxy would then publish it without a login.

### Caddy

```caddy
memory.example.com {
  reverse_proxy 127.0.0.1:8787 {
    header_up Host 127.0.0.1
  }
}
```

Caddy handles TLS automatically.

## Migrating from existing data

If you're moving an existing memory store into Akasha:

1. **Format your records** as `add_memory` calls (CSV → script → API).
2. **Bulk insert** via the HTTP API or by direct Postgres COPY (followed by
   `reindex_memory` to populate Qdrant).
3. **Apply compaction in dry-run first** to see what would be archived;
   then `dryRun=false` once you're satisfied.

## Upgrading

A new version may change the schema when it starts, and the old version then refuses the
database. Back up and verify first, and follow [operations.md §Upgrade the memory
service](operations.md#upgrade-the-memory-service), which also has the way back.
For Qdrant, pgvector and PostgreSQL see [§Upgrade the vector
store](operations.md#upgrade-the-vector-store).

## Scaling notes

The app process is stateless except for the per-token rate limiter
(process-local in-memory). Multiple replicas behind a round-robin load balancer
work fine, but the effective application rate limit can scale with the number
of replicas because each replica has its own bucket. If you need a strict
deployment-wide quota, enforce it at the shared reverse proxy or edge layer.

**Sweeper coordination**: enable `COMPACTION_SWEEP_ENABLED=true` and/or
`INGEST_SWEEP_ENABLED=true` on **only one** continuously running HTTP replica by
default, or leave them disabled on HTTP replicas and run one dedicated
`npm run start:worker` process with those env flags set. Each sweep tick claims
pending rows with one
atomic `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING`
statement, pushing `qdrant_next_retry_at` into a short visibility window so a
crashed worker's rows become due again automatically. Operators who need
higher cleanup throughput can enable more workers, but one enabled worker is
still the recommended baseline to avoid unnecessary duplicate Qdrant traffic.

**Postgres scaling**: read replicas are not yet supported (`searchMemory`
and `listMemory` always read from the primary). For high read volume,
scale vertically.

**Qdrant scaling**: Qdrant supports clustering. The current single-instance
client doesn't fan out to a cluster, but `QDRANT_URL` accepts any
Qdrant-compatible endpoint.

## Off-host backups

A copy on the same machine is lost with it, and someone who takes over the machine can
delete it. There are two ways to have another copy.

**The backup host fetches (recommended).** The service host then has no access to the
copies. Leave `BACKUP_TARGET_HOST` empty. Only the account that makes the backups can
read them, so put the public key of the backup host into the `~/.ssh/authorized_keys` of
that account, limited to reading this one folder. `rrsync` comes with rsync:

```text
command="rrsync -ro /var/lib/developer-memory-os/backups",restrict ssh-ed25519 AAAA... backup-host
```

Then run this on the backup host after the nightly backup. `/` means the backup folder:

```bash
rsync -a --ignore-existing <account>@memory.example.com:/ /srv/akasha-backups/
```

Storage that keeps every version for a fixed time (object lock, write-once) works as
well.

**The service host sends.** `BACKUP_TARGET_HOST` activates an scp copy after the local
snapshot completes, and `backup:verify` then checks both copies. It needs an SSH key
without a passphrase, so whoever controls the service host can also delete these copies:

```bash
BACKUP_DIR=/var/lib/developer-memory-os/backups
BACKUP_TARGET_HOST=backup@backup.example.com
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/akasha-backup-data-key
```

In both cases:

- Set `BACKUP_ENCRYPTION_KEY_FILE`. The artifacts are then encrypted, and no plain copy
  leaves the host.
- Keep the key and a copy of `.env` in a password manager or secret store, not next to
  the backups and not only on the service host. Whoever has the key and the backups can
  read everything. Without the key nobody can restore them.
- Keep copies longer than an intrusion may stay unnoticed, for example 90 days.

See [docs/operations.md](operations.md) for the schedule and retention.

## Disaster recovery

**Note:** `/readyz` actively probes Postgres, the active vector backend
(Qdrant only when `VECTOR_BACKEND=qdrant`; pgvector uses Postgres), and OpenAI
when `EMBEDDING_PROVIDER=openai`. It returns 503 if Postgres is unreachable, and 200
with `degraded` if only another one is. Once dependencies recover from a transient failure, the next
request bootstraps the canonical-services singleton again (no app restart
needed).

If a host goes away entirely, restore from the latest backup. You need the backup files,
and from their separate place the `.env` and the backup key.

1. On the new host, clone the repository and check out the commit that made the backup
   (`productCommit` in the manifest). Put `.env` in place and run
   `docker compose up -d --wait postgres qdrant`.
2. Compare the files with the checksums: run `npm ci && npm run build`, then
   `npm run backup:verify` with `BACKUP_DIR` set to the copied files and
   `BACKUP_TARGET_HOST` empty. A backup older than 24 hours is refused with that message;
   then compare `sha256sum` of each file with the manifest.
3. [Decrypt](self-hosted-operations.md#nightly-backups) `.enc` files.
4. Do the [production restore](operations.md#production-restore). It loads PostgreSQL,
   compares the rows with the manifest, loads Qdrant and starts the app.
5. Check the restored server itself. `restore:smoke` does not do that: it restores into a
   separate, disposable stack.

   ```bash
   curl -fsS http://127.0.0.1:8787/readyz | jq          # every check "ok"
   node dist/src/cli.js index-check --all               # vectors match PostgreSQL
   curl -fsS -X POST http://127.0.0.1:8787/v1/memory/search \
     -H "Authorization: Bearer ${MEMORY_API_TOKENS%%[:,]*}" -H "Content-Type: application/json" \
     -d '{"projectKey":"my-project","organizationId":"default","query":"text of a memory you know"}' | jq
   ```

6. Set up the backup schedule on the new host, then move the traffic.

How much data and time this costs is in [operations.md §Recovery
objectives](operations.md#recovery-objectives).
