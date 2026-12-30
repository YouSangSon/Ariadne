# Changelog

[한국어](CHANGELOG.md)

Notable changes to the Ariadne core and CLI. The memory service has its own [changelog](packages/memory/CHANGELOG.md).

## Unreleased

### Added

- `task run|status|stop|resume`: writes a report from sources, or fixes code in a copy of a repository and hands over a patch that passed your check.
- `--version`, and `--help` for `setup`, `verify`, `context`, `skills`, `eval` and `knowledge`.
- How to report a vulnerability (`SECURITY.en.md`).
- `task` works behind a company proxy. Proxy, certificate and `ANTHROPIC_BASE_URL` settings used to be dropped before the model program started. They now reach that program and not the check. If `ANTHROPIC_BASE_URL` is set in your shell, `task` now sends its requests there.
- The operations guide lists the outside hosts, the exit codes, the public interface and the steps to go back to an earlier version.
- `task` refuses records that a newer version wrote and names both versions.

### Changed

- The whole repository is now under the Apache License 2.0. Using it used to require written permission.
- `install-rules` does not overwrite a file it did not install or one you edited after install. It lists such files and changes nothing. It also refuses a folder with another tool's `manifest.json`, an Ariadne checkout, and a folder whose links lead outside the prefix.
- `install-rules` without `--global-pointer` also updates the global blocks it added earlier. It leaves and lists a block you edited.
- The install, uninstall and adapt scripts reject unknown options, empty values and missing folders.
- `context` and `skills` reject a missing `--root`. They used to print an empty result as a success.
- The `Ariadne` command stops with the reason on an unsupported Node.js version.
- The install, uninstall and adapt scripts and `knowledge` exit with 2 when they are used wrongly. They used to exit with 1, like a failure while running. Change scripts that check for 1.
- One security policy covers the whole repository. It says what is supported and what happens if the only maintainer stops.
- The `promote` and `graph-index` scripts of the wiki reject unknown options and missing values. `--vault` without a value used to take the next option as the folder name.

### Security

- In a code `task`, the settings of a Git repository that the model made under an `--include` path could run a command outside the sandbox.
- On macOS, a model could rename an `--include` folder to another letter case, and the files it changed there entered the patch and the check.
- Settings files of Cargo, Gradle, Maven, Deno and others also count as files that decide what the check runs, and a patch does not hold them. Use `--allow-change` for a task that must change one.
- A code `task` handed over changes to CI, Git hooks, editor settings and agent instructions as finished, although its check never runs them. It now ends as `blocked` until you allow the path with `--allow-change`, in `run` or in `resume`.
- The secret filter missed current token formats. A GitHub Actions token in the form used since October 2026 kept its signature, and GitLab, PyPI, Hugging Face, Vault and Azure tokens, temporary AWS keys, Basic credentials and a private key cut before its end line were not redacted at all. Neither were base64-encoded private keys, private keys with a log prefix on each line, credentials in HAR files, and URL passwords whose user name holds an `@`.
- A code `task` stored the model's answer and its last commands without redacting secrets, and sent the commands back in the next prompt.

### Fixed

- `memory migrate --help` and `memory migrate --dry-run` ignored the flag and ran the migration, and `memory backup-create --help` started a backup. A help flag now only prints help on every `memory` command, and the server, migration and backup commands refuse arguments.
- `uninstall` deleted files edited after install. It now keeps and lists them.
- An install that stopped halfway left global blocks that could not be removed. Files are now replaced whole, so an interrupted write cannot cut a global file short.
- `adapt` followed a link that leads outside the repository and changed that file. It now refuses.
- `adapt` lost its own block in a project whose `CLAUDE.md` is a link to `AGENTS.md`.
- Model login and usage errors were shown as the reason `success`. The message of the model program is shown instead.
- `task stop` could stop a running task and still say that none was active.
- When `task run --repo` named a folder below the top of the repository, the documented `git apply` command left out the files outside that folder and still ended as a success. The result and `task status` now show the command that applies the whole patch, in `apply`.
- In a code `task`, a loop that never stops printing could fill the disk, and `resume` filled it again. A model call or a check is now stopped after 64 MiB of output, or when less than 1 GiB is free on the disk of the workspace, and `task status` shows the reason. A report `task` crashed on such an output.
- On macOS, a repository with a file name in decomposed Unicode form (NFD) blocked a code `task` after the paid call, and `resume` could not go on.
- A code `task` that was killed while it removed a used copy left the copy for good. `resume` now removes it.
- `task resume` forgot the `--timeout-seconds` of `task run` and used the default again.
- When a source of a report `task` was not UTF-8 text, the error did not say which file it was.
- The model was told not to change files such as `package.json` even when `--allow-change` allowed it.
- On a busy computer the sandbox of the check in a code `task` can fail to start. That counted as a failed check, and `resume` paid for another call. `resume` now only checks again.
- The first update of an installation without file hashes overwrote or removed files that you had edited. It now keeps a copy in `backup/files/` and lists it.
- `task status` could not read the records of an earlier version in a read-only folder.
- When an update stopped halfway, `install-rules` did not say where it had put the copies of your files. It now lists them before it changes anything.
