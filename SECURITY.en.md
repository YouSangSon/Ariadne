# Security policy

[한국어](SECURITY.md)

## Supported versions

Security fixes go only to `main` and the latest release. The threat model of the memory service is in the [memory security document](packages/memory/docs/security.md), and the principles of code analysis are in the [code package policy](packages/code/SECURITY.md).

## Reporting a vulnerability

Do not describe a vulnerability in a public issue. Open the **Security** tab of the repository and choose **Report a vulnerability** to report it privately. If that button is missing, open an issue that only asks for private contact, without details.

Include:

- The affected version or commit (`node bin/Ariadne.mjs --version`, `git rev-parse HEAD`)
- Steps to reproduce and what an attacker can do
- No real secrets or personal paths: remove or mask them

One person maintains this project, so no response time is guaranteed.

## Known limits

- The `task` sandbox prevents model mistakes and check evasion. It is not a boundary against a malicious repository, and it does not block local services. See [Fix code](docs/operations.en.md#fix-code).
- Agent hooks are early warnings and can be bypassed.
- The Go and Rust code in `runtime/` is experimental and does not allow running user extensions.
