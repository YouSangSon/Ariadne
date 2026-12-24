> **English** | [한국어](CHANGELOG.ko.md)

# Changelog

This file records notable changes to the Ariadne memory package. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `backup:create` failed silently: when `pg_dump` failed, it wrote an empty
  dump with a valid checksum and exited 0. It now fails and writes nothing.
  Check older backups with `npm run restore:smoke`.
- Backup files are readable only by their owner.
- A dropped Postgres connection no longer stops the server.
- A failed embedding model download is retried on the next call.
- The compose `app` container no longer takes `QDRANT_URL` from `.env`, where
  the example value points at the host. Use `COMPOSE_QDRANT_URL` for an
  external Qdrant. OAuth and `PG_*` settings now reach the container.
- Shutdown closes open MCP streams after five seconds instead of hanging.
- Background sweepers wait for Postgres and Qdrant at startup instead of
  staying off.
- An unchanged schema is no longer re-applied at every start, so a restart
  does not wait for a running backup.
- The production restore steps stop at the first error and replace only the
  Postgres volume.

### Changed

- Calls to Qdrant and the OpenAI embeddings API time out after 30 seconds.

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
