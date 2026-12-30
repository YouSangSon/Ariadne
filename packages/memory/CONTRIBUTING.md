> **English** | [한국어](CONTRIBUTING.ko.md)

# Contributing to Akasha

Thanks for taking the time to contribute. This document covers what we expect
from a contribution, how to get a working dev environment, and the conventions
the codebase already follows.

## Ground rules

- **Open an issue first** in the
  [Ariadne repository](https://github.com/YouSangSon/Ariadne/issues) for
  non-trivial changes. A 30-second sketch of the
  problem and proposed shape avoids days of work going the wrong way.
- **One concern per pull request.** Refactor + feature + dependency bump in
  one PR is hard to review and hard to revert.
- **Tests are mandatory** for new code paths. The codebase has 200+ unit tests;
  matching that bar keeps regressions from creeping in.
- **No breaking changes without a CHANGELOG note** (see below).

## Dev environment

```bash
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne/packages/memory
./install.sh               # creates .env with random credentials
```

Daily commands:

| Goal | Command |
|------|---------|
| HTTP API watch mode | `npm run dev:server` |
| Background sweeper watch mode | `npm run dev:worker` |
| MCP server watch mode | `npm run dev:mcp` |
| CLI watch mode | `npm run dev:cli` |
| Type-check | `npm run typecheck` |
| Build | `npm run build` |
| Dependency audit | `npm run audit:dependencies` |
| Run all tests | `npm test` |
| Watch tests | `npm run test:watch` |
| Apply migrations | `npm run db:migrate` |

The Postgres-backed repository/migration suites
(`tests/store/memory-repository.test.ts`,
`tests/jobs/ingest-job-repository.test.ts`, `tests/db/migrate.test.ts`) require
an explicit `POSTGRES_HOST` opt-in and use `127.0.0.1:${POSTGRES_PORT:-5432}`.
Use an isolated PostgreSQL instance: these suites drop and recreate their named
test databases. Repository suites prepare the schema in setup hooks before
business assertions; migration replay coverage belongs in `tests/db/migrate.test.ts`. Pgvector
adapter integration cases in `tests/vector/pgvector-index.integration.test.ts`
skip unless `PGVECTOR_TEST_URL` is set; CI runs them in the
`pgvector-integration` job.

## Code conventions

### TypeScript

- Strict mode; no `any`; `unknown` for untrusted input narrowed at the boundary.
- Functions ≤ 50 lines, files ≤ 800 lines (a few existing files exceed this;
  prefer splitting on next touch).
- Immutable updates (`{ ...obj, field: value }`); avoid mutation.
- `catch (err: unknown)` always; never bare `catch (e)`.

### Tests

- Vitest (`tests/**/*.test.ts`).
- Arrange / Act / Assert layout.
- Descriptive names: `it("falls back to substring search when Redis is unavailable", …)`.
- Mocked dependencies for unit tests; real Postgres + Qdrant for integration tests
  (gated by environment availability, not skipped categorically).

### Repository pattern

Repository interfaces live in `src/application/ports/` (for example
`MemoryRepository` and `CanonicalMemoryRepository` in `memory-repositories.ts`,
and `MemoryArchiveRepository` in `memory-archive.ts`). The PostgreSQL
implementations are the `createXRepository` factories in
`src/infrastructure/postgres/`; new SQL goes in the matching factory. Tool
handlers and use cases consume the interface, not the implementation.

### Migrations

SQL files live in `src/db/migrations/NNN_*.sql`. Current migration files span
`001-018`; the next migration should be `019_*.sql`. Future schema changes
append the next unused number after the current range, add the filename to
`MIGRATION_FILES` in `src/infrastructure/postgres/migrate.ts`, and add the embedded snapshot string
for production fallbacks. All migrations must be idempotent
(`CREATE … IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`) and safe to run on
populated databases. Never edit a released migration file: databases have already run
it. Add a new file, and its SHA-256 to `RELEASED` in `tests/db/migrate.test.ts`.

A release only adds to the schema. Drop or rename a column in a later release than
the one that stops using it, and name every exception in the changelog.

`runMigrations` serializes cooperating migration calls in the same database with
a stable two-integer advisory transaction lock. It submits the lock and all SQL
as one plain-string simple-query message, with no parameter values. Keep migration
SQL free of explicit transaction control and commands that cannot run in a
transaction (such as `CREATE INDEX CONCURRENTLY`); this preserves atomic rollback
and automatic lock release. A caller already inside a transaction retains the
lock until that transaction ends. The guard does not coordinate live business
writes or older migrators that do not take it; it is not an online migration
safety policy.

## Pull-request workflow

1. **Branch** off `main` with a descriptive name (`feat/something`,
   `fix/something`, `docs/something`).
2. **Commits**: prefer logical, atomic commits over one giant squash. Use
   conventional prefixes:
   - `feat:` new user-visible capability
   - `fix:` bug fix
   - `refactor:` no behavior change
   - `docs:` documentation only
   - `test:` test additions or fixes
   - `chore:` deps, build, tooling
3. **Verification passes locally** before pushing: `npm run typecheck`,
   `npm run build`, `npm run audit:dependencies`, and `npm test`. From the
   Ariadne root, `npm run verify -- --modules memory` runs the core gate plus
   this package's typecheck, tests, and audit.
4. **CHANGELOG.md**: add a line to the `## [Unreleased]` section describing
   the user-visible change (skip for purely internal refactors).
5. **PR description**: link the issue if any, describe what changed and why,
   include a small test-plan checklist.

## Reporting bugs / requesting features

Use the issue templates under `.github/ISSUE_TEMPLATE/`. For security issues,
follow [SECURITY.md](SECURITY.md) — don't open a public issue.

## License

The project uses the [Apache License 2.0](LICENSE). Under section 5 of the
license, code that you submit is licensed under the same terms unless you state
otherwise.
