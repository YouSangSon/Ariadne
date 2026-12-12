> **English** | [한국어](CHANGELOG.ko.md)

# Changelog

This file records notable changes to the Ariadne memory package. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

No changes yet.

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
