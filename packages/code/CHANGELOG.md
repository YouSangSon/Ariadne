# Changelog

**English** · [한국어](CHANGELOG.ko.md)

Notable changes to Parallax, the `packages/code` module of Ariadne. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

The first write moves the database to schema v19. Before that, a [copy of the old database](docs/operations.md#copy-before-a-schema-upgrade) stays next to it as `.parallax/impact.v17.db`, so you need free disk space of the same size. Delete the copy when you no longer need it. Installed Git hooks are copies, so run `parallax install-hook` again.

### Added

- `analyze --changed-from <file>` reads NUL-separated changed paths.
- `reflect --max-calls` limits the model calls of one run. The default is 20.
- The report's `unchecked` list (report schema 1.4.0) names the files whose impact is not known, with the reason. The command output, `pr triage` and SARIF show them too.
- `PARALLAX_MAX_FILE_BYTES` sets the file size limit that the Git hooks index with.
- Steps to back up and restore remembered facts.
- `parallax forget --fact-id <id>` deletes a remembered fact with its text, search rows and embeddings. `--dry-run` shows what would be deleted. `retract` still keeps the text in the history.
- `parallax --version` prints the version.
- `parallax doctor` checks the database file and reports `database_damaged`. The operations guide describes how to save remembered facts from a damaged file.
- `parallax doctor` reports `schema_newer` when a newer version has upgraded the database, and commands that only read print a warning.

### Changed

- The impact gate fails instead of passing when impact is unknown: a changed source file is not in the index, too large or unreadable, or another file that could not be read or parsed may import a changed one. Use `--fail-on none` to only report.
- The `pre-push` hook compares the pushed commit with the remote. It says so when it did not check a commit that is not checked out.
- `reflect --dry-run` calls no model, and `reflect` does not summarize facts the indexer made.
- An abandoned branch refuses writes until it is restored. An unknown `--op` is rejected.
- The supported versions and the way to report a vulnerability are now in the security policy at the root of the repository.
- `--help` and `-h` work anywhere in a command before `--` and never run it. Before, a help flag after other options could run the command.

### Security

- The local UI server rejects foreign `Host` headers. A web page could point its own domain at 127.0.0.1 and read local reports.
- Every `PRIVATE KEY` block and AWS secret keys in quoted, lowercase and `SecretAccessKey` form are redacted.
- Redaction missed current token formats. A GitHub Actions token in the form used since October 2026 kept its signature in the output. GitLab, PyPI, Hugging Face, Vault and Azure tokens, temporary AWS keys, Basic credentials and a private key cut before its end line were not redacted at all. Neither were base64-encoded private keys, private keys with a log prefix on each line, credentials in HAR files, and URL passwords whose user name holds an `@`.
- A file name in a pull request could give commands to the CI log, for example a false error annotation. Output for people now shows control characters and CI commands in names as escapes such as `\u001b`. `--json` keeps the true names. The GitHub action shows the job summary as plain text.
- The GitHub action refuses to run when `.parallax` is committed, because a pull request could bring an index that hides its impact.
- `--base` and `--head` that start with `-` are refused. Git read them as options.
- A repeated marker in one file could stall redaction for minutes.
- The GitHub Action runs the installed `parallax` command instead of `npx parallax`. When the CLI is not installed it fails, and it no longer runs an unrelated npm package of the same name.
- The MCP server tells clients that its results are repository data, not instructions.
- The README says that the UI has no login and must not run on a shared machine.
- The GitHub Action refuses a repository with a committed `node_modules/.bin`, and a `parallax` on `PATH` now comes first. A pull request could bring its own command and turn the gate green.

### Fixed

- The impact gate passed when many documents mentioned the name of a changed module. The mentions used up the fan-out limit, and the files that import the module were left out. Importers are now kept first.
- `analyze` and `pr triage` passed on an old index without a word, so a new file that imports the changed one was missed. They now print the warnings, and they fail when such a file exists until you run `parallax index` again.
- After a repository folder was moved, or a backup was restored in another folder, `analyze` named only direct dependents, without a word. A new index now finds all of them, and an index that another folder built later is reported instead of used. The first `parallax index` after the update reads every file again.
- An index run failed when a fact was remembered while it ran. It now completes on top of that fact.
- A command that met another Parallax process writing said only `database is locked`. It now waits 10 seconds instead of 5, and then says what happened.
- `analyze` could pass when the fan-out limit left out a document or another weak dependent that a proven dependent stands behind.
- Memories longer than 500 characters, or with a name such as `task-queue-worker-processor`, were taken for secrets and stored as `[REDACTED]`. Values already stored that way cannot be recovered. Reports damaged such names too.
- Recall missed facts from merged and forked-from branches, facts remembered again, and facts remembered while a session import ran.
- Branch GC hid facts that an active branch still used, and branches that were just forked.
- Retracted and superseded facts came back after the clock stepped back.
- A memory was not saved when the embedding model could not load. It is now saved, and the result points to `reembed`.
- When `reflect` failed midway it lost finished summaries, and the next run summarized the same facts again.
- Impact analysis missed deleted, renamed and non-ASCII files, and files in directories the index skips, such as `build`.
- A changed symlink that leads outside the repository stopped the analysis.
- One unreadable or too deeply nested file stopped the whole index.
- An index run after a small change took several times longer than the first run, and longer still with many remembered facts. The database also grew with every run. A file that is already large keeps its size until you [shrink it](docs/operations.md#database-size).
- When the clone does not have the base commit, `analyze`, `pr triage` and `repo-map` name the missing commit and suggest `fetch-depth: 0`.
- The UI meets WCAG 2.2 AA contrast for text and toolbar focus, keeps list semantics for clickable cards, and announces copy and export results to screen readers.
- The steps for a damaged database could lose facts that were still readable, and running them twice replaced the damaged original. They now build a new database, keep the original, and store the facts again.

## [0.1.0] - Initial release

First public release as part of Ariadne. Parallax indexes a repository into a local SQLite graph and reports, with evidence and confidence, what a change can affect. It provides the `parallax` CLI, a stdio MCP server, a local UI, SARIF output with a GitHub composite action, Git hook installers, a cross-repo workspace catalog with contract diff, and agent memory facts stored in `.parallax/`.
