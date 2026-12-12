# Parallax documentation

**English** · [한국어](README.ko.md)

Parallax is Ariadne's local code-impact module. One SQLite database per repository backs the `parallax` CLI, an MCP server for coding agents, and a local UI. This page lists the guides in `docs/`.

## Start here

| Document | Contents |
| :--- | :--- |
| [getting-started.md](getting-started.md) | First run: init, index, analyze, UI, MCP, and CI guardrails |

## Concepts and direction

| Document | Contents |
| :--- | :--- |
| [vision.md](vision.md) | What Parallax is for and what it will not do |
| [invariants.md](invariants.md) | Rules such as local-first storage, redaction, and the permission model |
| [glossary.md](glossary.md) | Terms used in the code and docs |
| [architecture.md](architecture.md) | Runtime architecture and extension points |
| [roadmap.md](roadmap.md) | Planned work |

## Reference

| Document | Contents |
| :--- | :--- |
| [cli-reference.md](cli-reference.md) | Every CLI command, flag, and exit code |
| [mcp.md](mcp.md) | MCP tools, resources, and prompts |
| [report-schema.md](report-schema.md) | JSON Schema for `analyze --json` output |
| [extending-adapters.md](extending-adapters.md) | Writing a semantic adapter |
| [verification.md](verification.md) | Test layers, benches, the dogfood guard, and the docs linter |
| [operations.md](operations.md) | Troubleshooting and operations |

## Source checkout

The Ariadne checkout also contains the TypeScript source, tests, bench fixtures, and an agent skill under `packages/code/skills/`. Guides that need the source checkout say so.

Back to the [package README](../README.md).
