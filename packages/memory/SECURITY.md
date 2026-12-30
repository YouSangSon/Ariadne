> **English** | [한국어](SECURITY.ko.md)

# Security policy

Which versions get security fixes, how to report a vulnerability and what
to expect after a report are in the
[security policy of the whole repository](../../SECURITY.en.md). This page
only says what counts as a vulnerability in Akasha. For the threat model and
in-place controls, see [docs/security.md](docs/security.md).

## Out of scope

The following are **not** considered vulnerabilities for this project:

- Misconfigurations the user could have prevented by following
  [docs/security.md](docs/security.md) (e.g., empty
  `MEMORY_API_TOKENS` with `HOST=0.0.0.0` — the fail-closed gate
  refuses to start).
- Issues in third-party dependencies that we ship via npm — file those
  upstream.
- Denial of service via expensive queries: the project provides
  `RATE_LIMIT_PER_MINUTE` as a control; tune it for your deployment.
- Theoretical attacks requiring physical / privileged access to the
  host: see "Where the boundaries are" in
  [docs/security.md](docs/security.md).

## Scope

In scope:

- HTTP API (`src/interfaces/http/`)
- MCP server (`src/interfaces/mcp/`)
- Tool handlers, use cases, and policies (`src/application/`, `src/domain/`)
- Storage, vector, and embedding adapters (`src/infrastructure/`)
- Migrations (`src/db/migrations/`)
- Bundled `compose.yaml` (default credentials, exposed ports)
- `install.sh` (privilege escalation, command injection in user input)

Out of scope (file with the upstream project):

- Postgres, Qdrant, OpenAI, Node.js core, npm packages
