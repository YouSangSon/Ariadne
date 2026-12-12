# Roadmap

**English** · [한국어](roadmap.ko.md)

This page lists planned work by theme. It records direction, not progress. Changes must keep the rules in [invariants.md](invariants.md).

## Accuracy

Regex and declaration-based evidence can be wrong without telling anyone. The goal is to move more relations to parser-backed extraction.

- TypeScript / JavaScript: cover wider dynamic dispatch and advanced type relations.
- JVM / Spring Boot: extract endpoint, dependency-injection, and persistence relations with a parser.
- Python / Go / Rust: move call and import resolution from declaration matching to a parser.

## Workspaces and contracts

Cross-repo impact works only among local repositories that the user registers.

- Make OpenAPI, GraphQL, Protobuf, and AsyncAPI diffs reliable down to nested schemas.
- Resolve generated clients and event topology with more than heuristics.
- Add Nx inferred-project or Turborepo task metadata only if a parseable source adds value beyond package-manager workspace manifests.

## Packages and builds

The package resolver covers manifest graphs for common ecosystems and transitive dependencies from npm, Cargo, and Poetry lockfiles.

- Add lockfile graphs for pip (requirements and uv), Go, Maven, and Gradle.
- Infer the affected version range from semver and range information.
- Dump dependency graphs without running build scripts.

## Agent surface

- Check the `brief`, `standard`, and `deep` budgets of `parallax_context_for_change` against usage telemetry.
- Build a harness that measures context-pack hits and misses.
- Consider a write surface with its own permission model, following invariant I-8.

## Performance

- Changed files still go through full extraction. Selective extraction needs an ownership contract for emitted rows, separate from `fileContentScope`, and deterministic read counts.
- Reduce full-index and analyze cost on repositories with 10,000 to 50,000 files, measured with `npm run bench:perf -- --scales 10000,50000`.
