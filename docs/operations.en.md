# Ariadne operations guide

[한국어](operations.md)

How to install Ariadne, connect it to target repositories and agent tools, update it and remove it. Features and module selection are in the [README](../README.en.md); the internal structure is in the [architecture](architecture.en.md).

## Prerequisites

`.tool-versions` at the repository root sets the development and verification tool versions.

| Tool | Version | Used for |
| --- | --- | --- |
| Node.js | 24.22.2 | The whole product. `engines` in `package.json` is also `>=24.22.2` |
| Go | 1.27.4 | The experimental Go runtime and the checkout Go launcher. Needs CGO and a C compiler |
| Rust | 1.93.0 | The experimental Rust worker and compute executable |
| Python | 3.14.5 | Native qualification tooling |

With asdf, run `asdf install`. The Node product alone needs no Go, Rust or Python. Durable memory also needs PostgreSQL and a vector store (Qdrant or pgvector); the Docker Compose files in `packages/memory` can run them locally.

Codex CLI reads a project's `.codex/config.toml` only after you approve the project as trusted. Until then, the project's sandbox and hook settings do not apply.

## Install the product

```sh
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne
npm run setup
npm run verify
node bin/Ariadne.mjs --help
```

`setup` and `verify` accept `--modules` with a comma-separated subset of `core,ontology,memory,code`. `core` is always included. The selection is not saved, so pass the same option on every run. Changing the selection never removes installed dependencies or stored data.

## Run from a target repository

Run code analysis, context and memory commands from the repository you work on, using the absolute launcher path. The launcher keeps the caller's working directory. Only install, build, audit and backup scripts run inside the internal package directories.

```sh
cd /path/to/project
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
node /path/to/Ariadne/bin/Ariadne.mjs code analyze --changed src/example.ts --fail-on none
node /path/to/Ariadne/bin/Ariadne.mjs context --root . --req my-task
```

Code commands keep data and configuration in the target repository's `.parallax/`. The full command list is in `node /path/to/Ariadne/bin/Ariadne.mjs code --help` and the [code CLI reference](../packages/code/docs/cli-reference.md).

## Write a report from sources

`task` reads source files and writes `report.md` with numbered citations. The source text goes to the model provider and the calls are paid. It needs a signed-in Claude Code CLI.

```bash
node /path/to/Ariadne/bin/Ariadne.mjs task run --workspace ./report --goal "Compare the cost of three plans" \
  --source a.md --source b.md --source c.md --model claude-opus-5-6 --max-budget-usd 2
node /path/to/Ariadne/bin/Ariadne.mjs task status --workspace ./report
node /path/to/Ariadne/bin/Ariadne.mjs task stop --workspace ./report
node /path/to/Ariadne/bin/Ariadne.mjs task resume --workspace ./report
```

There is one call per source to extract facts and one call to write the report. The model gets no tools. The task does not complete if a quote is missing from its source or a paragraph has no citation. That check only confirms that a sentence points at evidence; whether the sentence follows from it, whether words quoted in the body match the source, and whether headings are right need a person. A report with a table, code block, HTML, image or a link that no source contains does not complete either.

| State | Meaning |
| --- | --- |
| `running` | Another process is running the task |
| `completed` | The report and sources are the same as at completion |
| `stale` | A source or the report changed after completion. `resume` redoes only the changed sources and the report they affect, and overwrites manual edits to the report |
| `stopped`, `blocked` | You stopped it, or a check, the budget or a model error did. `resume` continues. A `report.md` from an earlier completion is kept, so it may not match the current sources |
| `unknown` | A call ended without leaving a result. `resume` refuses while that model process is alive |
| `interrupted` | It ended between calls. `resume` continues |

When the task is not running, `status` lists the steps the next `resume` would call, and why, in `next_calls`. It does not call the model. Read this list before you approve the cost.

```json
"next_calls": [
  { "step": "source 2", "reason": "the source changed" },
  { "step": "report", "reason": "depends on source 2" }
]
```

The list is a maximum. Fewer calls are made if the new facts match the old ones or the run stops early. Editing a source after `status` changes the list, so check it again. `resume` reads all sources once at the start, prints the same list and then calls the model right away. A source that changes during the run is not used in that run; the task reports `stale`. The list ignores the remaining budget: once it is used up, `resume` needs a larger `--max-budget-usd` to make these calls. If a source cannot be read, the folder is a copy, or an earlier model process is still alive, `next_blocked` gives the reason instead of `next_calls`.

`--max-budget-usd` caps the whole task, and each call may use only its share, the cap divided by the number of steps. A call whose cost was not observed is charged its full share and counted in `unknown_calls`. The CLI enforces the cap, so the last response can exceed it slightly. A call may take 5 minutes; change it with `--timeout-seconds` (at most 3600), and `resume` keeps the value. A workspace that was copied or received from someone else cannot be resumed, so the source paths recorded in it are never read and sent. A folder restored from a backup may be refused too; start again with `run`. Records stay in `<workspace>/.ariadne-task/` and contain sentences taken from the sources.

## Fix code

`task run --repo` copies a repository, lets the model fix the copy, then moves the change to another new copy and checks it there. If the check passes, it leaves `change.patch`. The repository is not changed; you apply the patch. Files that the model opens go to the model provider and the calls are paid.

```bash
npm install -g @anthropic-ai/sandbox-runtime@0.0.84
node /path/to/Ariadne/bin/Ariadne.mjs task run --workspace ./fix --repo ../my-app \
  --goal "Return an error for an empty name" --check "npm test" --include node_modules \
  --model claude-opus-5-6 --max-budget-usd 2
git -C "$(git -C ../my-app rev-parse --show-toplevel)" apply "$PWD/fix/change.patch"
```

- **What is copied:** only the `HEAD` commit and the paths given with `--include`. Uncommitted changes are left out, and their number is shown. A repository with submodules is not supported.
- **A folder below the top:** `--repo ../my-app/packages/app` still copies the whole repository. The check runs at the top, and the paths of `--include`, `--protect` and `--allow-change` start there.
- **When it completes:** the exit code of `--check` in the new copy decides, not what the model says. `--include` paths such as `node_modules` come from the first copy, not from the one the model used.
- **What a patch never holds without your word:** files that decide what the check runs, such as `package.json`, lockfiles and test settings, and files whose path is written in `--check`. Also files that take effect outside the sandbox once you apply or push the patch, because the check does not run them:
  - CI: `.github/`, `.gitlab-ci.yml`, `.circleci/`, `Jenkinsfile`, `azure-pipelines.yml`
  - Git hooks: `.husky/`, `.githooks/`, `.pre-commit-config.yaml`, `lefthook.yml`
  - editors: `.vscode/`, `.idea/`, `.devcontainer/`
  - agents: `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, `.cursor/`, `.mcp.json`

  If the model changes one, that part is undone and the task ends as `blocked` with the path as the reason. If the work needs such a change, allow the path with `--allow-change .github/workflows`, at the start or with `resume`. `--protect test` adds a path to protect. No such list is complete, so read the patch before you apply it.
- **What it never holds at all:** links and nested repositories.
- **What `--allow-change` cannot open:** Claude Code has its own list of [protected paths](https://code.claude.com/docs/en/permission-modes#protected-paths) and refuses the model's edits there, whatever you allow. `.husky/`, `.pre-commit-config.yaml`, `lefthook.yml`, `.npmrc`, `.vscode/`, `.claude/` and `.mcp.json` are on it. Change these yourself.
- **Applying:** `apply` in the result and in `status` is the command with full paths. It works from any folder. Do not run a plain `git apply` in a folder below the top of the repository: Git [leaves out the files outside that folder](https://git-scm.com/docs/git-apply) without an error.
- **Resuming:** `run` and `resume` call the model at most once each. After a crash, `resume` moves the remaining change to a new copy and gives the model the commands whose result is unknown, so that it can judge how to go on. After a crash during the check, or when its sandbox did not start, only the check is repeated, and the model is called only if that check fails. If a change cannot be saved, the folder that the model used is kept and the task ends as `blocked`; fix the cause, leave that folder, and `resume` saves it again without a call. `next_calls` in `status` gives the reason.
- **Cost:** one call may use at most half of the remaining budget. A call whose cost was not observed is charged its full share.
- **Time:** a model call and a check may take 30 minutes each. Change it with `--timeout-seconds` (at most 3600). `resume` keeps the value unless you give another one.
- **Output and disk:** a model call or a check that prints more than 64 MiB is stopped, and only the last 1 MiB of its log is kept. `status` shows the reason. If this happens to the check of a change, `resume` gives the reason to the model instead of running the same check again. The size of the files that the model or the check writes is not limited, but a run is stopped when less than 1 GiB is free on the disk of the workspace. Free some space and `resume`: it repeats only the step that stopped. If there is room again once the copy is removed, the check itself filled the disk, and it counts as failed. The temporary folders are below `/tmp`; if that is another disk, it is not watched. A patch holds at most 256 MiB, and a larger change cannot be saved.

A passing check does not prove that the goal is met. If `check_before` in the result is `passed`, the check already passed before the fix, so it only shows that nothing it covers broke. The model can also make a check pass by editing a test or the code that a test calls. Read `tests_changed` and the patch before you apply it.

The model's commands and the check run in a sandbox. They cannot read your home, the repository or the folders of other attempts, can write only to their own folder and temporary folder, and have no outside network.

- **They can reach local services.** This is open because many tests start a server. If a local database without a password is running, code written by the model can read or delete its data, so stop such services first.
- Processes still running in the folder of an attempt are ended before the check, so that a server the model left cannot answer it. A process with a terminal is not ended; the task stops and names it. An editor that has `ariadne-copies/` open can be ended. Processes are found with `lsof`; without it, or if a process moved to another folder, one can remain.
- Tools installed in your home, other than the running Node and its global packages, cannot be read. A Node that shares libraries with its installation, such as one from conda, may not start. A check that needs such a tool already fails before the fix.
- This is not a boundary against a malicious repository. It guards against model mistakes and against a check that was worked around.
- It was tested on macOS. It was not tested with the real sandbox on Linux. With `srt` 0.0.84 on the `PATH`, `node --test tests/change-task.test.mjs` also checks in the real sandbox that a check cannot read the home folder or the repository, write outside its folders or reach the network. Without it that test is skipped.

The states are the same as for a report. For `unknown`, `resume` ends the remaining model process and goes on. `stale` means that `change.patch` changed after completion, and `resume` restores the patch that was checked. The records and the log of the model's commands stay in `<workspace>/.ariadne-task/`. The copies are made in `<workspace>/ariadne-copies/` and removed after use; `resume` removes what a killed run left there.

## Memory service

1. Copy `packages/memory/.env.example` to `.env` at the Ariadne root and fill in the database, vector and token values. `.env` is excluded from Git.
2. Provide PostgreSQL and a vector store. See the [memory deployment guide](../packages/memory/docs/deployment.md).
3. Apply the schema and start the server.

```sh
node --env-file=.env bin/Ariadne.mjs memory migrate
node --env-file=.env bin/Ariadne.mjs memory serve
```

The full list of environment variables and defaults is in the [memory configuration](../packages/memory/docs/configuration.md). The default embedding provider `transformers` runs locally and downloads model weights on first use. The `local` provider is a deterministic test provider with no semantic retrieval quality. `openai` is paid and must be selected explicitly; setup never selects it or creates API keys.

To create memory integration files in a target repository, run `memory init`:

```sh
node /path/to/Ariadne/bin/Ariadne.mjs memory init --project my-project --organization-id personal
```

This writes an MCP server wrapper and session start and end hook scripts into the target repository's `.akasha/`. The wrappers point at this Ariadne installation and its root `.env`, while relative reads resolve from the target repository. Credentials are read at run time; their values are never written into the generated configuration.

## Company networks and outside hosts

These are the outside hosts that the product itself contacts. The URLs that you set for PostgreSQL, Qdrant or a gateway come on top.

| When | Host | What is sent |
| --- | --- | --- |
| `git clone`, `git pull` | `github.com` | Requests for the source |
| `npm run setup`, installing `srt` | `registry.npmjs.org` | Package names and versions |
| `npm run verify` | `registry.npmjs.org` | Package names and versions, for the audit |
| `task` | The hosts of Claude Code, mainly `api.anthropic.com` | The goal and the sources, or the files that the model opens |
| Memory with `EMBEDDING_PROVIDER=transformers` (default) | `huggingface.co` and the download hosts it redirects to, on first use | The model name. Your text stays on the computer |
| Memory with Docker Compose | `registry-1.docker.io`, `auth.docker.io` and [Docker's download hosts](https://docs.docker.com/desktop/setup/allow-list/) for the images; `deb.debian.org` and `registry.npmjs.org` for the image of the service | Image and package names and versions |
| Memory with `EMBEDDING_PROVIDER=openai` | `api.openai.com` | Memory text and search queries |
| `code reflect` with an `anthropic:` or `openai:` model | `api.anthropic.com` or `api.openai.com` | The facts to summarize, with secrets redacted. The default is Ollama on this computer |

Claude Code has its own [list of hosts](https://code.claude.com/docs/en/network-config#network-access-requirements), including sign-in and telemetry.

**`task` behind a proxy.** Set the variables in the shell that starts `task`. Only the model program gets them: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (also in lowercase), `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CERT_STORE`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY` (the path of the key file) and `ANTHROPIC_BASE_URL`.

- API keys, tokens and the passphrase of a client key are not passed on. Sign in to Claude Code instead. A gateway that needs its own token does not work with `task`.
- With `ANTHROPIC_BASE_URL` set, the model requests, and with them the sources, go to that address. Use only an address that you trust with your Claude Code sign-in.
- The check does not get these variables. With `--repo`, commands that the model runs may read them, so do not put a password in the proxy address or in `ANTHROPIC_BASE_URL`.
- Use the address of the company proxy itself. A proxy that listens on this computer (`127.0.0.1`) also takes requests from the model's commands and from the check, which may reach local services, and so opens the outside network to them.

**Other commands behind a proxy.** `npm` and `git` read their own proxy settings. For the memory service and `code reflect`, Node.js uses the proxy variables only with [`NODE_USE_ENV_PROXY=1`](https://nodejs.org/api/cli.html#node_use_env_proxy1). Put local services in `NO_PROXY`, for example `localhost,127.0.0.1`. For a company certificate, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.

**Without internet access.** Run the memory service once on a connected computer, so that the model is downloaded, then copy `packages/memory/node_modules/@huggingface/transformers/.cache` to the same place on the other computer. `npm run setup` reinstalls that folder, so copy the cache again after it. For Docker Compose, follow [Installing without internet](../packages/memory/docs/deployment.md#installing-without-internet).

## Connect agent clients

An MCP client can register two entries that point at the same Ariadne installation:

```sh
node /path/to/Ariadne/bin/Ariadne.mjs code mcp serve
node --env-file=/path/to/Ariadne/.env /path/to/Ariadne/bin/Ariadne.mjs memory mcp
```

Keep the code MCP working directory at the target repository. `code install-agent` and `code install-hook` create MCP configuration and Git hooks. The launcher fills in the executable (`bin/code.mjs`) and the default name `ariadne-code`; explicit `--command` and `--name` values take precedence.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs code install-agent --dry-run
```

No install command edits global agent credentials.

## Distribute shared rules and skills

Copy the shared rules (`core/AGENTS.core.md`) and skills into the install prefix. Running the command again writes only changed files. It never overwrites a file it did not install or one you edited after install: it lists them and stops without changing anything.

```sh
node scripts/install.mjs                  # or: node bin/Ariadne.mjs install-rules
node scripts/install.mjs --prefix /path/to/prefix
```

The default prefix is `~/.harness`, and `~/.claude` and `~/.codex` are left alone. To link the global instruction files too, pass `--global-pointer`:

```sh
node scripts/install.mjs --global-pointer
# ~/.claude/CLAUDE.md  one line @~/.harness/core/AGENTS.core.md inside a marker block
# ~/.codex/AGENTS.md   a copy of the core rules inside a marker block (Codex has no import syntax)
# existing files are backed up to ~/.harness/backup/; uninstall restores a backup only when the file is unchanged since install
```

Claude Code and Codex do not read `~/.harness/skills`. To use the skills in another project, copy the generated mirrors into it. The copy overwrites skills with the same name, so check first, and copy again after an update.

```sh
mkdir -p /path/to/project/.claude/skills /path/to/project/.agents/skills
cp -R .claude/skills/. /path/to/project/.claude/skills/   # Claude Code
cp -R .agents/skills/. /path/to/project/.agents/skills/   # Codex
```

## Apply to a project

Five skills split the workflow. The sources are in `skills/`; `.claude/skills/` and `.agents/skills/` are generated mirrors.

| Skill | Role |
| --- | --- |
| `adapt` | Finds the project's verification command and writes the `AGENTS.md` marker block and `CLAUDE.md` (`@AGENTS.md`) |
| `req-capture` | Turns a request into `.harness/reqs/<slug>.yaml`. No implementation before the REQ reaches `ready_for_routing` |
| `route` | Chooses the execution path from the classification of a `ready_for_routing` REQ |
| `context` | Builds a budgeted context pack from a REQ and selected skills |
| `handoff` | Records progress in `.harness/handoff/LATEST.md` at the end of a session |

The `adapt` skill runs the script below; you can also run it directly. It gives the same result when run again, so use the same command to refresh.

```sh
node /path/to/Ariadne/scripts/adapt-apply.mjs --target /path/to/project --verify-cmd "npm test"
```

Every commit message needs a `REQ: <slug>` or `REQ: none (<reason>)` line. The `commit-req-invariant` step of `node scripts/verify.mjs` checks the latest 20 commits. Commits with the Dependabot sign-off line are exempt.

## Hooks (optional)

`samples/settings.claude.json` and `samples/hooks.codex.toml` are samples you copy to enable. They are never installed automatically. Their paths are relative to the Ariadne checkout, so use absolute paths in other repositories.

| Hook | Behavior |
| --- | --- |
| `hooks/commit-message.mjs` | Blocks a commit command without a REQ line before the Bash tool runs. It also blocks `-n` and `--no-verify`, which turn off git hooks, including quote-joined and abbreviated forms, shell expansions that could produce them, and git commit commands whose syntax it cannot read to the end. It also blocks commits that set `core.hooksPath` through `-c`, `--config-env`, `GIT_CONFIG_*` or `git config`, strings that `bash -c`, `eval`, `alias`, `trap` and `env -S` read again, a `$(…)` or `` `…` `` in an assigned or `printf -v` value that arithmetic or `PS4` can run, commands given to a shell through a heredoc, `<<<` or `/dev/stdin`, commands inside `$(…)` and bash 5.3's `${ …; }` or `${|…;}`, and aliases made with `-c alias.*`. It blocks the text `--no-verify` anywhere in the command, except in `echo` and `grep` arguments and git commit message values when the command runs only `cd`, `echo`, `grep` and `git` without a config change and sends no output to a pipe or a file. If the rest of the command contains `$`, `` ` `` or `(`, an expansion or a function could reuse that text, so the exception does not apply. A command it cannot see, such as one piped or passed through `<(…)` to a shell, is blocked when git commit appears in it. It does not follow variable values that split on blanks or are read again as commands, values set by `read` or a heredoc, script file contents, `-n` or abbreviations inside strings that another program such as `python -c` runs, or settings left by an earlier command or a config file (exit 2) |
| `hooks/handoff-check.mjs` | Reports the handoff record state to the user when a session stops, as a JSON `systemMessage` on stdout. Always exits 0 |
| `hooks/session-start.mjs` | Compares the installed version in `~/.harness/manifest.json` with the repository `VERSION` (`modules/integration/domain.mjs`). On mismatch it prints an advisory to reinstall the rules on stdout, which the host adds to the model context. The host discards this hook's stderr. Always exits 0 |

Hooks are early warnings. They pass on malformed input and log every decision to `.harness/audit.jsonl`. Git ignores that file, and secrets are masked before each entry is written. The final enforcement points are `node scripts/verify.mjs` and CI.

### How firmly each rule is enforced

How far you can rely on a rule depends on where it is enforced. These are the levels in the Ariadne repository. Another repository needs its own CI and branch protection.

| Rule | Guidance | Hook (only when enabled, can be bypassed) | CI (required before a PR merges) |
| --- | --- | --- | --- |
| REQ line in commits | `AGENTS.md` | `commit-message` blocks | `verify` checks the latest 20 commits |
| No `--no-verify` | — | `commit-message` blocks | None. CI cannot tell whether it was used |
| Area boundaries and source ownership | `AGENTS.md` | — | Boundary tests in `verify` |
| No secrets in commits | `AGENTS.md` | — | gitleaks, which finds them after the push. GitHub push protection blocks some known formats before it |
| Known vulnerable dependencies | — | — | Dependency audit of npm in `packages/code` and `packages/memory`; Go and Rust are not covered |
| Handoff record | `handoff` skill | `handoff-check` only notifies | — |
| Korean and English docs updated together | `AGENTS.md` | — | None |

Separately from this table, the program applies the quote and citation checks and the call budget of `task` on every run. The Claude Code CLI enforces the cost cap of a single call. For a code change, the sandboxes of the CLI and `srt` enforce the folder limits, and the program decides completion.

## Update

```sh
cd /path/to/Ariadne
git pull
npm run setup
node scripts/verify.mjs
node scripts/install.mjs
```

The installed version is recorded in `manifest.json` and in the project `AGENTS.md` marker (`<!-- harness:begin v0.1.0 -->`). Even without `--global-pointer`, `install.mjs` updates the global marker blocks it added earlier and removes files that the new version no longer has. It does not bring back a block you deleted, and it leaves and lists a block you edited. Write your own global rules outside the block. An installation that did not record file hashes cannot recognize edited files. Its first update copies every file that it replaces or removes to `backup/files/` in the prefix and lists the copies. If a copy with other content is already there, it stays, and the new copy goes to a new folder such as `backup/files.2/`. Edits inside a global block are still overwritten there, so move them first. With more than one install prefix, the Codex global block has the same text for each, so an installation cannot tell whose block it is.

Run `adapt-apply.mjs --target <project>` again for each project to move its marker block to the new version. Without `--verify-cmd` it keeps the saved verification command.

### Go back to an earlier version

Before an update, write down the commit (`git rev-parse HEAD`) and [back up](#data-preservation-and-recovery) the memory database and `.parallax`. To go back:

1. Stop the memory service, its worker and the agent sessions that use Ariadne.
2. Return to the commit and build it:

   ```sh
   cd /path/to/Ariadne
   git checkout <commit>
   npm run setup
   node scripts/verify.mjs
   ```

3. If you installed the shared rules, run `node scripts/install.mjs` again. Run `adapt-apply.mjs` again for each project.
4. Check the data. A newer version may have changed its format, and nothing converts it back:

| Data | What an older version does | How to go on |
| --- | --- | --- |
| Memory database | `memory migrate` refuses a newer schema and names both versions | [Restore](../packages/memory/docs/deployment.md#disaster-recovery) the backup from before the update. Memories stored since then are only in the newer database |
| `.parallax/impact.db` | It refuses to write to a newer schema and names both versions | Use the [copy made before the upgrade](../packages/code/docs/operations.md#copy-before-a-schema-upgrade) |
| `task` folder | It refuses records with a newer version number and changes nothing | Finish the task with the newer version, or start a new one |

`git switch main` returns to the current version.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | The command ran, but the result is not a success: a check failed, a task did not complete, a file could not be written |
| `2` | The command was used wrongly or could not start: unknown command or option, missing value, missing build, Node.js too old |
| `128` + signal number | A signal ended the command that was started |

A failed command writes the reason to stderr. These commands differ:

| Command | Difference |
| --- | --- |
| `setup`, `verify` | When `npm` fails, its exit code is passed on. A missing `npm` gives `1` and a Node.js stack trace |
| `code` | `1` also means that `analyze` found affected files. Every error is `2`. See the [code CLI reference](../packages/code/docs/cli-reference.md#exit-codes) |
| `ontology`, `eval`, `skills` | Every error is `2` |
| `context` | Every error is `1`, also a wrong option, but a `--root` that is not a folder gives `2`. An unknown `--budget` is read as `standard` |
| `task` | `1` when the task ended as `blocked`, `stopped` or `stale`. `2` when it was refused |

## Public interface and versions

No version has been released yet. From the first release on, version numbers follow [Semantic Versioning](https://semver.org/). While the major version is 0, any release may contain an incompatible change; the changelog names it and says what to do.

These parts are public:

- the commands and options in `node bin/Ariadne.mjs --help`, and the exit codes above
- the fields of the JSON that `task`, `eval`, `ontology` and `skills` print
- the [commands](../packages/code/docs/cli-reference.md), [MCP tools](../packages/code/docs/mcp.md) and [report format](../packages/code/docs/report-schema.md) of the code analysis
- the [HTTP and MCP contract](../packages/memory/CONTRACTS.md) and the [environment variables](../packages/memory/docs/configuration.md) of the memory service

Everything else can change in any version: the wording of messages, files that are imported from the source, `runtime/`, `contracts/`, and the format of the databases, `.ariadne-task/` and `manifest.json`.

## Remove

| Scope | Command | Result |
| --- | --- | --- |
| Install prefix | `node scripts/uninstall.mjs` | Removes the files recorded in the manifest. Keeps and lists files you edited after install. Strips only the marker blocks `--global-pointer` added and keeps what you wrote outside them. A block you edited stays and is listed. A backup is restored only when everything outside the block is unchanged. An older installation without file hashes also loses edited files |
| Project | `node scripts/adapt-remove.mjs --target /path/to/project` | Removes the marker block, the `@AGENTS.md` line in `CLAUDE.md` and generated files. Keeps edits made after install, and restores a backup only when everything outside the block is unchanged. User files and `.harness/reqs/` stay |

After a project removal, a clean `git status` is the expected result.

## Secrets and records

- Keep secret values only in the project's `.env`, never in the repository or global configuration.
- `.ariadne/private/`, `.harness/handoff/`, `.env` and runtime data are excluded from Git. Ignore rules do not remove secrets that are already committed.
- `.harness/reqs/` and `.harness/decisions.md` may be committed. Handoff records are local only.
- Handoff and vault promotion write only scrubbed text with secret patterns masked.
- The root secret scan uses the default Gitleaks rules. An exception in `.gitleaks.toml` applies only when both the exact file path and the reviewed synthetic value match.

## Data preservation and recovery

- PostgreSQL, Qdrant and backup volumes live outside the source folder. Before using the Compose files, identify the existing Compose project, volumes, database and collection, and pass the confirmed project name with `-p`. A healthy empty database is not evidence that data was transferred.
- `.parallax/impact.db` is not a cache. It contains facts, transactions and branches. Never overwrite an active database with another one.
- Memory backups use `memory backup-create`, `memory backup-verify` and `memory restore-smoke`. See [self-hosted operations](../packages/memory/docs/self-hosted-operations.md) for the procedure.

## Local UI and configuration file concurrency

- The source file preview in the code analysis web UI is disabled. `/source` returns HTTP 410 without opening the path. The UI shows indexed snippets, paths and line numbers; open full files in a local editor.
- Project initialization creates its configuration file exclusively.
- MCP installers lock on the target file, keep ordinary symlinks and permission bits, and reject detected concurrent edits before the atomic replacement. A dangling symlink fails. Atomic replacement changes the inode, so hardlink aliases and platform ACLs are not preserved. A writer that ignores the same lock protocol can race the final check.

## Dependency update PRs

`.github/dependabot.yml` opens weekly update PRs for npm (`packages/memory`, `packages/code`), Go (`runtime/go`), Cargo (`runtime/rust`) and GitHub Actions. You raise the container images of the memory service by hand. Minor and patch updates are grouped into one PR per ecosystem; majors open separately. A PR that touches a pinned contract finishes these steps in the same PR.

- **Every update PR:** the Verify `commit-req-invariant` passes commits that carry `Signed-off-by: dependabot[bot] <support@github.com>` without a `REQ:` line. Do not edit bot commits. Human commits added to the same PR need a `REQ:` line. Verify also reads the latest 20 commits on main, so keep the sign-off line in a squash merge message or add `REQ: none (dependency update)`. Do not use GitHub's Update branch button: it creates a merge commit without a REQ line and fails Verify. For a PR with only bot commits, comment `@dependabot rebase`; for a PR with added human commits, rebase it yourself and push with `--force-with-lease`.
- **Memory npm:** the SHA-256 of `packages/memory/package-lock.json` is part of the provenance in the Memory `http`, `mcp` and `oauth` goldens, so Verify fails. Run the three generators with `--check`; if only the hash line differs, update with `--write`. If other lines changed, Node behavior changed: review the Go implementation and the matching README together. The commands are in `contracts/memory/*-node-v1/README.md`.
- **Go:** when `golang.org/x/text` changes, also update the version URL in `contracts/ontology/unicode-17/license-provenance.json`. First check that the new version's license text matches the recorded hash. A Go test fails when the URL does not match.
- **Images:** an update PR changes only the Dockerfile or the Compose files. Change the same image in `.github/workflows/memory.yml` in that PR, so that CI tests what is shipped. Raise Qdrant together with `@qdrant/js-client-rest`. A new major version of PostgreSQL cannot read the data folder of the old one: [upgrade the data](https://www.postgresql.org/docs/current/upgrading.html) first.
- **Security updates:** vulnerability alerts and security update PRs open only after Dependabot alerts and security updates are enabled in the repository settings. This file only schedules regular version updates.

## Working with several sessions

- Commit before ending a session, and make a WIP commit before hard-to-undo work. Uncommitted changes cannot be recovered from the reflog.
- Before committing, check the repository with `git rev-parse --show-toplevel`.
- When switching between Claude Code and Codex, leave a WIP commit as the boundary; never let both tools share uncommitted state on the same branch.
- To keep several Codex sessions from sharing configuration, set a separate `CODEX_HOME` per session.
- If a worktree needs gitignored files such as `.env`, bring them in with `.worktreeinclude`.
- Keep the number of REQs in progress at or below the number of people who can review the changes.
