# Parallax — Verification & Testing

**English** · [한국어](verification.ko.md)

Parallax checks correctness in layers: a typecheck, a docs linter, a fast test suite, a deterministic accuracy bench, and a dogfood test that indexes Parallax's own source. Green unit tests are necessary but not enough for engine changes; the dogfood test and the bench catch failures that the unit suite cannot see.

Run every command from `packages/code` in an Ariadne checkout.

## Scripts at a glance

Every command is an `npm run` script in `package.json`.

| Command | What it does | When to run |
| :--- | :--- | :--- |
| `npm run verify` | Full gate: lint, install smoke, fast tests, dogfood, bench, then the dependency audit | Before a pull request; CI runs it |
| `npm run lint` | `check`, `docs:lint`, `schemas:check`, and `compute:fixtures:check` | Before every commit |
| `npm run check` | `tsc --noEmit` typecheck | After any TypeScript change |
| `npm run docs:lint` | Runs `scripts/docs-lint.js` over tracked and untracked Markdown | After editing a doc |
| `npm run schemas:check` | Fails if `schemas/impact-report.schema.json` is stale; `npm run schemas:build` regenerates it | After changing the report shape |
| `npm test` | Runs `tests/**/*.test.ts` with `tsx --test` | After any change |
| `npm run test:install-smoke` | `npm run build`, then `node dist/src/cli.js --help` | Confirms the built CLI starts; the only build inside `verify` |
| `npm run test:dogfood` | Indexes Parallax's own source and checks the internal graph | After engine changes |
| `npm run bench` | Runs `bench/impact-bench.ts`; exits non-zero on an accuracy regression | After adapter, analyzer, search, ranking, or retrieval changes |
| `npm run bench:report` | Renders the latest bench JSON as Markdown, optionally against a baseline | After `npm run bench` |
| `npm run bench:perf` | Times indexing and analysis on a synthetic repo; not part of `verify` | When working on performance |
| `npm run test:mcp` | Runs `tests/mcp.test.ts` | After MCP changes |
| `npm run test:ui` | Runs `tests/ui.test.ts` | After UI changes |
| `npm run test:security` | Runs `tests/security.test.ts` (path containment, redaction, audit gate) | After store, path, redaction, or audit-gate changes |
| `npm run audit:dependencies` | Fail-closed dependency audit | Part of `verify` |

`test:fixtures` is an alias for `npm test`, and `test:benchmark` is an alias for `npm run bench`.

The dependency audit needs the npm registry. It requires a valid npm audit v2 report with zero high or critical findings and exit code 0. Low and moderate findings pass, and there is no exception allowlist. Inconsistent counts or exit status, malformed JSON, and command or network failures fail the gate. The gate does not print raw npm diagnostics; run `npm audit --audit-level=high --json` to see them.

## The dogfood guard

`tests/dogfood.integration.ts` guards against a failure that unit tests miss: if NodeNext `./x.js` imports stop resolving to their TypeScript sources, every local import collapses to `external_entity`, a heavily imported module reports zero dependents, and the unit suite still passes.

For each run, the guard:

1. Copies Parallax's `src/` into an isolated temp repo and runs `initProject` and `indexProject`, the same path a user takes.
2. Calls `analyzeDiff` for `src/store.ts` and requires at least 5 (`MIN_PROVEN_SRC_DEPENDENTS`) `proven` dependents under `src/`, with a `proven` `src/` file ranked first.
3. Queries the store read-only: `DEPENDS_ON` edges to local `src/` entities that are not `external_entity` must exceed 20 (`MIN_INTERNAL_DEPENDS_ON_ROWS`), and `file:src/store.ts` must keep at least 5 `proven` dependents.

The assertions use floors, not exact counts, so ordinary refactors do not break them. They detect the collapse toward zero.

The file name does not match `*.test.ts`, so `npm test` skips it on purpose; it re-indexes the whole source tree and is slow. `npm run test:dogfood` and `npm run verify` run it by name.

## Incremental indexing

`IndexResult.mode` is `incremental` only when the scanner inputs and the selected Git history match the previous verified run. Changed or unverified inputs, including unsupported bodies and skip samples, report `mode = 'full'` and use full extraction. `fileContentScope` limits reads; it does not decide which emitted rows a changed file owns, so it cannot authorize changed-only extraction.

`tests/incremental-index-oracle.test.ts` is the regression oracle. Among other cases, it edits only `tsconfig.json` path aliases and requires the re-indexed graph to equal a fresh index of the same tree.

```bash
node --import tsx --test tests/incremental-index-oracle.test.ts
```

What the oracle and component tests pin:

- Unchanged runs keep entity and contract versions, adapter diagnostics, and imported SCIP relations; scanner skips are refreshed. Re-importing SCIP replaces the carried relations, and a co-change refresh keeps runtime-promoted confidence.
- A publication failure rolls back all graph writes before the failed run is recorded.
- Before publishing, the index transaction rechecks the planned latest completed run ID and the main branch head. A mismatch fails with `index publication baseline changed; retry indexing`, and the completed ID must be lower than the current run's ID. This stops overlapping or out-of-order runs from replacing the current graph. It is not a filesystem snapshot.
- Clean same-HEAD reuse reads the current bounded scanner inputs and selected Git history and compares their digest with the receipt stored with the last graph. File bodies are always read. Passing `--max-file-bytes` explicitly bypasses reuse.
- A missing, legacy, or mismatched receipt forces a full rebuild. A change to the extractor or adapter version also forces one; reapply SCIP imports and trace ingestion after a full rebuild.

The scanner reads each file through one open descriptor capped at its checked size. A size, modification-time, or EOF change during the read fails the scan. Linux and macOS open files with no-follow and nonblocking flags; this is not an atomic snapshot of the parent directory, and Windows is not verified. `tests/scanner.test.ts` covers these boundaries without a database.

Within one process, repeated `indexProject()` calls may reuse the config/infra adapter's completed computation. The key binds the repo root, the target path, language, and body, and the ordered set of indexed paths. The memo holds at most 256 entries and 1 MiB of key and event payload; separate CLI processes do not share it, and every run still goes through normal publication.

## Focused regression tests

| Test | What it guards |
| :--- | :--- |
| `tests/text-reference-evidence.test.ts` | Evidence line and column mapping with Unicode lowercase expansion, Greek final sigma, CRLF, and UTF-16 columns |
| `tests/index-publication.test.ts` | Repeated relation endpoints do not rewrite entities that are already current |
| `tests/impact-incomplete.test.ts` | The impact gate does not pass when its answer is incomplete, such as when the fan-out limit left out dependents or the index is older than a file that may import the change |
| `tests/typescript-export-cycle.test.ts` | Mixed default/named re-export cycles stop without hiding valid targets |
| `tests/config-infra-adapter.test.ts`, `tests/config-infra-selection.test.ts` | Config/infra references, including Docker `COPY`/`ADD` source operands |
| `tests/synthetic-repo.test.ts` | The synthetic repo generator and the perf table formatter |
| `tests/ui-toolbar-feedback.test.ts` | Export and copy failure messages in the UI |

## The accuracy bench

`bench/impact-bench.ts` builds a fixed multi-language fixture (TypeScript/JavaScript, JVM/Spring Boot, Python, Go, Rust, OpenAPI contracts, and build manifests), indexes it, and scores the graph against pinned expectations:

- **Relation recall and precision**: every expected relation matches, with no unexpected relations.
- **Affected-file recall**: `analyzeDiff` for the changed file surfaces every expected dependent.
- **Evidence**: relations carry evidence and spans and are attributed to the right adapter.
- **Retrieval**: `searchContextForRepo` recall, precision, MRR, and nDCG within a brief context budget.
- **Semantic recall and isolation**: deterministic int8 fixture embeddings return the expected top fact and do not leak decoys across embedding models.

Extra lanes cover cross-repo contract impact (`web:src/client.ts` must stay visible as a consumer), contract-diff cases for OpenAPI, JSON Schema, and Avro (`contractDiffQuality`), git co-change partners (`coChangeQuality`), and runtime trace promotion (`tracePromotionQuality`). These lanes gate `summary.passed` without changing the weighting of `summary.score`.

`tests/impact-bench.test.ts` runs the bench inside `npm test` and checks the report shape and thresholds. `npm run bench` runs it directly and exits non-zero on any regression.

`npm run bench` writes `.parallax/bench/impact-bench-report.json`. `npm run bench:report` turns it into a Markdown summary; `--baseline <json>` adds delta columns against an earlier report, and `--github-step-summary` appends the summary to a GitHub Actions job summary.

## The performance bench

`npm run bench:perf` runs `bench/impact-perf.ts` on a deterministic synthetic repo (`bench/synthetic-repo.ts`): a hub of modules where changing the leaf affects every importer. It measures full index, no-op incremental index, edited-file reindex, their scan phases, analysis with and without persistence, and observed peak RSS. Timing and RSS are not deterministic, so this bench stays out of `npm run verify` and out of `impact-bench-report.json`.

```bash
npm run bench:perf -- --scales 1000,10000        # custom scales
npm run bench:perf -- --max-ms-per-kfile 2000    # fail above a per-1k-file ceiling
npm run bench:perf -- --scales 10000,50000       # large-repo baseline
```

Record the command, commit, Node version, OS, hardware, and the full output table with each baseline. Use `--max-ms-per-kfile` as a ceiling only after you have a baseline for the same machine.

The table also reports `*_scan_body_reads`, `*_scan_body_bytes`, `*_scan_sample_reads`, and `*_scan_sample_bytes` for the full, no-op, and edit runs. They count successful scanner reads and the bytes returned, including files no adapter supports and bounded samples of oversized files. They exclude Git metadata, custom-adapter reads, and OS cache I/O. A cache miss can scan twice, and the counters add up both scans. `IndexOptions.perfObserver` receives the counts after a completed scan.

`bench/config-extraction-profile.ts` profiles config/infra extraction on a small non-Git fixture (baseline, source edit, config edit). Build first, then point it at a built package root:

```bash
npm run build
node dist/bench/config-extraction-profile.js <built-package-root> > config-profile.json
```

## The docs linter

`scripts/docs-lint.js` (`npm run docs:lint`) checks tracked Markdown and untracked Markdown that Git does not ignore:

- **No forbidden content**: local machine paths, restore-point metadata, and secret families such as API keys, service tokens, bearer tokens and JWTs, database URLs with credentials, and private keys. This scan includes fenced code blocks.
- **English and Korean only**: `README`, `CONTRIBUTING`, `SECURITY`, `CHANGELOG`, every doc under `docs/` (except `docs/assets/`), and every file under `skills/` must exist as both `X.md` and `X.ko.md`, both tracked. Any other locale suffix, such as `X.zh.md`, fails.
- **Switcher links**: each of the pair links to the other.
- **Same-language links**: inside `X.ko.md`, a link to another doc must point to its `.ko.md` version when one exists. The switcher is the only exception. Links inside fenced code blocks are ignored.
- **Existing targets**: local `.md` links and local images, including HTML `<img src>`, must resolve to an existing file.
- **Package surface**: `README.md`, `README.ko.md`, and `docs/` may link only to each other, not to files outside that set.

## Continuous integration

Ariadne's root workflow `.github/workflows/verify.yml` runs `npm run setup` and then `npm run verify` on every push to `main` and every pull request. The root lifecycle runs this package's `npm run verify` and sets `ONNXRUNTIME_NODE_INSTALL=skip`, so CI does not download optional ONNX GPU binaries.

Files under `packages/code/.github/` are not active workflows. They stay in the tree because tests read them; `tests/package_metadata.test.ts`, for example, checks `packages/code/.github/workflows/ci.yml`.

## How to add tests

Tests live in `tests/` and follow Arrange-Act-Assert: create an isolated temp repo, call the real entry point (`initProject`, `indexProject`, `analyzeDiff`, `searchContextForRepo`), and assert on the result. Most suites create and remove their own temp directory.

- Unit and integration tests are `tests/*.test.ts` and run under `npm test`.
- Adapter changes also extend the bench fixture in `bench/impact-bench.ts` and follow the evidence and confidence rules in [extending-adapters.md](extending-adapters.md).
- Engine changes (indexer, adapters, analyzer, store, graph, cross-repo) need `npm run test:dogfood` as well. If extraction or ranking changes, rerun `npm run bench` and update pinned expectations only for intended changes.

## See also

- [extending-adapters.md](extending-adapters.md): adapter contract, evidence and confidence rules, adapter tests
- [invariants.md](invariants.md): the evidence-first and deterministic-output rules the bench checks
- [cli-reference.md](cli-reference.md): the CLI surface the tests exercise
- [README.md](README.md): documentation index
