# Security Policy

**English** · [한국어](SECURITY.ko.md)

Parallax reads and analyzes local repositories, so security issues take priority over ordinary bugs.

## Supported versions

Security fixes go to the `main` branch of [Ariadne](https://github.com/YouSangSon/Ariadne). Parallax has no separate release line.

## Reporting a vulnerability

Report privately through a GitHub security advisory on the Ariadne repository: open the **Security** tab and choose **Report a vulnerability**. Do not post real secrets, private repository paths, or exploit payloads in public issues.

Examples of security-sensitive issues:

- Path traversal that reads files outside the repository root
- A symlink that escapes the repository root
- An MCP write capability exposed unintentionally
- Secrets that bypass redaction and appear in reports or MCP output
- Raw secrets stored in the database or reports under `.parallax/`

## Security principles

- MCP does not write source files or external systems. Repository-local writes inside `.parallax/`, such as memory facts, branch lifecycle, reflection and repair, and context telemetry, happen only through tools designated for them.
- Tool responses return impact reports and context packs in compact form. Large payloads are read on demand as resources.
- Parallax does not run project commands. Verification actions are recommendations.
- Every file input passes a realpath containment check.
- Evidence is redacted before it is stored or printed.
- The docs linter blocks local machine paths and secret-like content.

## Guardrails

Agent-memory platforms have shipped vulnerabilities such as viewer XSS, installer RCE, default HTTP binds, unauthenticated mesh endpoints, export path traversal, and redaction gaps. Parallax keeps these guardrails against the same classes of bugs:

- The default entry points are the CLI and MCP over stdio. HTTP servers, stream servers, WebSockets, proxies, and background daemons are not added to the core implicitly.
- Documentation and automation do not use `curl | sh` installers.
- The local UI starts only when you run `parallax ui` and binds to `127.0.0.1` by default. UI changes must keep text rendering escaped, add no inline event handlers, and never display raw secrets.
- Any external export or write feature needs realpath/lstat-based containment and symlink escape tests; a lexical path check is not enough.
- An exact surface test pins the MCP `tools/list`. Calling a tool that is not on the list through `tools/call` must fail.
- Automatic hook capture and context injection are not default features. A future hook adapter must be opt-in, with bounded payloads, fire-and-forget telemetry, and short timeouts.
