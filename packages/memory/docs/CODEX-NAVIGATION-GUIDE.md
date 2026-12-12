> **English** | [한국어](CODEX-NAVIGATION-GUIDE.ko.md)

# Codex Navigation Guide

Use this guide to find the smallest owner for a change while preserving the
public contract. It supplements `AGENTS.md`; it does not replace the product and
architecture docs.

## Read order

1. `AGENTS.md` for package conventions.
2. `CONTEXT.md`, `DECISIONS.md`, and `DESIGN.md` for terms, design decisions,
   and the evaluation design.
3. `CONTRACTS.md` for frozen public surfaces.
4. `README.md`, `CONTRIBUTING.md`, `docs/architecture.md`, and
   `docs/configuration.md` for runtime and contributor rules.
5. The focused source owner and its nearest tests.

## Ownership map

| Surface | Primary owner |
| --- | --- |
| MCP server, tool descriptors, prompts, resources | `src/interfaces/mcp/` |
| MCP Streamable HTTP and JSON HTTP transports | `src/interfaces/http/` |
| Service commands and results | `src/application/contracts/tools.ts` |
| Tool behavior and the shared registry | `src/application/tools/` |
| Canonical indexing and vector point IDs | `src/application/indexing/` |
| Postgres repositories and migrations runner | `src/infrastructure/postgres/` |
| Qdrant and pgvector adapters | `src/infrastructure/vector/` |
| Embedding providers | `src/infrastructure/embedding/` |
| Hybrid retrieval and ranking | `src/application/usecases/retrieve-memory.ts`, `src/domain/policies/rank-results.ts` |
| Context-pack selection and budget | `src/domain/policies/build-context-pack.ts`, `src/application/tools/context-pack-result.ts` |
| Compaction, archive, and retry workflows | `src/application/usecases/`, `src/interfaces/worker/` |
| Goal runs | `src/application/tools/goal-run-handlers.ts`, `src/infrastructure/postgres/goal-run-repository.ts` |
| Provider selection and wiring | `src/composition/runtime/` |
| Schema history | `src/db/migrations/001_initial.sql` through `016_*` |

Paths such as `src/mcp/`, `src/app/`, and `src/store/` are re-export facades
kept for compatibility. Edit the layered owner they point to. Follow callers
before moving an owner: the tool descriptors in
`src/interfaces/mcp/tool-schemas.ts`, the service types in
`src/application/contracts/tools.ts`, and the runtime handler must stay aligned.

## Fast navigation

```bash
rg -n "tool_name|route_path|field_name" src tests docs
rg -n "function_name|TypeName" src tests
rg --files src tests docs | sort
git status --short --branch
git diff -- path/to/owner path/to/test
```

Prefer the nearest existing helper and test. Do not add an abstraction until a
real second caller requires it.

## Public contract change packet

Before changing a tool, route, envelope, auth rule, CLI flag, or migration,
review together:

- `CONTRACTS.md` and `docs/api-reference.md`
- `src/interfaces/mcp/tool-schemas.ts`, `src/application/contracts/tools.ts`,
  and the owning handler
- MCP, JSON HTTP, and SDK-facing tests for that surface
- English/Korean documentation pairs and `docs/README*.md`
- compatibility, migration, rollback, and organization-isolation impact

If compatibility cannot be preserved, stop and design a versioned adapter or
migration before editing the public surface.

## Verification scale

| Change | Minimum check |
| --- | --- |
| Documentation only | `npx vitest run tests/scripts/public-docs-drift.test.ts` and `git diff --check` |
| One private owner | nearest focused test, typecheck, diff check |
| Shared schema/handler/vector/store | focused contract and integration tests, typecheck, build |
| Before review | full `npm test`, typecheck, build, audit, diff review |

Integration skips are not passes. Record the exact backend, versions, executed
and skipped counts, and whether evidence is local, client, or production.

## Worktree and data safety

- Inspect branch, HEAD, dirty paths, and linked worktrees before editing.
- Preserve unrelated tracked and untracked files; stage only the files you own.
- Never rewrite or delete migrations `001-016`. New schema work gets the next
  migration number after a data and rollback review.
- Use explicit `organizationId` values in every memory test and operation.
- Clean only the processes, containers, volumes, and fixtures the current task
  created. Do not push, deploy, publish, spend money, or change credentials
  without explicit authorization.
