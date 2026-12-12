# DECISIONS

This file records the design decisions the current code depends on: what was
chosen, why, and what it costs. Runtime structure is described in
[docs/architecture.md](docs/architecture.md); public surfaces are listed in
[CONTRACTS.md](CONTRACTS.md); terms are defined in [CONTEXT.md](CONTEXT.md).

## Storage and identity

### Postgres is canonical; the vector index is a projection

Decision: store every memory record, source, chunk, and retry intent in
Postgres. Qdrant or pgvector holds only derived vectors.

Why:
- One authoritative store makes reindex, restore, and backend switches
  possible without losing data.
- `reindex_memory` rebuilds vectors from retained Postgres chunks, so a lost or
  incompatible index is repairable.

Tradeoff: a rebuilt index cannot recover canonical rows that were deleted.
Backups remain required.

### Chunk-derived UUID vector point IDs

Decision: encode each positive `memory_chunks.id` injectively as a deterministic
UUIDv8-shaped string (`src/application/indexing/point-builder.ts`) and use the
same literal in Qdrant and pgvector.

Why:
- Qdrant rejects arbitrary string point IDs such as `chunk:<id>`.
- The chunk ID is already the global canonical identity, so hashing, random
  UUIDs, and an extra mapping table are unnecessary.
- One builder keeps add, refresh, retry, reindex, rollback, and unarchive paths
  consistent.

Tradeoff: points written under an older ID scheme converge only through a
record-scoped reindex. A failed vector delete is reported, never turned into a
silent success.

### Every operation is organization-scoped

Decision: bind every read and write to one `organizationId`. Read paths are
strict by default; `LEGACY_ANONYMOUS_SEARCH=true` is the only opt-out.

Why: an organization is the tenant boundary. A record from another organization
must never influence results, and single-user deployments are the N=1 case of
the same code path, so there is no separate "personal mode".

Tradeoff: callers must pass an organization (or use an organization-bound
token) on search, context-pack, and compact reads.

## Write path

### Serialize writers on a reserved Postgres connection

Decision: hold a Postgres session advisory lock on one reserved connection, and
create every scoped repository and the pgvector adapter from that connection.
Commit the canonical change and its retry intent before any external vector
call.

Why:
- Reindex, update, archive, and restore can race on the same record.
- A single long SQL transaction around embedding and Qdrant calls would hold
  locks during network I/O, and an interruption would lose the retry intent.
  Committing the intent first lets the ingest sweeper finish the work later.
- New records lock their ID after `INSERT` and before commit. Restore locks the
  archive key first and stores the new record, its retry job, and the
  completion marker together. Reindex works from the first canonical ID cutoff,
  so it terminates.

Tradeoff: a session lock cannot cancel or fence a Qdrant request that was
already sent before the database connection dropped. The operations guide
describes the cleanup and reindex steps after such an incident. No revision or
compare-and-swap layer is added.

### Chunk with the embedding model's real tokenizer

Decision: split long content with the same tokenizer the transformers provider
uses, counting special tokens and overlap, and cut the original text instead of
decoding tokens into a new string.

Why: a fixed word count does not match the model's 512-token input limit. Text
past the limit would never reach inference, so edits there would not change the
vector. Cutting the original text keeps exact UTF-16 offsets.

Tradeoff: chunk boundaries depend on the tokenizer. After a model change, run
`reindex_memory`; reindex preserves the IDs of chunks that did not change.
Direct embedding queries over the limit return HTTP 400 instead of being
truncated.

## Retrieval

### Query evidence outranks unrelated metadata

Decision: project scope breaks ties between equal scores only, and the vector
and lexical signals each contribute up to 100 points in the shared ranker
(`src/domain/policies/rank-results.ts`).

Why: a user-scope memory that is the strongest vector and lexical match must be
able to beat a project decision that matches only on metadata. A project-scope
head start pushed such answers below the `k=5` cutoff.

Tradeoff: strong hybrid relevance can now outrank authoritative-looking but
unrelated decisions. The retrieval evaluation protects the measured behavior.

### Bounded context packs

Decision: `build_context_pack` accepts an optional `maxOutputBytes` that limits
the exact UTF-8 size of the compact structured result
(`src/application/tools/context-pack-result.ts`).

Why:
- Per-section count caps do not bound the size of a pack with long memories.
- A byte budget is reproducible for the same input and needs no model-specific
  tokenizer.

Rules:
- The selected decisions and constraints, the trust-boundary notice, and the
  task must fit, or the call fails with HTTP 400 and no partial pack.
- Remaining memories are added whole in their original rank order.
- The budget covers `sections`, Markdown, IDs, rationale, and budget metadata.
  The run record stores exactly the IDs and Markdown that were returned.
- Omitting the option keeps the default output. MCP keeps both structured
  output and the JSON text fallback.

Tradeoff: the budget limits the HTTP data object, not the HTTP envelope or the
whole MCP message. Lower model input tokens or latency must be measured
separately.

## Public surface

### One service registry behind three transports

Decision: MCP stdio, MCP Streamable HTTP at `/mcp`, and JSON HTTP under `/v1/*`
dispatch to the same registry and share the tool descriptors in
`src/interfaces/mcp/tool-schemas.ts`.

Why: one schema and one handler per tool keep validation, organization checks,
and error behavior identical across transports.

Tradeoff: MCP-only context tools (`list_workspace_roots`,
`add_memory_interactive`, `classify_memory_candidate`) depend on client
capabilities and have no JSON HTTP route.

### Contract inventory before structural change

Decision: keep `CONTRACTS.md` as the inventory of transport envelopes, service
tools, routes, operator endpoints, CLI scripts, and migration files, and check
it in `tests/scripts/public-docs-drift.test.ts`.

Why: a small inventory with a drift test is cheaper than a full OpenAPI
document and catches accidental contract changes during refactors.

Tradeoff: it is not an OpenAPI replacement. Per-tool schema detail stays in
`docs/api-reference.md` and the tool descriptors.

### Paired public docs checked by tests

Decision: every public page under `docs/` has an English and a Korean file, and
both docs indexes list each pair. The drift test enforces this and pins key
statements in the README, contributor, security, and operations docs.

Why: the existing `npm test` run already covers CI, so no extra job or
dependency is needed.

## Code structure

### Layered architecture with compatibility facades

Decision: organize the package as one bounded context with `domain`,
`application`, `infrastructure`, `interfaces`, and `composition` layers.
Historical module paths such as `src/mcp/` and `src/store/` remain as
re-export facades.

Why:
- Inner code stays free of SDKs, SQL pools, the filesystem, and environment
  configuration, so policies and use cases are testable without I/O.
- Existing commands, imports, and scripts keep working.

How it is enforced: `architecture-map.json` assigns every production file to a
layer, and `tests/architecture` checks imports, re-exports, inventory
omissions, and the export snapshot in `tests/architecture/public-exports.json`.

Tradeoff: the facades are extra files that must stay thin. New code imports the
layered owner, not the facade.

## Operations

### Dedicated background worker

Decision: `npm run start:worker` runs the compaction and ingest sweepers outside
the HTTP replicas. The HTTP server keeps its opt-in in-process sweepers.

Why:
- Sweepers are background work, not request handling.
- Claim queries already use visibility timeouts and `FOR UPDATE SKIP LOCKED`,
  so several processes can share the queues safely.

Tradeoff: the worker has no HTTP metrics listener; it logs tick activity. HTTP
`/metrics` still exposes the Postgres backlog gauges. Add a worker-local
metrics endpoint or sidecar only when Prometheus must scrape per-worker tick
counters.

### Qdrant server and client stay one minor apart

Decision: bundle Qdrant server 1.13.2 and pin the JavaScript client to
compatible `~1.14.1` patches.

Why:
- The Qdrant client supports at most one minor version of difference from the
  server.
- Jumping a named server volume across many minors crosses sequential storage
  migrations and risks irreversible data loss.

Tradeoff: newer client features wait for a planned server upgrade with a
backup.

### Debian base image

Decision: build the app image on a Debian `bookworm-slim` Node 22 image
(`docker/app.Dockerfile`) and run it as a non-root user.

Why: the ONNX runtime used by the default transformers provider needs a glibc
loader, which Alpine does not provide.

### Restore into the backed-up collection

Decision: the restore smoke test restores Qdrant snapshots into the collection
named in the backup manifest (`RESTORE_SMOKE_QDRANT_COLLECTION_NAME`), then
falls back to `QDRANT_COLLECTION_NAME` and finally `memory_chunks_v1`.

Why: operators change `QDRANT_COLLECTION_NAME` during embedding migrations, and
a restore drill must validate the exact collection that was backed up.

### Node 22 minimum

Decision: require Node 22 or later (`engines.node: >=22`) and test Node 22 and
24 in CI. `install.sh` refuses older majors.

Why: Node 20 is end-of-life and no longer receives security releases.

## Security

### Reject secrets at write time

Decision: scan content before it is stored and reject known secret patterns
with `SecretDetectedError` (`src/domain/policies/secret-scrub.ts`).

Why: memory is replayed into future prompts and backups; a stored credential
would spread.

Tradeoff: pattern detection cannot find every possible secret.

### Scan tracked files without printing values

Decision: `tests/scripts/repo-secret-hygiene.test.ts` runs the same scanner over
every tracked text file and reports only the file path and category.

Why: tests, fixtures, docs, and config can contain secret-shaped literals that
block pushes even when fake. Reporting values would leak real ones.

Rules: only the scanner and its own test are excluded. Only exact placeholder
database credentials such as `memory:memory` are allowed. Other tests build fake
tokens from string fragments at runtime.

### Fail-closed dependency audit

Decision: `npm run audit:dependencies` fails on any moderate or higher advisory,
with no audit exceptions or forced peer overrides.

Why: an exception list tends to outlive the advisory it was written for.

## Evaluation

### Measure product value before claiming it

Decision: product claims about retrieval quality and token savings require the
evaluations described in [DESIGN.md](DESIGN.md).

Thresholds:
- Retrieval regression (`tests/eval/retrieval.eval.test.ts`): recall@5 ≥ 0.90,
  MRR@5 ≥ 0.55, user-scope recall@5 = 1.00, zero cross-organization leakage,
  and warmed p50/p95 ≤ 100/250 ms when latency enforcement is enabled.
- Client A/B (`src/application/evaluation/`): nine paired successful on/off runs
  per client and a median input-token reduction of at least 15%, with no loss of
  task success or required decisions.

Tradeoff: the retrieval corpus is small. Passing it is a regression check, not
proof of quality on every workload.
