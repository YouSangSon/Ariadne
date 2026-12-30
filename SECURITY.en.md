# Security policy

[한국어](SECURITY.md)

## Supported versions

This policy covers the whole repository, including `packages/memory` and `packages/code`.

No version has been released yet. The numbers in the `package.json` files are not releases. Until the first release, security fixes go only to the latest commit on `main`. After it, they go to `main` and the latest release. No end date or minimum support period is promised.

| Part | Versions that are tested | When its maker stops fixing it |
| --- | --- | --- |
| Node.js | [`.tool-versions`](.tool-versions); for the memory service also the version in its [CI](.github/workflows/memory.yml) and [image](packages/memory/docker/app.Dockerfile) | [Node.js release schedule](https://github.com/nodejs/Release#release-schedule) |
| PostgreSQL and pgvector | The images in the memory [CI](.github/workflows/memory.yml) | [PostgreSQL versioning policy](https://www.postgresql.org/support/versioning/) |
| Qdrant | The image in the memory [CI](.github/workflows/memory.yml) | [Qdrant releases](https://github.com/qdrant/qdrant/releases) |

The threat model of the memory service is in the [memory security document](packages/memory/docs/security.md), and the principles of code analysis are in the [code package policy](packages/code/SECURITY.md).

## Reporting a vulnerability

Do not describe a vulnerability in a public issue. Open the **Security** tab of the repository and choose **Report a vulnerability** to report it privately. If that button is missing, open an issue that only asks for private contact, without details.

Include:

- The affected version or commit (`node bin/Ariadne.mjs --version`, `git rev-parse HEAD`)
- Steps to reproduce and what an attacker can do
- No real secrets or personal paths: remove or mask them

One person maintains this project, so no response time is guaranteed.

A fix is described in the changelog and, for a reported vulnerability, in a [GitHub security advisory](https://github.com/YouSangSon/Ariadne/security/advisories). You are named there only if you agree.

## If the maintainer stops

- One person maintains the project and is the only one with write access to the GitHub repository. No successor is named.
- If the work stops, nobody else can publish a fix here. If you depend on Ariadne, be ready to continue in a fork. The [Apache License 2.0](LICENSE) allows it.
- `npm run setup` installs and builds everything from a checkout, and `npm run verify` runs the full checks. Neither needs an account or a key of the maintainer.

## Known limits

- The `task` sandbox prevents model mistakes and check evasion. It is not a boundary against a malicious repository, and it does not block local services. See [Fix code](docs/operations.en.md#fix-code).
- Agent hooks are early warnings and can be bypassed.
- The Go and Rust code in `runtime/` is experimental and does not allow running user extensions.
