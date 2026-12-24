# Changelog

[한국어](CHANGELOG.md)

Notable changes to the Ariadne core and CLI. The memory service has its own [changelog](packages/memory/CHANGELOG.md).

## Unreleased

### Added

- `task run|status|stop|resume`: writes a report from sources, or fixes code in a copy of a repository and hands over a patch that passed your check.
- `--version`, and `--help` for `setup`, `verify`, `context`, `skills`, `eval` and `knowledge`.
- How to report a vulnerability (`SECURITY.en.md`).

### Changed

- `install-rules` does not overwrite a file it did not install or one you edited after install. It lists such files and changes nothing.
- `install-rules` without `--global-pointer` also updates the global blocks it added earlier.
- The install, uninstall and adapt scripts reject unknown options, empty values and missing folders.
- `context` and `skills` reject a missing `--root`. They used to print an empty result as a success.
- An unsupported Node.js version stops with the reason.

### Fixed

- `uninstall` deleted files edited after install. It now keeps and lists them.
- An install that stopped halfway left global blocks that could not be removed.
- Model login and usage errors were shown as the reason `success`. The message of the model program is shown instead.
- `task stop` could stop a running task and still say that none was active.
