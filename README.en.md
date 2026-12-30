<div align="center">

<img src="docs/assets/ariadne-mark.svg" width="96" height="96" alt="Ariadne's thread" />

# Ariadne

**Keep the thread of your work until the job is done.**

An integrated agent harness for goals, context, tools, and verified outcomes.

[![Verify](https://github.com/YouSangSon/Ariadne/actions/workflows/verify.yml/badge.svg)](https://github.com/YouSangSon/Ariadne/actions/workflows/verify.yml)
![Node.js 24.22+](https://img.shields.io/badge/Node.js-24.22%2B-43853d?logo=nodedotjs&logoColor=white)

[한국어](README.md) · [English](README.en.md)

[Features](#features) · [Getting started](#getting-started) · [Documentation](#docs) · [Product direction](docs/product-direction.en.md)

</div>

---

Ariadne is **an integrated agent harness that connects user goals to execution and verification**. It aims to keep the goal and completion criteria of a task, connect the context, tools and executors it needs, and check the result. The intent is to handle coding as well as research, writing, analysis and recurring work in the same workflow.

It focuses on cutting waste: explaining the same goal again, searching for the same material again, or repeating calls without knowing why the last attempt failed. The measure is the **total model usage needed to reach the desired result**, while keeping the necessary information and verification.

Today Ariadne provides the foundations: requirements, context, memory, code analysis and tool connections. Two kinds of task (`task`) call a model: writing a report from source files, and fixing code in a copy of a repository. An executor that completes general tasks end to end does not exist yet. The direction ahead is in [product direction](docs/product-direction.en.md).

<a id="features"></a>

## Features

| Feature | What it does |
| --- | --- |
| **REQ-based work** | Keeps goals, acceptance criteria, constraints and verification commands in one requirements document (`.harness/reqs/<slug>.yaml`) |
| **Mandatory context first** | Preserves confirmed facts and verification conditions first, and fails without output when mandatory information exceeds the budget |
| **Model tasks (`task`)** | Writes a report with numbered evidence from source files, or fixes code in a copy of a repository and hands over only a patch that passed your check. Progress is recorded in a local SQLite file, so `task resume` continues a stopped task |
| **Selectable skills** | Selects skills as `name@sha256`, adds only those bodies to the context and rejects changed content |
| **Durable memory** | PostgreSQL as the source of truth, Qdrant or pgvector retrieval, per-organization authorization, HTTP and MCP tools |
| **Code impact analysis** | Computes change impact, verification targets and evidence from a local SQLite graph, with MCP and a web UI |
| **Ontology** | Reads user-authored terms, relations and source files for bounded lexical search and review-state checks |
| **Wiki promotion** | Promotes work records into Obsidian vault pages and builds a link relationship index |
| **Shared rules and mirrors** | Generates rule and skill mirrors for Codex and Claude Code from one source and checks that they match |
| **Recorded-run evaluation** | Pairs recorded runs under matching conditions and compares results, failures and retry costs |
| **Execution foundations** | Contract hashes, source fingerprints, guarded file tools, a Chat Completions-compatible transport and manual handoff packets |

> **Not implemented:** a shared database that manages many tasks, a dispatcher, automatic resume (a person runs `task resume`), an execution pool, completion sealing and user-extension execution. The API transport module does not mean general tasks complete automatically or that native CLIs run unattended.

## Tech stack and structure

| Area | Technology |
| --- | --- |
| Core, ontology, wiki, evaluation | Node.js 24 ES modules, no npm dependencies |
| Durable memory (`packages/memory`) | TypeScript, PostgreSQL (`pg`), Qdrant or pgvector, local embeddings with `@huggingface/transformers`, MCP SDK, `jose` |
| Code impact analysis (`packages/code`) | TypeScript, `node:sqlite` with `sqlite-vec`, the TypeScript compiler API, MCP SDK |
| Experimental runtimes | Go (`runtime/go`), Rust with Wasmtime (`runtime/rust`) |
| Qualification tooling | Python (`tools/`) |

Each business area (requirements, context, rule installation, wiki, execution foundations, ontology, memory and code) owns its rules and data. Domain and application code depend only on ports; filesystem, database, HTTP and process adapters connect from outside. `architecture-map.json` and the boundary checks enforce that direction. See the [architecture](docs/architecture.en.md) for details.

<a id="repository-guide"></a>

## Directory structure

```text
bin/Ariadne.mjs        Single install and run entrypoint
core/                  Shared rule source (AGENTS.core.md) and product coordination domain
lib/                   Shared pure modules and the context and skill CLIs
modules/               requirements, context, integration, llm-wiki, loop, ontology
packages/memory/       Durable memory service (internal package)
packages/code/         Code impact analysis (internal package)
skills/                Sources of the adapt, req-capture, route, context and handoff skills
.agents/, .claude/     Generated per-tool skill mirrors
hooks/, samples/       Optional agent hooks and registration samples
templates/             REQ template
evaluation/            Evaluation controls and recorded-run comparison, no model calls
runtime/               Experimental Go and Rust runtimes and the laboratory image
contracts/             Golden contract fixtures generated from the Node implementation
scripts/, tests/       Install and verification scripts and regression tests
tools/                 Python qualification tooling
docs/                  Reference documentation
```

<a id="getting-started"></a>

## Getting started

### Prerequisites

`.tool-versions` pins the development and verification tool versions.

| Tool | Version | Needed when |
| --- | --- | --- |
| Node.js | 24.22.2 or later | Always |
| Go | 1.27.4 (with CGO and a C compiler) | Building or checking the experimental Go runtime |
| Rust | 1.93.0 | Checking the experimental Rust worker and compute executable |
| Python | 3.14.5 | Running the native qualification tooling |

With asdf, `asdf install` prepares all of them. The file-based core and ontology need no external database. Durable memory needs PostgreSQL and a vector store (Qdrant or pgvector).

### Install and run

```sh
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne
npm run setup
npm run verify
node bin/Ariadne.mjs --help
```

The main subcommands:

| Command | What it does |
| --- | --- |
| `setup [--modules list]` / `verify [--modules list]` | Installs and builds, or verifies, the selected modules (default: all) |
| `context [--root path] [--req slug] [--budget brief\|standard\|deep] [--skill slug@sha256 ...]` | Builds a budgeted task context |
| `skills [--root path]` | Lists local skill metadata and selection values |
| `task run\|status\|stop\|resume --workspace dir` | Writes a cited report from source files, or fixes code in a copy of a repository and hands over a patch that passed your check, using paid model calls |
| `eval compare --file path` / `eval memory-ablation --file path` | Compares recorded runs offline |
| `code <command>` | Code impact, local facts, MCP and UI (`code --help`) |
| `ontology inspect\|search` | Ontology review-state check and lexical search |
| `memory init\|pack\|remember\|reindex`, `memory serve\|worker\|mcp\|migrate`, `memory backup-create\|backup-verify\|restore-smoke` | Durable memory integration, servers and backups |
| `knowledge promote\|index --vault path --project name` | Wiki promotion and relationship index |
| `install-rules [--prefix path] [--global-pointer]` | Copies shared rules and skills to the install prefix (default `~/.harness`) |

<a id="module-selection"></a>

### Module selection

The source repository always contains every module. Pass comma-separated names below to `--modules` on `setup` and `verify`. `core` is always included; omit the option to install and verify everything.

| Module | Role and requirements |
| --- | --- |
| `core` | Shared harness. No external database or npm dependencies |
| `ontology` | Search and review of JSON terms, relations and sources. No external database or npm dependencies |
| `memory` | Durable memory. Needs PostgreSQL and a vector store |
| `code` | Code impact analysis. Uses local SQLite in the target repository |

```sh
npm run setup -- --modules core
npm run setup -- --modules memory,ontology
npm run verify -- --modules memory,ontology
```

Only the selected packages' dependencies are installed. The selection is not saved, so pass the same option on later runs. Installed dependencies and stored data are never removed.

### Examples

The ontology example:

```sh
node bin/Ariadne.mjs ontology inspect --file modules/ontology/example.json
node bin/Ariadne.mjs ontology search --file modules/ontology/example.json --query memory --limit 5
```

Run code analysis and context commands from the repository you work on:

```sh
cd /path/to/project
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
node /path/to/Ariadne/bin/Ariadne.mjs code analyze --changed src/example.ts --fail-on none
node /path/to/Ariadne/bin/Ariadne.mjs context --root . --req my-task
```

For durable memory, copy `packages/memory/.env.example` to `.env` at the Ariadne root, fill in the values, then run:

```sh
node --env-file=.env bin/Ariadne.mjs memory migrate
node --env-file=.env bin/Ariadne.mjs memory serve
node --env-file=.env bin/Ariadne.mjs memory mcp
```

Installing the shared rules and skills, applying them to a project, connecting MCP clients, hooks, updates and removal are covered in the [operations guide](docs/operations.en.md).

<a id="environment"></a>

## Environment variables

The memory service reads its settings from the root `.env`. The values below are placeholders; never commit real values. The full list and defaults are in `packages/memory/.env.example` and the [memory configuration](packages/memory/docs/configuration.md).

```sh
# HTTP API bearer tokens. Comma-separated; bind a token to an organization with "token:org"
MEMORY_API_TOKENS=<api-token>

# PostgreSQL. DATABASE_URL takes precedence over the POSTGRES_* values
POSTGRES_USER=<db-user>
POSTGRES_PASSWORD=<db-password>
POSTGRES_DB=<db-name>
POSTGRES_PORT=5432
# DATABASE_URL=postgres://<user>:<password>@<host>:5432/<db>

# Vector store: qdrant (default) or pgvector
VECTOR_BACKEND=qdrant
QDRANT_URL=http://localhost:6333
QDRANT_API_KEY=<qdrant-api-key>
QDRANT_COLLECTION_NAME=<collection-name>

# Server bind
HOST=127.0.0.1
PORT=8787

# Embeddings: transformers (default, local) | local (tests) | openai (paid)
EMBEDDING_PROVIDER=transformers
# OPENAI_API_KEY=<openai-api-key>   # only when EMBEDDING_PROVIDER=openai

# OAuth/OIDC JWT validation (optional)
# MCP_OAUTH_AUTHORIZATION_SERVERS=https://<auth-server>
# MCP_OAUTH_RESOURCE_URL=https://<memory-host>/mcp

# Backups
BACKUP_DIR=<backup-directory>
```

The code analysis package reads these optional variables:

| Variable | Meaning |
| --- | --- |
| `PARALLAX_EMBEDDING_MODEL` | Embedding model for semantic code search, for example `stub-sha256` (deterministic, for tests) |
| `PARALLAX_REFLECTION_MODEL` | Summary model for `reflect`: `stub`, `ollama:<model>`, `anthropic:<model>` or `openai:<model>` |

Ariadne never configures paid providers or API keys automatically. The default transformer model runs locally and downloads its weights on first use.

## Verification

```sh
npm run verify                          # full product
npm run verify -- --modules core        # module selection
node scripts/verify.mjs                 # core sources only, no package dependencies
```

`node scripts/verify.mjs` runs the core and ontology source tests, checks that skill mirrors match, and checks the `REQ:` line in the latest 20 commits. The full `npm run verify` adds memory typecheck, tests and dependency audit, plus the code package gate. The checks use real files, temporary projects and HTTP servers started by the tests, and never call a model. PostgreSQL, pgvector and transformer retrieval checks and the Go and Rust native gates run as separate CI jobs ([experimental Go and Rust runtimes](docs/native-runtimes.en.md)).

Local checks, remote CI and production operation are separate evidence. API protocol checks are not evidence of model quality or cost savings.

<a id="docs"></a>

## Documentation

| Document | Contents |
| --- | --- |
| [Architecture](docs/architecture.en.md) | Context ownership, dependency direction, internal packages and data directories, boundary checks |
| [Operations guide](docs/operations.en.md) | Install, target repositories, memory service, MCP clients, rule distribution, hooks, update and removal |
| [Modules and ontology](docs/modular-ontology.en.md) | Module selection and the ontology format, review workflow and search rules |
| [Memory revalidation and correction impact](docs/memory-reuse.en.md) | Revalidation metadata, correction impact queries, utility of a single memory |
| [Skill selection and run comparison](docs/harness-engineering-adoption.en.md) | Selective skill loading, recorded-run comparison, external repositories referenced |
| [Experimental Go and Rust runtimes](docs/native-runtimes.en.md) | Native gate commands, the experimental Go CLI, the checkout Go launcher |
| [Enterprise readiness](docs/enterprise-readiness.en.md) | What to check before adoption, public sources, where Ariadne stands and what is left |
| [Product direction](docs/product-direction.en.md) | Goals, responsibilities and next implementation steps |
| [Evaluation tools](evaluation/README.md) | Control checks and the recorded-run input format (Korean) |

<a id="license"></a>

## License

Copyright 2026 YouSangSon. Licensed under the Apache License 2.0: you may use, change and redistribute the software under the terms in [LICENSE](LICENSE). Third-party material keeps its own license.

## OpenWiki

`openwiki/` holds a repository wiki grounded in the code and tests. Start at [openwiki/quickstart.md](openwiki/quickstart.md).

The wiki is not updated automatically. There is no CI workflow, Git hook or scheduler for it; refresh it yourself after code changes. Install the CLI once:

```bash
npm install -g openwiki
```

**Update with a coding agent (recommended)**: install the OpenWiki integration for Claude Code or Codex, then ask from the repository with the sentence below. The agent's own model does the work, so no separate API key is needed.

```bash
openwiki integrations install claude
```

```text
Update this repository's OpenWiki for changes since its last successful run.
```

**Update with the CLI**: the first run asks for a model provider and API key. Provider API charges apply.

```bash
OPENWIKI_TELEMETRY_DISABLED=1 openwiki --update
```

After an update, review the changes under `openwiki/` and in the OpenWiki block of `AGENTS.md`, then commit them.

- When nothing changed since the last run, the update finishes without calling a model.
- `openwiki --init` rebuilds the wiki from scratch and creates `.github/workflows/openwiki-update.yml`, a daily scheduled update workflow. Delete that file after a re-init; while it exists, the architecture check in `npm run verify` fails.
- List paths the wiki must not read in `.openwikiignore`.
- Commit the Markdown under `openwiki/`, `openwiki/.claims/`, `openwiki/.page-manifest.json` and `openwiki/.last-update.json`. The in-progress state `openwiki/.run.json` and local settings are ignored by `.gitignore`.
