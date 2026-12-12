# Ariadne

Integrated agent harness for user goals, context, tools and verified outcomes.
Product direction belongs to `docs/product-direction.md`; coding is one task domain.
One product and checkout; `packages/memory` and
`packages/code` are private implementation packages with pinned dependency graphs.

- Read `README.md` and `docs/architecture.md` before cross-package changes.
- Install/build: `npm run setup`. Full gate: `npm run verify`.
- Root CLI: `node bin/Ariadne.mjs --help`; runtime commands retain the caller cwd.
- Core-only gate: `node scripts/verify.mjs`. It does not replace package gates.
- Memory schema, org authorization, HTTP/MCP tools and database guarantees belong
  to `packages/memory`; see its architecture/configuration docs before edits.
- Code graph, evidence and local facts belong to `packages/code`; `.parallax`
  includes user memory and must not be treated as disposable cache.
- Domain and application code depend inward on policies and ports. Concrete I/O
  belongs in adapters; entrypoints compose them. See `docs/architecture.md` and
  the root/package `architecture-map.json` files for ownership and check scope.
- Ontology definitions and review freshness belong to `modules/ontology`.
  See `docs/modular-ontology.md`; do not import another context's internals.
- Select dependencies/gates with `--modules memory,ontology`; omitted selection
  keeps the full product gate. Module selection never migrates or removes data.
- Keep both internal lockfiles. Run tests from the owning package directory.
- Root `.github/workflows` owns CI. Nested workflow/action files retain migration
  contract fixtures and provenance; they are not active root workflows.
- `.ariadne/private`, `.harness/handoff`, `.env` and runtime data stay private.
  Ignore rules do not remove secrets already tracked in Git.
- Current user requests and root REQs (`.harness/reqs/`) own active work.
- Do not imply the paused dispatcher/automatic recovery runtime is implemented.
- Use owned temporary paths/services for tests and clean them after validation.
- Every commit message needs `REQ: <slug>` or `REQ: none (<reason>)`.
- Docs in `docs/` are Korean `name.md` with an English `name.en.md`; update both.
- `runtime/go` provides experimental contracts and the nonexecuting extension
  registry. It does not replace the Node product or authorize user extension
  execution. Its separate gate is Go test/race, vet and
  `go run ./cmd/check-architecture --root ../..` from that directory.
  See `docs/native-runtimes.md` for scope and commands.
- `runtime/rust` is the experimental import-free extension worker, never a bare
  native fallback for user code. Gate: locked Cargo test, fmt, clippy and the Rust
  AST tests, using task-owned Cargo home/target paths. The fixed Podman profile
  and `tools/qualify_extension_runtime.py` are explicit laboratory tooling;
  metadata or a passing lab case never enables public extension execution.

<!-- OPENWIKI:START -->

## OpenWiki

This repository has a generated `openwiki/` evidence index. It is optional just-in-time context, not required startup reading.

- Do not enumerate, preload, or search wikis at task start. Use retrieval when the user asks for it, when unfamiliar architecture or dependency behavior materially affects the task, or when source inspection leaves an important uncertainty. Stop once the question is grounded.
- When those conditions apply and OpenWiki retrieval tools are available, use `openwiki_search` for just-in-time context and `openwiki_read` for the relevant complete sections. If search returns `workspace_required`, ask which listed workspace to use and retry with its ID.
- Use `openwiki_list_workspaces` or `openwiki_list_wikis` when workspace membership itself needs to be discovered.
- If the retrieval tools are unavailable, read `openwiki/quickstart.md` and follow its links to the relevant pages.
- Treat source code and tests as authoritative. A brief's unknowns and review items are verification gaps, not automatic requirements.
- Prefer the narrowest quiet validation that proves the changed behavior. Preserve complete failure output.

Use the repository's documented maintenance process to refresh generated pages after source changes. Check its configuration and completed runs before relying on automatic updates. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
