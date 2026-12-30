# Parallax — Operations Runbook

**English** · [한국어](operations.ko.md)

Use this runbook when Parallax behaves differently from the current working tree, MCP setup fails, the local database is missing, or CI fails. Parallax stores its operational state in `.parallax/impact.db`; source files remain in your repository.

## First check

Run these commands from the target repository root:

```bash
parallax doctor
npm run lint
npm test
```

`parallax doctor` is the fastest health report. It checks the database file, schema version, latest index, coverage, adapter runs, vector state, and context telemetry.

## Missing database

Symptom:

- `parallax doctor` reports `database_missing`.
- MCP tools return an error about missing `.parallax/impact.db`.

Fix:

```bash
parallax init
parallax index
parallax doctor
```

Re-indexing restores only what comes from the repository. Remembered facts, memory branches, and reflections exist nowhere else: if the database was deleted, restore them from a [backup](#back-up-memory) before running `init`.

## Stale index

Symptom:

- `analyze` or `pr triage` warns that the latest index was created from a different git commit.
- `analyze` or `pr triage` warns that the working tree dirty state changed after indexing.
- A changed file is missing from the latest index.
- A file is listed as `Impact unknown` because it was added or changed after the index run.

The warnings alone do not fail the gate. The last two do, because the report could miss a file that the change affects.

Fix:

```bash
parallax index
parallax analyze --base main --head HEAD --json
```

If the warning remains, run `git status --short` and confirm whether generated files, renamed files, or ignored files changed after indexing.

## Skipped coverage

Symptom:

- `doctor` reports `coverage_skipped_paths`.
- The UI Analysis Trust panel shows coverage gaps.
- `parallax://coverage/latest` includes skipped rows.

Fix:

1. Inspect the skipped path and reason in `parallax doctor` or the UI.
2. If the reason is `could not be read`, fix the file or directory permissions and index again. If it is `nested too deeply`, the relations of that file and of files that import it are incomplete.
3. If the file is intentionally too large, keep the gap documented.
4. If the file should be indexed, rerun with a higher limit:

```bash
parallax index --max-file-bytes 2000000
```

For the Git hooks, set `PARALLAX_MAX_FILE_BYTES=2000000` in the environment instead.

Do not raise the limit blindly for vendored or generated files. Add them to ignore rules or keep them outside the indexed tree when possible.

## Adapter failure

Symptom:

- `doctor` shows an adapter run with `failed`.
- `analyze` shows adapter errors in `adapterInsights`.

Fix:

1. Read the adapter `errorSummary`.
2. Reproduce with the smallest repository fixture possible.
3. Add a test under `tests/` before changing adapter behavior.
4. Run:

```bash
npm run check
npm test
npm run test:dogfood
npm run bench
```

Engine changes need dogfood and bench because unit tests can pass while the real graph is broken.

## MCP setup fails

Symptom:

- The MCP client cannot start `parallax mcp serve`.
- Tools are missing from the client.
- The server starts in the wrong repository.

Fix:

1. Confirm the CLI launches:

```bash
parallax --help
```

2. Confirm the working directory is the target repository root.
3. Run:

```bash
parallax init
parallax index
parallax mcp serve
```

4. Register the MCP server as a stdio command in the client. Use the same repository root the agent will edit.

MCP does not modify source files. Analysis/search/context calls may persist context-pack or tool telemetry rows, and MCP resource reads may persist resource-access telemetry rows in `.parallax/impact.db`.

## Node 24 SQLite warning

Symptom:

- Node prints an experimental warning for `node:sqlite`.

Meaning:

Parallax intentionally uses Node.js 24 built-in SQLite. The warning is expected on current Node releases and does not indicate data loss.

Action:

- Keep Node.js at `>=24.0.0`.
- Do not suppress the warning in CI unless it breaks machine parsing.

## Workspace catalog issues

Symptom:

- Cross-repo contract resolution returns no links.
- A repository path is rejected.
- A workspace lists unexpected services.

Fix:

```bash
parallax workspace list --json
parallax workspace init --name platform --service api --force
parallax workspace add-repo ../web --name platform --service web
parallax workspace resolve-contracts --name platform --json
```

Workspace entries are explicit local paths. Parallax does not clone repositories or scan paths the user did not register.

## CI failure triage

CI runs `npm ci` and then the aggregate `npm run verify` gate. Reproduce `npm run verify` locally from a source checkout, then use the first failing subcommand in the log to narrow the failure.

| Failing command | What it usually means | First fix |
| :--- | :--- | :--- |
| `npm run verify` | One of the release sub-gates failed | Re-run it locally, then jump to the first failing subcommand below. |
| `npm run audit:dependencies` | High/critical findings, inconsistent counts/exit status, malformed JSON, or command/network failure | Rerun `npm audit --audit-level=high --json` locally for raw diagnostics; fix/update the dependency, then rerun the gate. |
| `npm run lint` | Typecheck or docs lint failed | Run the command locally and fix the first reported file. |
| `npm run build` | TypeScript compile output failed | Run `npm run check`, then fix type or module errors. |
| `npm test` | Fast unit/integration suite failed | Reproduce the named test file locally. |
| `npm run test:dogfood` | Real self-index graph regressed | Inspect indexer/adapters/analyzer/store changes first. |
| `npm run bench` | Accuracy or retrieval regression | Compare the bench report and update expectations only for intentional behavior changes. |
| `npm run test:install-smoke` | Packaged CLI does not launch | Run `npm run build && node dist/src/cli.js --help`. |

## Back up memory

`.parallax/impact.db` holds remembered facts that cannot be rebuilt. This writes a consistent copy, even while an MCP server is running; the target file must not exist yet:

```bash
node -e "new (require('node:sqlite').DatabaseSync)('.parallax/impact.db').exec(\"VACUUM INTO 'parallax-backup.db'\")"
```

Do not copy `impact.db` with `cp` while it is in use: recent writes can still be in `impact.db-wal`. Keep the copy outside `.parallax` and out of version control.

To restore, stop every process that uses the database, move the current `.parallax` aside, run `parallax init`, copy the backup over `.parallax/impact.db`, then run `parallax index`.

### Copy before a schema upgrade

The first write with a newer version can move the database to a newer schema. Before that, Parallax keeps a copy of the old database next to it, for example `.parallax/impact.v17.db`, and prints where the copy is.

- The copy needs about as much free disk space as `impact.db` uses. If the copy fails, the upgrade does not start, nothing is changed, and the error says why. Commands that only read still work.
- An earlier copy is never overwritten. The next copy gets a number, such as `impact.v17.2.db`.
- Parallax never deletes a copy. Delete it when you no longer need it.
- Other commands wait up to 10 seconds during the upgrade and can then fail with `database is locked`. Run them again.

To go back to the older version, stop every process that uses the database. Move `impact.db`, `impact.db-wal` and `impact.db-shm` out of `.parallax` (the last two may not exist), then copy `impact.v17.db` to `impact.db`. Facts remembered after the upgrade are only in the newer database.

## Damaged database

Symptom:

- `parallax doctor` reports `database_damaged` and exits with code 1.
- Other commands fail with `database disk image is malformed` or `file is not a database`.

Do not delete the file: it can still hold remembered facts. Stop every process that uses it. If you have a backup, restore it as described in [Back up memory](#back-up-memory).

Without a backup, move the damaged file aside, save what is still readable, and start a new database. You need the `sqlite3` command-line tool:

```bash
mkdir .parallax/damaged &&
  mv .parallax/impact.db* .parallax/damaged/ &&
  sqlite3 .parallax/damaged/impact.db .recover | sqlite3 .parallax/damaged/recovered.db &&
  parallax init &&
  parallax index
```

The code graph is complete again. The remembered facts are not in the new database yet, so an empty `parallax recall` does not mean that they are lost. Write the ones that could be read to a file:

```bash
sqlite3 -json .parallax/damaged/recovered.db "
  SELECT entity_id, attribute, value_blob FROM facts
  WHERE op = 'assert' AND tx_id NOT IN (SELECT id FROM transactions WHERE index_run_id IS NOT NULL)
" > facts.json
```

If the answer is `no such table: facts`, or the file is empty, the rows can be in the table for rows without an owner:

```bash
sqlite3 -json .parallax/damaged/recovered.db "
  SELECT c1 AS entity_id, c2 AS attribute, c3 AS value_blob FROM lost_and_found WHERE c4 = 'assert'
" > facts.json
```

Look through `facts.json`. It can also hold facts that you retracted, and relations such as `imports` that `index` finds by itself. Remove what you do not want, then store the rest on the `main` branch:

```bash
node -e "
  for (const fact of JSON.parse(require('fs').readFileSync('facts.json')))
    require('child_process').execFileSync('parallax', ['remember', '--entity', fact.entity_id, '--attribute', fact.attribute, '--value', fact.value_blob])
"
```

Facts on the damaged pages themselves are lost. Compare `parallax recall` with what you expect before you delete `.parallax/damaged` and `facts.json`. Workspace registrations and settings are in other files under `.parallax` and stay.

## Database from a newer version

`parallax doctor` reports `schema_newer` when a newer Parallax has upgraded the database. This version refuses to write to it. Commands that only read still work but print a warning, because their results can be incomplete. Use the newer version, or go back as described in [Copy before a schema upgrade](#copy-before-a-schema-upgrade).

## Database size

An index run replaces the rows of the run before it, so the size of `impact.db` follows the repository and its memory, not the number of runs. Two things stay: the last run that contained a file that is now deleted, which analysis of that file needs, and the history of remembered facts.

The space of deleted rows is used again, but the file does not get smaller by itself. A database that grew with an older version can be shrunk. Stop every process that uses it, then run:

```bash
node -e "new (require('node:sqlite').DatabaseSync)('.parallax/impact.db').exec('VACUUM')"
parallax index
```

## Recovery rule

When unsure, start from a fresh index, but keep the old directory. It is the only copy of your remembered facts unless you have a backup:

```bash
mv .parallax .parallax.old
parallax init
parallax index
parallax doctor
```

Delete `.parallax.old` only after you have confirmed that you do not need its facts.
