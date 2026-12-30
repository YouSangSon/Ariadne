# Enterprise readiness

[한국어](enterprise-readiness.md)

What a company should check before it adopts Ariadne, and where Ariadne stands. The criteria come from public standards such as OWASP, OpenSSF, Google SRE, AWS Well-Architected and W3C, and from the documentation of similar products; each row links its source. The evidence is a test or a document in this repository. This is a self-assessment, not a certification.

Last checked: 2026-12-31. There is no release yet, so nothing that needs a release to prove is marked as met.

Security problems that are not fixed are not listed here. See the [security policy](../SECURITY.en.md) for how to report one.

## Summary

| Area | Met | Partly | Owner decides |
| --- | ---: | ---: | ---: |
| Security | 15 | 8 | 2 |
| Recovery | 4 | 2 | 0 |
| Data retention | 7 | 3 | 0 |
| Performance | 3 | 1 | 0 |
| Operations | 11 | 3 | 0 |
| Upgrades | 3 | 2 | 1 |
| Usability | 5 | 1 | 1 |
| Total | 48 | 20 | 4 |

- Met: fixed or already in place, with evidence.
- Partly: some of it works; "What is left" says what does not.
- Owner decides: it needs a decision, such as an image download, a release or a change that affects existing users.

## Security

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| A person reaches only their own memories | [Model Context Protocol, Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) | Met | [user-scope.test.ts](../packages/memory/tests/app/user-scope.test.ts) |  |
| The organization comes from the checked token | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x17-V8-Authorization.md) | Partly | [organization-resolution.ts](../packages/memory/src/interfaces/http/middleware/organization-resolution.ts)<br>[server.test.ts](../packages/memory/tests/app/server.test.ts)<br>[configuration.md](../packages/memory/docs/configuration.md) | Without an organization claim in the JWT, the request names the organization. With more than one organization the identity provider must always send the claim. The owner decides whether to refuse by default. |
| Access tokens are fully checked | [RFC 9068, JSON Web Token (JWT) Profile for OAuth 2.0 Access Tokens](https://www.rfc-editor.org/rfc/rfc9068.html) | Met | [oauth-token-auth.test.ts](../packages/memory/tests/app/oauth-token-auth.test.ts) |  |
| Clients get only the rights a tool needs | [Model Context Protocol, Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) | Partly | [mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts)<br>[audit-trail.test.ts](../packages/memory/tests/app/audit-trail.test.ts) | The owner decides whether the sign-in hint names the read scope only. |
| A refused client learns where to sign in | [RFC 9728, OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728.html) | Met | [oauth-protected-resource.test.ts](../packages/memory/tests/app/oauth-protected-resource.test.ts)<br>[mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts) |  |
| No built-in passwords or tokens | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x22-V13-Configuration.md) | Met | [compose-config.test.ts](../packages/memory/tests/scripts/compose-config.test.ts) |  |
| Fixed tokens are strong and easy to replace | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x16-V7-Session-Management.md) | Met | [configuration.md](../packages/memory/docs/configuration.md)<br>[service-config.test.ts](../packages/memory/tests/config/service-config.test.ts) |  |
| Secrets are not stored or sent out | [OWASP Top 10 for LLM Applications](https://github.com/GenAI-Security-Project/GenAI-LLM-Top10/blob/main/2026/final/LLM02_SensitiveInformationDisclosure.md) | Met | [secret-scrub.test.ts](../packages/memory/tests/store/secret-scrub.test.ts)<br>[security.test.ts](../packages/code/tests/security.test.ts) |  |
| Stored text is treated as data, not orders | [OWASP Top 10 for LLM Applications](https://github.com/GenAI-Security-Project/GenAI-LLM-Top10/blob/main/2026/final/LLM01_PromptInjection.md) | Met | [tool-registry.test.ts](../packages/memory/tests/mcp/tool-registry.test.ts)<br>[mcp.test.ts](../packages/code/tests/mcp.test.ts) |  |
| Suspicious memories can be traced and set aside | [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/wp-content/uploads/2026/11/OWASP-Top-10-for-Agentic-Applications-2026-12.6-1-1.pdf) | Partly | [audit-metadata.ts](../packages/memory/src/application/tools/audit-metadata.ts) | Show the suspicion flag in lists and on the admin page. |
| Tools that change data say so and need rights | [Model Context Protocol specification, Schema Reference](https://modelcontextprotocol.io/specification/2026-07-28/schema) | Met | [server.test.ts](../packages/memory/tests/mcp/server.test.ts) |  |
| Model code runs in a sandbox and a person applies it | [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/wp-content/uploads/2026/11/OWASP-Top-10-for-Agentic-Applications-2026-12.6-1-1.pdf) | Partly | [change-task.test.mjs](../tests/change-task.test.mjs) | The test with the real sandbox runs only where `srt` is installed. CI skips it. |
| The audit log names callers and cannot be rewritten | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md) | Met | [audit-trail.test.ts](../packages/memory/tests/app/audit-trail.test.ts)<br>[security.md](../packages/memory/docs/security.md) | The operator must create the documented database user to make the log unchangeable. |
| Requests from foreign web pages are refused | [Model Context Protocol specification, Streamable HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) | Met | [request-source.test.ts](../packages/memory/tests/app/request-source.test.ts)<br>[admin-memory-page.test.ts](../packages/memory/tests/app/admin-memory-page.test.ts) |  |
| Input size and call rate are limited | [OWASP API Security Top 10](https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/) | Partly | [middleware](../packages/memory/src/interfaces/http/middleware)<br>[configuration.md](../packages/memory/docs/configuration.md) | The owner decides the default call limit and the largest size of one memory. |
| Remote connections are encrypted | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x21-V12-Secure-Communication.md) | Partly | [service-config.test.ts](../packages/memory/tests/config/service-config.test.ts) | An unencrypted remote connection gets a warning and is not refused. |
| Errors do not reveal internals | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md) | Met | [tool-errors.test.ts](../packages/memory/tests/app/tool-errors.test.ts) |  |
| Local servers stay local and inside the project | [Model Context Protocol, Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) | Met | [README.md](../packages/code/README.md)<br>[ui.test.ts](../packages/code/tests/ui.test.ts) | The local UI has no login. The README says not to run it on a shared computer. |
| Containers run with few rights and fixed limits | [OWASP Docker Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html) | Partly | [compose-config.test.ts](../packages/memory/tests/scripts/compose-config.test.ts) | The read-only container has not been started and checked yet. |
| Everything downloaded is fixed to exact content | [OpenSSF Scorecard, checks documentation](https://github.com/ossf/scorecard/blob/main/docs/checks.md) | Partly | [action.yml](../packages/code/action.yml)<br>[install.sh](../packages/memory/install.sh) | Pin images by digest. This needs image downloads, so the owner must approve. |
| No shipped part has an old, known security hole | [OpenSSF Best Practices badge criteria, passing level](https://www.bestpractices.dev/en/criteria/0) | Owner decides | [security.yml](../.github/workflows/security.yml) | CI checks the npm packages. The owner decides when to raise the versions of the container images. |
| One consistent way to report a security problem | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | Met | [SECURITY.en.md](../SECURITY.en.md) | The owner sets a response time. None is promised now. |
| The main branch and the build system are protected | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | Met | [verify.yml](../.github/workflows/verify.yml)<br>[security.yml](../.github/workflows/security.yml) | Changes reach main only through a pull request with nine required checks, also for administrators. Force pushes and deletion are blocked (read from the GitHub settings on 2026-12-30). |
| Users can check that a release was not swapped | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | Owner decides |  | Turn on immutable releases and attach an SBOM with the first release. |
| Paid model calls have cost and time limits | [OWASP Top 10 for LLM Applications](https://github.com/GenAI-Security-Project/GenAI-LLM-Top10/blob/main/2026/final/LLM06_UnboundedConsumption.md) | Met | [report-task.test.mjs](../tests/report-task.test.mjs) |  |

## Recovery

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| Docs say how much data a failure can lose and how long recovery takes | [AWS Well-Architected Framework, Reliability pillar (REL13-BP01)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel13-bp01.html) | Met | [operations.md](../packages/memory/docs/operations.md) |  |
| A scheduled restore test proves that the newest backup is complete | [Google SRE Book, chapter 26 (Data Integrity)](https://sre.google/sre-book/data-integrity/) | Partly | [restore-smoke.test.ts](../packages/memory/tests/scripts/restore-smoke.test.ts)<br>[run-backup-restore.sh](../packages/memory/tests/eval/run-backup-restore.sh) | The changed scheduled drill has not run in CI yet. |
| Backups do not leave full copies behind on the vector server | [Qdrant documentation, Snapshots](https://qdrant.tech/documentation/snapshots/) | Met | [backup-manifest.test.ts](../packages/memory/tests/scripts/backup-manifest.test.ts) |  |
| Backup copies are encrypted and cannot be deleted from the service host | [AWS Well-Architected Framework, Reliability pillar (REL09-BP05)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel09-bp05.html) | Met | [backup-encryption.test.ts](../packages/memory/tests/scripts/backup-encryption.test.ts)<br>[deployment.md](../packages/memory/docs/deployment.md) |  |
| There is a written and rehearsed way back to the previous version | [GitLab Docs, Roll back to earlier GitLab versions](https://docs.gitlab.com/update/package/downgrade/) | Partly | [operations.en.md](operations.en.md)<br>[operations.md](../packages/memory/docs/operations.md) | A rehearsal with the previous release needs a first release. |
| A wrong edit to a memory can be undone | [Claude Platform documentation, Using agent memory](https://platform.claude.com/docs/en/managed-agents/memory) | Met | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts)<br>[operations.md](../packages/memory/docs/operations.md) | Tags are not restored. |

## Data retention

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| A command finds and repairs differences between the database and the vector store | [Google SRE Book, chapter 26 (Data Integrity)](https://sre.google/sre-book/data-integrity/) | Met | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts) |  |
| Sending the same save twice does not create two memories | [AWS Well-Architected Framework, Reliability pillar (REL04-BP04)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel04-bp04.html) | Met | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) |  |
| One command erases a person's or organization's data everywhere, also after a restore | [EDPB, 2025 Coordinated Enforcement Action: right to erasure](https://www.edpb.europa.eu/system/files/documents/2026-02/edpb_cef-report_2025_right-to-erasure_en.pdf) | Partly | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) | Restoring an old backup brings erased memories back, so the erasure must be run again. |
| Old rows are deleted after a period the operator sets | [Regulation (EU) 2016/679 (GDPR), Article 5(1)(e)](http://publications.europa.eu/resource/celex/32016R0679) | Partly | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts) | The command exists, and the operator schedules it. The owner sets how long audit records stay. |
| The data of one person or organization can be exported | [Regulation (EU) 2016/679 (GDPR), Articles 15 and 20](http://publications.europa.eu/resource/celex/32016R0679) | Partly | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts) | There is no command that reads an export back in. |
| The doctor command reports a damaged local database | [SQLite documentation, PRAGMA statements](https://www.sqlite.org/pragma.html) | Met | [doctor.test.ts](../packages/code/tests/doctor.test.ts) |  |
| An older build refuses a database that a newer build upgraded | [Gitea source code, database migration runner, v28.5.0](https://raw.githubusercontent.com/go-gitea/gitea/v28.5.0/modelmigration/migrations.go) | Met | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts)<br>[doctor.test.ts](../packages/code/tests/doctor.test.ts)<br>[report-task.test.mjs](../tests/report-task.test.mjs) |  |
| Released schema steps are never edited | [Flyway Documentation, Versioned migrations](https://documentation.red-gate.com/fd/versioned-migrations-273973333.html) | Met | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| Changing the database image cannot silently hide data | [PostgreSQL documentation, ALTER COLLATION](https://www.postgresql.org/docs/current/sql-altercollation.html) | Met | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| Cleanup keeps new, unrated and long-term memories | [Zep documentation, Context retention](https://help.getzep.com/v4/context-retention) | Met | [compact-memory.test.ts](../packages/memory/tests/compact/compact-memory.test.ts) |  |

## Performance

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| A slow vector store or embedding service cannot block reads | [AWS Well-Architected Framework, Reliability pillar (REL05-BP05)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel05-bp05.html) | Met | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) |  |
| The server refuses extra requests quickly when overloaded | [Google SRE Book, chapter 22 (Addressing Cascading Failures)](https://sre.google/sre-book/addressing-cascading-failures/) | Met | [tool-errors.test.ts](../packages/memory/tests/app/tool-errors.test.ts) |  |
| A repeatable load test shows speed and search quality at large size | [Mem0 paper: Building Production-Ready AI Agents with Scalable Long-Term Memory](https://arxiv.org/html/2504.19413v1) | Partly | [eval](../packages/memory/tests/eval) | There is no result for speed and recall together at 100,000 memories. |
| Text checks must not block the server | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x24-V15-Secure-Coding-and-Architecture.md) | Met | [entity-extraction.test.ts](../packages/memory/tests/entities/entity-extraction.test.ts)<br>[lexical-score.test.ts](../packages/memory/tests/search/lexical-score.test.ts) |  |

## Operations

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| Saving and searching keep working while the vector store or embeddings are down | [AWS Well-Architected Framework, Reliability pillar (REL05-BP01)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel05-bp01.html) | Met | [canonical-recovery.test.ts](../packages/memory/tests/store/canonical-recovery.test.ts)<br>[compose-config.test.ts](../packages/memory/tests/scripts/compose-config.test.ts) |  |
| Database sessions have time limits that the operator can change | [PostgreSQL 19 documentation](https://www.postgresql.org/docs/current/runtime-config-client.html) | Met | [connection.test.ts](../packages/memory/tests/db/connection.test.ts) |  |
| Metrics show how slow requests and each dependency are | [OpenTelemetry semantic conventions, HTTP and database client metrics](https://opentelemetry.io/docs/specs/semconv/http/http-metrics/) | Met | [metrics.test.ts](../packages/memory/tests/app/metrics.test.ts)<br>[memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) | A separate worker process has no metrics endpoint. |
| Ready-made service targets and alert rules are included | [Google SRE Workbook, chapter 5 (Alerting on SLOs)](https://sre.google/workbook/alerting-on-slos/) | Partly | [prometheus-alerts.example.yml](../packages/memory/docs/prometheus-alerts.example.yml)<br>[operations-docs.test.ts](../packages/memory/tests/scripts/operations-docs.test.ts) | Not checked with `promtool`. The operator sets the service targets. |
| Stuck background jobs are visible and can be put back in the queue | [AWS Well-Architected Framework, Reliability pillar (REL05-BP04)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel05-bp04.html) | Met | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts)<br>[metrics.test.ts](../packages/memory/tests/app/metrics.test.ts) |  |
| Health checks answer quickly and name the failed dependency | [Kubernetes documentation, Liveness, Readiness, and Startup Probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/) | Met | [check-dependencies.test.ts](../packages/memory/tests/health/check-dependencies.test.ts)<br>[readyz-schema.integration.test.ts](../packages/memory/tests/app/readyz-schema.integration.test.ts) |  |
| Restarts finish running work and lose no confirmed save | [Kubernetes documentation, Termination of Pods](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/) | Met | [sweeper-loop.test.ts](../packages/memory/tests/compact/sweeper-loop.test.ts)<br>[ingest-sweeper-loop.test.ts](../packages/memory/tests/compact/ingest-sweeper-loop.test.ts) |  |
| Docs list every log event, what is never logged and how long to keep logs | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md) | Met | [operations-docs.test.ts](../packages/memory/tests/scripts/operations-docs.test.ts) |  |
| The server can run without the right to change the schema | [Keycloak Upgrading Guide, 26.8.4](https://www.keycloak.org/docs/latest/upgrading/index.html) | Met | [security.md](../packages/memory/docs/security.md)<br>[migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| Audit records can be filtered and sent to a company log system | [OpenHands Enterprise documentation, Audit Log (Beta)](https://docs.openhands.dev/enterprise/audit-log.md) | Met | [operations.md](../packages/memory/docs/operations.md)<br>[memory-repository.test.ts](../packages/memory/tests/store/memory-repository.test.ts) |  |
| The docs list outside hosts, and a company proxy works | [Claude Code documentation, Enterprise network configuration](https://code.claude.com/docs/en/network-config.md) | Met | [operations.en.md](operations.en.md)<br>[report-task.test.mjs](../tests/report-task.test.mjs) |  |
| A CI check explains missing history and how to roll it out | [Microsoft Learn, Use Test Impact Analysis (Azure Pipelines)](https://learn.microsoft.com/en-us/azure/devops/pipelines/test/test-impact-analysis?view=azure-devops) | Met | [ci-log.test.ts](../packages/code/tests/ci-log.test.ts) |  |
| One statement of what is supported and until when | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | Partly | [SECURITY.en.md](../SECURITY.en.md) | The owner sets a support period. None is promised now. |
| One version number that every part reports | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | Partly | [cli-help.test.ts](../packages/code/tests/cli-help.test.ts)<br>[mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts) | The packages have different version numbers. The first release aligns them. |

## Upgrades

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| A schema upgrade does not block everyone while it waits | [PostgreSQL 19 Documentation, Client Connection Defaults](https://www.postgresql.org/docs/current/runtime-config-client.html) | Met | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| Upgrades are tested on data that older versions wrote | [OpenSSF Best Practices badge criteria, silver level](https://www.bestpractices.dev/en/criteria/1) | Partly | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) | A test with a real dump of the previous release needs a first release. |
| There is a written way to upgrade the vector database | [Qdrant Documentation, Upgrades](https://qdrant.tech/documentation/upgrades/) | Partly | [operations.md](../packages/memory/docs/operations.md) | A rehearsal with a newer Qdrant needs an image download. |
| Shipped runtimes stay supported and tested | [Node.js Release Working Group, release schedule](https://github.com/nodejs/Release) | Owner decides | [.tool-versions](../.tool-versions) | Moving the container to Node 24 needs an image download. |
| New versions only add to the schema, or say so first | [GitLab Docs, Avoiding downtime in migrations](https://docs.gitlab.com/development/database/avoiding_downtime_in_migrations/) | Met | [CONTRIBUTING.md](../packages/memory/CONTRIBUTING.md)<br>[operations.md](../packages/memory/docs/operations.md) | An upgrade stops the service. An upgrade without downtime is not supported. |
| The supported MCP version is stated and tested | [Model Context Protocol specification, Streamable HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) | Met | [README.md](../packages/memory/README.md)<br>[mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts)<br>[mcp.test.ts](../packages/code/tests/mcp.test.ts) | MCP 2026-07-28 is not supported yet. Its clients fall back to the older handshake. |

## Usability

| Criterion | Source | Status | Evidence | What is left |
| --- | --- | --- | --- | --- |
| Asking for help never starts work | [Command Line Interface Guidelines](https://clig.dev/) | Met | [cli-help.test.ts](../packages/code/tests/cli-help.test.ts)<br>[cli-operators.test.ts](../packages/memory/tests/cli-operators.test.ts) |  |
| Commands fail with a clear message and a documented exit code | [GitHub documentation, CodeQL CLI exit codes](https://docs.github.com/en/code-security/reference/code-scanning/codeql/codeql-cli/exit-codes) | Met | [operations.en.md](operations.en.md)<br>[product-cli.test.mjs](../tests/product-cli.test.mjs) |  |
| Every error has a stable code and a request number | [Claude API documentation, Errors](https://platform.claude.com/docs/en/api/errors) | Met | [tool-errors.test.ts](../packages/memory/tests/app/tool-errors.test.ts)<br>[api-reference.md](../packages/memory/docs/api-reference.md) |  |
| The web pages are readable and work with a screen reader | [W3C, Web Content Accessibility Guidelines (WCAG) 2.2](https://www.w3.org/TR/WCAG22/) | Partly | [ui.test.ts](../packages/code/tests/ui.test.ts) | No one has tried it with a screen reader. |
| Users know which interfaces are stable and what changed | [Semantic Versioning Specification, 2.0.0](https://semver.org/spec/v2.0.0.html) | Met | [operations.en.md](operations.en.md)<br>[CHANGELOG.en.md](../CHANGELOG.en.md) |  |
| Common admin jobs have step-by-step pages | [Diátaxis, How-to guides](https://diataxis.fr/how-to-guides/) | Met | [operations.md](../packages/memory/docs/operations.md)<br>[deployment.md](../packages/memory/docs/deployment.md)<br>[configuration.md](../packages/memory/docs/configuration.md) |  |
| Unknown fields and options are refused, not ignored | [Kubernetes documentation, API concepts (field validation)](https://kubernetes.io/docs/reference/using-api/api-concepts/) | Owner decides |  | Existing clients could stop working, so the owner decides. |
