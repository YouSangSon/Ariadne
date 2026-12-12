# Contributing to Parallax

**English** · [한국어](CONTRIBUTING.ko.md)

Parallax lives in `packages/code` of the Ariadne repository. Repository-wide rules are in the root `AGENTS.md`; this page covers work inside this package.

## Set up

You need Node.js 24 or later and npm. From the Ariadne root:

```bash
npm run setup -- --modules code
```

To work only inside the package, run `npm ci` and `npm run build` in `packages/code`. Run tests from `packages/code`.

## Rules that changes must keep

- File input must pass the repository-root containment check, including symlink escapes.
- Evidence is redacted before it is stored or printed.
- MCP tools stay read-only by default. A write needs an explicit tool and its own permission model ([invariant I-8](docs/invariants.md)).
- `.parallax/` holds user memory as well as the index. Code and scripts must not treat it as a disposable cache.

## Before you open a pull request

Run the full gate from `packages/code`:

```bash
npm run verify
```

It runs the typecheck, docs lint, schema and fixture checks, install smoke, unit tests, the dogfood test, the accuracy bench, and the dependency audit. While iterating, `npm run lint`, `npm test`, and the focused scripts (`npm run test:mcp`, `npm run test:security`, `npm run test:ui`) are faster. The root `npm run verify` also runs this gate.

The dependency audit needs the npm registry. It fails on any high or critical finding, on a malformed or inconsistent audit report, and on command or network errors; low and moderate findings pass.

For a documentation-only change, run at least `npm run docs:lint`.

## Tests

- Add a test that fails before a new feature or fix.
- A change to a security boundary needs a regression test in `tests/security.test.ts`.
- A change to the MCP surface needs a contract test in `tests/mcp.test.ts`. That suite also compares the tool and prompt tables in `docs/mcp.md`, `docs/mcp.ko.md`, and the skill files with the running server.
- A change to impact results needs a fixture-based test. Adapter changes also extend the bench fixture in `bench/impact-bench.ts`.
- An engine change (indexer, adapters, analyzer, store, graph export, cross-repo resolver, MCP search, or context-pack ranking) also needs `npm run test:dogfood` and `npm run bench`. Update bench expectations only when the behavior change is intended.

See [verification](docs/verification.md) for what each layer catches.

## Documentation

Each guide exists in English (`name.md`) and Korean (`name.ko.md`), and each starts with a language switcher. Change both files in the same commit. `npm run docs:lint` fails when a translation, a switcher link, or a link target is missing, when a Korean page links to an English page that has a Korean version, or when a doc contains a local path or a secret-like string.

When behavior changes, update the matching docs:

| Change | Docs to update |
| :--- | :--- |
| CLI commands, flags, output, or exit codes | `docs/cli-reference*.md` |
| MCP tools, resources, annotations, or side effects | `docs/mcp*.md` and `skills/parallax/SKILL*.md` |
| Adapter contract | `docs/extending-adapters*.md` |
| Subsystem boundaries or storage rules | `docs/architecture*.md` |
| Report shape | Run `npm run schemas:build` and update `docs/report-schema*.md` |
| Promises on the landing page | `README.md` and `README.ko.md` |
