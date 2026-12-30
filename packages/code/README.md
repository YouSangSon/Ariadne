# Parallax

**English** · [한국어](README.ko.md)

Parallax is the code-impact module of [Ariadne](https://github.com/YouSangSon/Ariadne). It indexes a repository into a local SQLite graph and shows, with evidence, which code, tests, docs, and contracts a change can affect. Coding agents read the same graph through an MCP server; people use the CLI and a local UI.

This package is private (`"private": true` in `package.json`) and ships only inside the Ariadne repository. The command is named `parallax`, and it keeps its data in `<repo>/.parallax/`. That directory holds agent memory as well as the index, so treat it as user data, not as a disposable cache.

The installation and usage instructions below apply when you have the required permission. See [License](#license).

## Install

| Item | Requirement |
| :--- | :--- |
| Node.js | `>=24.0.0` for this package; the Ariadne root requires `>=24.22.2`. Parallax uses the built-in `node:sqlite`, which may print an experimental warning. |
| Target repository | Local read/write access. Parallax creates `.parallax/` and a SQLite database inside it. |
| Network | Not needed for indexing and analysis. Optional embedding-model downloads and configured LLM providers use the network only when you call them. |

Install the `code` module from an Ariadne checkout:

```bash
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne
npm run setup -- --modules code
```

Run commands from the repository you want to analyze. The Ariadne launcher forwards `code <command>` to the Parallax CLI:

```bash
cd /path/to/target-repo
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
```

To call `parallax` directly, link the package once:

```bash
cd /path/to/Ariadne/packages/code
npm link
```

The rest of this page uses the `parallax` form.

## Analyze a change

```bash
parallax init
parallax index
parallax analyze --changed src/auth/session.ts --depth 2
parallax analyze --base main --head HEAD
```

`analyze` saves a Markdown report under `.parallax/reports/` and prints a summary. With `--json` it prints the full report to stdout and saves nothing; the output follows the [report JSON Schema](docs/report-schema.md).

`analyze` exits with code `1` when it finds affected files, so CI and agent hooks can treat impact as a signal. `--fail-on proven|inferred|heuristic` fails only when an affected file reaches that confidence, and `--fail-on none` never fails.

On a clean Git checkout, `parallax index` reuses the previous graph when the scanned inputs and the selected Git history are unchanged. It still reads every file body. Files larger than 1 MB are skipped and reported as coverage warnings; `--max-file-bytes <n>` changes the limit and always runs a full index.

Open a saved report in the local UI:

```bash
parallax ui
parallax ui --report <report-id> --port 3717
```

The UI has no login. It listens on `127.0.0.1` only, but every user of the same computer can read the index and reports while it runs. Do not start it on a shared machine.

The UI keeps the selected impact path, filter, and policy preset in the URL. Its toolbar exports the workbench as JSON, an affected-path CSV, or a PNG/SVG impact map.

[Getting started](docs/getting-started.md) walks through the same steps and continues to MCP and CI.

## Guardrails in CI and Git hooks

### GitHub Action

`packages/code/action.yml` is a composite action. It runs `parallax init`, `parallax index`, and `parallax pr triage`, writes a SARIF file, and appends the triage summary to the job summary. Uploading the SARIF file stays in your workflow, so `security-events: write` remains explicit.

```yaml
permissions:
  contents: read
  security-events: write
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  # Install the parallax CLI here (see the note below).
  - uses: YouSangSon/Ariadne/packages/code@<ref>
    with:
      base: ${{ github.event.pull_request.base.sha }}
      head: ${{ github.event.pull_request.head.sha }}
      sarif-output: parallax.sarif
      sarif-category: parallax-pr
      fail-on: none
  - uses: github/codeql-action/upload-sarif@v4
    with:
      sarif_file: parallax.sarif
      category: parallax-pr
```

Replace `<ref>` with an Ariadne tag or commit SHA. The action runs the `parallax` command from `PATH`, or else from `node_modules/.bin`, so the job must install the CLI before this step, for example by checking out Ariadne, running `npm ci && npm run build` in `packages/code`, and then `npm link`. Without that step the action fails with exit code 2. It does not use `npx`, because the npm package named `parallax` is not this tool.

The action accepts either `changed` (a comma-separated file list) or `base` with an optional `head`. Other inputs are `query`, `budget`, `sarif-output`, `sarif-category`, and `fail-on`. Keep `fail-on: none` when the upload step must run even if findings exist, and add a separate gate step such as `parallax analyze --base <sha> --fail-on proven` to fail the job.

Keep `fetch-depth: 0` in the checkout step. Without the history, Parallax cannot compare with the base commit and stops with exit code 2.

Start with `fail-on: none` and read the reports for a while. Then block with `--fail-on proven`. Impact analysis does not see every dependency, so also run the full test suite regularly, for example on the main branch or every night.

### Git hooks

```bash
parallax install-hook --hook pre-commit --fail-on proven
parallax install-hook --hook pre-push --fail-on proven
parallax install-hook --hook all --dry-run
```

The installer writes only to the active Git hooks directory and respects `core.hooksPath`. It skips existing hooks that Parallax did not create unless you pass `--force`. Set `PARALLAX_SKIP_HOOK=1` or use Git's `--no-verify` to bypass a hook.

## What Parallax indexes

| Area | Coverage |
| :--- | :--- |
| TypeScript / JavaScript | Parser-backed imports, declarations, class and interface heritage, call sites, and typed receivers |
| JVM / Spring Boot | Endpoints, declarations, config, and test evidence |
| Python / Go / Rust | Lightweight adapters centered on declarations and test relations |
| Markdown work artifacts | Policy, proposal, PRD, and decision documents linked to code |
| Config / infrastructure | Shell, YAML, JSON, TOML, Dockerfile, Makefile, Terraform, CODEOWNERS, and similar files |
| Package manifests and lockfiles | `package.json`, `pom.xml`, `build.gradle(.kts)`, `go.mod`, `Cargo.toml`, `pyproject.toml`, plus transitive dependencies from `package-lock.json`, `Cargo.lock`, and `poetry.lock` |
| SCIP | `parallax scip import` adds definition and reference edges from a SCIP index; `parallax scip export` writes SCIP-compatible JSON |

Each adapter reports its confidence and known gaps. Every relation keeps its source file, line, and snippet as evidence, labeled `proven`, `inferred`, `heuristic`, or `unknown`.

### Workspaces and contracts

A workspace registers local repositories and package directories that you allow in `.parallax/workspace.json`. Parallax never clones or fetches them. It links provider endpoints to consumer files and classifies OpenAPI, GraphQL, Protobuf, AsyncAPI, JSON Schema, and Avro changes as `breaking`, `non-breaking`, or `unknown`.

```bash
parallax workspace init --name platform --service api
parallax workspace add-repo ../web --name platform --service web
parallax workspace resolve-contracts --name platform --json
parallax workspace contract-diff --contract openapi.yaml --name platform --json
```

### Agent memory

Agents can store decisions and observations as content-addressed facts in the same database.

| Command | Role |
| :--- | :--- |
| `remember` / `retract` | Assert or retract a fact about an entity |
| `forget` | Delete a fact and its text for good |
| `recall` | Query facts by entity, attribute, keyword, or semantic similarity |
| `branch` / `merge` | Fork and merge lines of reasoning without copying data |
| `trace` | Follow the provenance chain behind a fact |
| `profile` | Return an entity's code relations, agent facts, and summaries together |
| `reflect` | Summarize old facts with an LLM you select; runs only when called |

```bash
parallax remember --entity src/auth/session.ts \
  --attribute decision --value "Allow JWT clock skew of 60s"
parallax recall --entity src/auth/session.ts
parallax profile --entity src/auth/session.ts
```

## MCP server

```bash
parallax mcp serve
parallax install-agent --dry-run
```

`mcp serve` starts a stdio MCP server. `install-agent` adds it to a client's `mcpServers` config without touching other entries; `--dry-run` previews the result. When you run it through the Ariadne launcher, the server is registered as `ariadne-code`.

The server exposes impact analysis, context packs, indexed search, a read-only graph query, contract diff, and agent memory tools. Graph export is a resource, `parallax://reports/{reportId}/graph/{format}`, not a tool. [MCP reference](docs/mcp.md) lists every tool, its side effects, and the workflow prompts.

## Safety model

| Principle | What it means |
| :--- | :--- |
| Local-first | Indexing and analysis store data only in the target repository's `.parallax/` |
| Explicit workspace | Cross-repo analysis covers only repositories and directories you registered |
| Redaction | Secrets in known formats are redacted before they are stored or printed; unknown token formats are not recognized |
| No source edits | Parallax never modifies source files; it reports impact and evidence. MCP analysis tools may append context-pack and telemetry rows to `.parallax/impact.db`, and explicit memory tools write facts |
| Reproducible core | Offline fixtures pin static impact results; generated IDs, timestamps, and model-backed memory are outside byte-for-byte reproducibility |

See [invariants](docs/invariants.md) for the full list.

## Limitations

- Analysis is not fully type-aware for every language. Check each adapter's confidence and known gaps in the report.
- Generated-client usage graphs for GraphQL, Protobuf, and AsyncAPI, and full Avro schema-registry resolution, are not implemented.
- Lockfiles other than npm, Cargo, and Poetry, and semver range impact, are not indexed.
- The MCP surface has no write sync to external systems such as Obsidian, GitHub, or Jira.

## Development

```bash
cd packages/code
npm run lint
npm test
npm run verify
```

`npm run verify` is the full gate: typecheck, docs lint, schema and fixture checks, install smoke, unit tests, the dogfood test, the accuracy bench, and the dependency audit. [Verification](docs/verification.md) explains each layer, and `CONTRIBUTING.md` in this directory covers the workflow.

## Documentation

| Document | Contents |
| :--- | :--- |
| [docs/README.md](docs/README.md) | Documentation index |
| [docs/getting-started.md](docs/getting-started.md) | First run: init, index, analyze, UI, MCP, and CI |
| [docs/cli-reference.md](docs/cli-reference.md) | Every CLI command, flag, and exit code |
| [docs/mcp.md](docs/mcp.md) | MCP tools, resources, and prompts |
| [docs/report-schema.md](docs/report-schema.md) | JSON Schema for `analyze --json` |
| [docs/architecture.md](docs/architecture.md) | Runtime architecture and extension points |
| [docs/extending-adapters.md](docs/extending-adapters.md) | Writing a semantic adapter |
| [docs/verification.md](docs/verification.md) | Test layers, benches, and the dogfood guard |
| [docs/operations.md](docs/operations.md) | Troubleshooting and operations |
| [docs/vision.md](docs/vision.md) · [docs/roadmap.md](docs/roadmap.md) | Direction and planned work |

## License

Copyright 2026 YouSangSon. Licensed under the Apache License 2.0: you may use, change and redistribute the software under the terms in [LICENSE](LICENSE). Third-party material keeps its own license.
