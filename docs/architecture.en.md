# Ariadne architecture

[한국어](architecture.md)

Ariadne divides one checkout into bounded contexts that each own their data. Domain rules and application use cases depend only on models, policies and ports. Filesystem, database, model, process and network adapters implement those ports. Composition connects the adapters to CLI, HTTP, MCP and hook entrypoints.

## One product, two internal packages

Install with `npm run setup`, verify with `npm run verify` and run everything through `node bin/Ariadne.mjs`. No sibling checkout or global package installation is needed. The local harness and the code graph need no model subscription.

| Area | Location | Entrypoint | Data |
| --- | --- | --- | --- |
| Durable memory | `packages/memory` | `Ariadne memory …` | PostgreSQL as the source of truth, Qdrant or pgvector for retrieval. `memory init` writes `.akasha/` wrappers into the target repository |
| Code impact analysis | `packages/code` | `Ariadne code …` | `.parallax/` in the target repository (SQLite `impact.db` and configuration) |
| Ontology | `modules/ontology` | `Ariadne ontology …` | User-authored JSON and its source files |
| Wiki promotion and relationship index | `modules/llm-wiki` | `Ariadne knowledge …` | The Obsidian vault you name |
| Requirements, context and rule installation | `core`, `lib`, `modules/*` | `Ariadne context`, `Ariadne skills`, `Ariadne install-rules` | `.harness/` in the target repository, install prefix `~/.harness` |

`packages/memory` and `packages/code` are internal packages with no independent release (`private: true`). Each keeps its own lockfile, which pins tested dependency versions and isolates the two TypeScript and test toolchains. Merging them into one workspace would change dependency resolution and packaging guarantees, so both lockfiles stay.

### Preserved data names

The two packages started as the standalone projects Akasha (memory) and Parallax (code analysis). These names stay unchanged so existing data remains connected:

- the memory integration wrapper directory `.akasha/` and the OAuth scopes `akasha:*`
- the code data directory `.parallax/` and the environment variable prefix `PARALLAX_*`
- the rule installation format `.harness/`, `~/.harness` and `harness-*` identifiers
- existing protocol names, schemas and MCP tool names

`.parallax/impact.db` holds facts, transactions and branches as well as indexes. Do not treat it as a disposable cache. `repos.root` stores absolute paths, so copying the database to another path does not move the repository identity. PostgreSQL, Qdrant and backup volumes live outside the source folder; moving or re-cloning the source leaves them in place.

## Context owners

| Context | Domain and application | Adapters and composition |
| --- | --- | --- |
| Requirements | `modules/requirements/domain.mjs` parses strict execution contracts and selects source inputs. `application.mjs` hashes contract payloads and inspects sources through ports. | `files.mjs` bounds local reads and inspects Git. `modules/loop/contract.mjs` keeps the public exports. |
| Context packs | `modules/context/domain.mjs` renders mandatory fields and fits optional notes into a budget. `application.mjs` selects active REQs through record-read ports. | `files.mjs` supplies scrubbed harness records. `lib/context-pack.mjs` keeps the builder and CLI contracts. |
| Rules integration | `modules/integration/domain.mjs` owns markers, mirror content, file caps and install or adaptation plans. `application.mjs` applies those plans through file capabilities. | `files.mjs` reads, writes, backs up and restores owned files. The existing scripts are the command entrypoints. |
| Wiki | `modules/llm-wiki/domain.mjs` renders snapshots and resolves links. `application.mjs` coordinates idempotent promotion and full graph replacement. | `files.mjs` reads the vault and writes derived pages. `promote.mjs` and `graph-index.mjs` are the entrypoints. |
| Execution foundations | `modules/loop/domain.mjs` owns `AdapterError`; `native.mjs` produces manual handoff packets. `report.mjs` owns the evidence, reuse and cost rules of the report task; `report-task.mjs` owns the order of its steps. `change.mjs` decides the next step of a code change and the paths a patch must not hold; `change-task.mjs` runs those steps. | `adapters/api-wire.mjs` validates completion wire data; `adapters/api.mjs` sends bounded HTTP requests. `task-journal.mjs` keeps the task record and lock; `adapters/claude-text.mjs` calls the model without tools. `adapters/change-folders.mjs` owns the repository copies and patches, `adapters/change-sandbox.mjs` the confined model call and check, and `adapters/process.mjs` starting and ending processes. |
| Ontology | `modules/ontology/domain.mjs` validates vocabulary and review state. `application.mjs` coordinates document, source and hash ports. | `files.mjs` implements bounded local reads. `cli.mjs` composes the read-only commands. |
| Product core | `core/domain/product.mjs` selects command targets, lifecycle steps and verification environment rules. `core/application/` runs lifecycle and source verification through process and reporting ports. | `bin/`, `scripts/product.mjs` and `scripts/verify.mjs` handle arguments, exit codes, signals and working directories. `lib/command.mjs` owns child-process lifecycle. |
| Evaluation controls | `evaluation/domain.mjs` validates the control suite. `application.mjs` separates expected baseline failures from passing reference results. | `evaluation/files.mjs` materializes isolated fixtures, runs them in child processes and cleans them up. `scripts/verify-evaluation.mjs` is the entrypoint. |
| Memory | `packages/memory/src/domain/` owns memory, compaction, vector and evaluation policies; `src/application/` owns use cases and repository capabilities. | `src/infrastructure/` owns PostgreSQL, vector backends, files, embeddings and operator processes. `src/interfaces/` and `src/composition/runtime/` assemble commands and services. |
| Code | `packages/code/src/domain/` owns code, impact, contract, graph and local-fact policies; `src/application/` coordinates storage, graph, workspace and model capabilities. | `src/infrastructure/` owns SQLite, repository files, Git, models and language adapters. `src/interfaces/` and `src/composition/` assemble commands and services. |

A context never imports another context's internals or writes to its storage. The root launcher connects only their public commands. Package details live in the [memory architecture](../packages/memory/docs/architecture.md) and the [code architecture](../packages/code/docs/architecture.md); the ontology format lives in [modules and ontology](modular-ontology.en.md).

## Shared code and compatibility paths

The shared pure modules are `lib/scrub.mjs`, `lib/budget.mjs`, `lib/caps.mjs`, `lib/module-selection.mjs` and `core/domain/requirement-fields.mjs`. The last one is a limited parser for two-space-indented REQ fields. Context packs accept partial REQs. The strict execution parser separately requires canonical, nonempty acceptance criteria (AC).

Contract hashes combine canonical AC with the raw selected scope blocks. Source hashes cover path, kind, mode and file content, and exclude the selected REQ and handoff records. Git HEAD is provenance only, not a hash input.

`core/domain/project-files.mjs` owns protected-path and content rules. `core/infrastructure/project-files.mjs` owns filesystem checks, bounded reads, hashes and guarded writes. `lib/project-files.mjs` remains the outward entrypoint. An external writer can still race the check before rename, so the workspace must be exclusive.

The shared file adapter, hook I/O and the mirror-library entrypoint are explicit cross-context exceptions. No other context may import another's internals. Domain and application code never import compatibility façades. Historical package module paths, SQL assets and migration paths stay where they are.

## Storage transaction boundaries

Memory writes reserve one PostgreSQL session across locks, repository operations and pgvector writes. Application code receives an indivisible write scope instead of a SQL client. Code analysis wraps related graph, fact, head and vector writes in synchronous SQLite transactions and savepoints. In both cases external model calls stay outside the transaction. Memory revalidation data lives in an optional JSONB field added by migration `016_memory_revalidation.sql`; it is not a second source of truth ([memory revalidation and correction impact](memory-reuse.en.md)).

## Installed rule content

`scripts/install.mjs` (`Ariadne install-rules`) copies `core`, `skills` and `templates` plus the files the context command needs at runtime (from `lib`, `modules/context`, `core/domain` and `core/infrastructure`) into the install prefix. The default prefix is `~/.harness`; change it with `--prefix`. `manifest.json` records every installed file, so `scripts/uninstall.mjs` removes only those files and leaves the rest. Only `--global-pointer` adds marker blocks to global instruction files. See the [operations guide](operations.en.md) for the procedure.

## Ownership and boundary checks

[`architecture-map.json`](../architecture-map.json) classifies root runtime, tooling and validation sources. The [memory map](../packages/memory/architecture-map.json) and the [code map](../packages/code/architecture-map.json) classify package production sources. Each record names a context and a layer. A compatibility record also names its canonical target when there is exactly one.

The root check discovers JavaScript, TypeScript, shell and SQL sources across the checkout: `bin`, `core`, `evaluation`, `hooks`, `lib`, `modules`, `scripts`, `tests` and any new top-level tooling directory. The root package manifest, CI workflows, sample hook settings, security configuration, the REQ template, JSON fixtures, Go, Rust and WIT sources and contract JSON also need ownership records. Private `.harness` records, `.ariadne` preservation data and Cargo `target` output are excluded. Package coverage scans production sources in `src`, `scripts` and `bench` and excludes tests, dependency trees and build output.

The dependency-free root scanner reads literal JavaScript and TypeScript imports, re-exports, dynamic imports and CommonJS loads. It skips comments and string examples, rejects unreviewed computed loads and unsupported aliases, and allows only declared external packages. It is not an AST parser or a runtime sandbox. Each package runs its own AST rules in its package gate.

A separate Go AST check uses the same map to verify import direction, public application packages, package cycles and business-context cycles. Rust AST tests built on `syn` reject OS I/O in the domain, reverse layer imports and forbidden APIs. Both are import and ownership checks, not runtime sandboxes. See the [experimental Go and Rust runtimes](native-runtimes.en.md) for the commands.

```sh
node --test tests/module-boundaries.test.mjs   # root boundary controls
node scripts/verify.mjs                        # core source gate (no package dependencies)
npm run verify -- --modules memory,code,ontology
npm run verify                                 # full product
```

Local source tests, database integration tests, CI, deployment and real model quality are separate evidence. Passing one does not establish another.

## Selected context and recorded evaluation

The context area owns a subset of local skill metadata and explicit `name@sha256` selection. A selected skill body enters the existing mandatory context budget. Skill catalogs and bodies are untrusted references and grant no permission. The evaluation area owns `comparison.mjs` and the read-only `compare-cli.mjs`. `live.mjs` owns the grading rules for runs with and without the harness; `scripts/eval-live.mjs`, which calls the model, does so only with `--paid`. `comparison.mjs` pairs recorded runs by case and variant, includes retry spend and leaves unmeasured usage as `null`. See [load only the skills you need and compare recorded runs](harness-engineering-adoption.en.md) for usage.

## Not implemented

A shared database that manages many tasks, a dispatcher, automatic resume, an execution pool, completion sealing and user-extension execution are not implemented. `task` keeps one SQLite record per task folder and continues only when a person runs `resume`. The experimental Go and Rust code does not replace the Node product. Do not cite this architecture as evidence that those features exist.
