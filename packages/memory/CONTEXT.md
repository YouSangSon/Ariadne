# CONTEXT

This glossary defines the terms used across the memory package documentation.
Implementation detail belongs in [docs/architecture.md](docs/architecture.md);
design rationale belongs in [DECISIONS.md](DECISIONS.md).

- **Organization** — the tenant boundary. Every memory operation, including
  reads, is bound to one `organizationId`; records from another organization
  must never influence results.
- **Project memory** — durable knowledge attached to a project key, such as a
  decision, constraint, fact, or summary.
- **User memory** — durable user-level knowledge that can apply across projects
  inside the same organization.
- **Canonical memory** — the authoritative Postgres record. Vector entries are
  rebuildable projections, not the source of truth.
- **Chunk** — a bounded portion of canonical memory that is embedded and indexed
  for retrieval.
- **Vector point** — one chunk's representation in the vector index, identified
  by the same chunk-derived ID in Qdrant and pgvector.
- **Context pack** — a bounded, cited selection of retrieved memories prepared
  for an agent prompt. A smaller pack is not proof of token savings by itself.
- **Goal run** — the persisted attempts and outcomes for one objective, exposed
  through the goal-run tools (JSON HTTP routes under `/v1/goal-run/*`).
- **Durable memory** — information explicitly stored to survive agent sessions
  and clients.
- **Code intelligence** — repository symbols, references, routes, and call
  graphs. It complements this package but is not its responsibility.
- **Local verification** — evidence produced in a local checkout with owned
  processes and fixtures.
- **Client verification** — evidence from an actual Codex or Claude invocation
  that uses the memory server through MCP.
- **Production verification** — evidence from a deployed environment. Local or
  client verification does not imply it.
