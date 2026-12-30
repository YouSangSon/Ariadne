# 엔터프라이즈 준비 상태

[English](enterprise-readiness.en.md)

기업이 Ariadne를 도입하기 전에 확인할 기준과 지금 상태를 적는다. 기준은 OWASP, OpenSSF, Google SRE, AWS Well-Architected, W3C 같은 공개 기준과 같은 분야 제품의 문서에서 골랐고, 표의 출처에 링크했다. 증거는 이 저장소의 시험이나 문서다. 이 표는 직접 점검한 결과이며 외부 인증이 아니다.

마지막 점검: 2026-12-31. 아직 출시한 버전이 없어, 출시본이 있어야 확인할 수 있는 항목은 충족으로 적지 않았다.

고치지 않은 보안 문제는 여기에 적지 않는다. 알리는 방법은 [보안 정책](../SECURITY.md)에 있다.

## 요약

| 영역 | 충족 | 일부 | 소유자 결정 |
| --- | ---: | ---: | ---: |
| 보안 | 15 | 8 | 2 |
| 장애 복구 | 4 | 2 | 0 |
| 데이터 보존 | 7 | 3 | 0 |
| 성능 | 3 | 1 | 0 |
| 운영 | 11 | 3 | 0 |
| 업그레이드 | 3 | 2 | 1 |
| 사용성 | 5 | 1 | 1 |
| 합계 | 48 | 20 | 4 |

- 충족: 고쳤거나 이미 되어 있고, 증거가 있다.
- 일부: 되는 부분이 있지만 "남은 것"이 있다.
- 소유자 결정: 이미지 내려받기, 출시, 기존 사용자에게 영향이 있는 변경처럼 소유자가 정해야 진행한다.

## 보안

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 사용자는 자기 메모리에만 접근한다 | [Model Context Protocol, Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) | 충족 | [user-scope.test.ts](../packages/memory/tests/app/user-scope.test.ts) |  |
| 조직은 검증된 토큰에서 정해진다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x17-V8-Authorization.md) | 일부 | [organization-resolution.ts](../packages/memory/src/interfaces/http/middleware/organization-resolution.ts)<br>[server.test.ts](../packages/memory/tests/app/server.test.ts)<br>[configuration.ko.md](../packages/memory/docs/configuration.ko.md) | JWT에 조직 claim이 없으면 요청이 조직을 고른다. 조직이 둘 이상이면 identity provider가 claim을 항상 보내야 한다. 거절을 기본값으로 할지는 소유자가 정한다. |
| 접근 토큰의 필수 항목을 모두 검사한다 | [RFC 9068, JSON Web Token (JWT) Profile for OAuth 2.0 Access Tokens](https://www.rfc-editor.org/rfc/rfc9068.html) | 충족 | [oauth-token-auth.test.ts](../packages/memory/tests/app/oauth-token-auth.test.ts) |  |
| 도구에 필요한 권한만 요구한다 | [Model Context Protocol, Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) | 일부 | [mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts)<br>[audit-trail.test.ts](../packages/memory/tests/app/audit-trail.test.ts) | 로그인 안내에 읽기 권한만 적을지는 소유자가 정한다. |
| 거절된 클라이언트에 로그인 방법을 알린다 | [RFC 9728, OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728.html) | 충족 | [oauth-protected-resource.test.ts](../packages/memory/tests/app/oauth-protected-resource.test.ts)<br>[mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts) |  |
| 기본 비밀번호와 토큰이 없다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x22-V13-Configuration.md) | 충족 | [compose-config.test.ts](../packages/memory/tests/scripts/compose-config.test.ts) |  |
| 고정 토큰은 충분히 길고 교체하기 쉽다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x16-V7-Session-Management.md) | 충족 | [configuration.ko.md](../packages/memory/docs/configuration.ko.md)<br>[service-config.test.ts](../packages/memory/tests/config/service-config.test.ts) |  |
| 비밀 값을 저장하거나 밖으로 보내지 않는다 | [OWASP Top 10 for LLM Applications](https://github.com/GenAI-Security-Project/GenAI-LLM-Top10/blob/main/2026/final/LLM02_SensitiveInformationDisclosure.md) | 충족 | [secret-scrub.test.ts](../packages/memory/tests/store/secret-scrub.test.ts)<br>[security.test.ts](../packages/code/tests/security.test.ts) |  |
| 저장된 글을 지시가 아닌 자료로 다룬다 | [OWASP Top 10 for LLM Applications](https://github.com/GenAI-Security-Project/GenAI-LLM-Top10/blob/main/2026/final/LLM01_PromptInjection.md) | 충족 | [tool-registry.test.ts](../packages/memory/tests/mcp/tool-registry.test.ts)<br>[mcp.test.ts](../packages/code/tests/mcp.test.ts) |  |
| 의심스러운 메모리를 추적하고 격리한다 | [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/wp-content/uploads/2026/11/OWASP-Top-10-for-Agentic-Applications-2026-12.6-1-1.pdf) | 일부 | [audit-metadata.ts](../packages/memory/src/application/tools/audit-metadata.ts) | 목록과 관리 화면에 의심 표시를 넣는다. |
| 데이터를 바꾸는 도구는 표시하고 권한을 요구한다 | [Model Context Protocol specification, Schema Reference](https://modelcontextprotocol.io/specification/2026-07-28/schema) | 충족 | [server.test.ts](../packages/memory/tests/mcp/server.test.ts) |  |
| 모델 코드는 격리해 실행하고 사람이 적용한다 | [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/wp-content/uploads/2026/11/OWASP-Top-10-for-Agentic-Applications-2026-12.6-1-1.pdf) | 일부 | [change-task.test.mjs](../tests/change-task.test.mjs) | 실제 샌드박스 시험은 `srt`가 있는 컴퓨터에서만 돈다. CI에서는 건너뛴다. |
| 감사 기록에 호출자가 남고 변조를 막는다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md) | 충족 | [audit-trail.test.ts](../packages/memory/tests/app/audit-trail.test.ts)<br>[security.ko.md](../packages/memory/docs/security.ko.md) | 감사 기록을 고칠 수 없게 하려면 운영자가 문서의 데이터베이스 사용자를 만들어야 한다. |
| 다른 웹 페이지에서 온 요청을 거절한다 | [Model Context Protocol specification, Streamable HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) | 충족 | [request-source.test.ts](../packages/memory/tests/app/request-source.test.ts)<br>[admin-memory-page.test.ts](../packages/memory/tests/app/admin-memory-page.test.ts) |  |
| 입력 크기와 호출 빈도를 제한한다 | [OWASP API Security Top 10](https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/) | 일부 | [middleware](../packages/memory/src/interfaces/http/middleware)<br>[configuration.ko.md](../packages/memory/docs/configuration.ko.md) | 기본 호출 한도와 기억 하나의 최대 크기는 소유자가 정한다. |
| 원격 연결을 암호화한다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x21-V12-Secure-Communication.md) | 일부 | [service-config.test.ts](../packages/memory/tests/config/service-config.test.ts) | 암호화하지 않은 원격 연결은 경고만 하고 막지 않는다. |
| 오류 응답에 내부 정보를 드러내지 않는다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md) | 충족 | [tool-errors.test.ts](../packages/memory/tests/app/tool-errors.test.ts) |  |
| 로컬 서버는 내 컴퓨터와 프로젝트 안에 머문다 | [Model Context Protocol, Security Best Practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) | 충족 | [README.ko.md](../packages/code/README.ko.md)<br>[ui.test.ts](../packages/code/tests/ui.test.ts) | 로컬 UI에는 로그인이 없다. 함께 쓰는 컴퓨터에서 켜지 말라고 적었다. |
| 컨테이너의 권한과 자원을 제한한다 | [OWASP Docker Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html) | 일부 | [compose-config.test.ts](../packages/memory/tests/scripts/compose-config.test.ts) | 읽기 전용 컨테이너를 실제로 띄워 확인하지 않았다. |
| 내려받는 모든 것이 정확한 내용으로 고정돼 있다 | [OpenSSF Scorecard, checks documentation](https://github.com/ossf/scorecard/blob/main/docs/checks.md) | 일부 | [action.yml](../packages/code/action.yml)<br>[install.sh](../packages/memory/install.sh) | 이미지를 digest로 고정한다. 이미지를 새로 내려받아야 해서 소유자 승인이 필요하다. |
| 오래전에 알려진 보안 구멍이 있는 부품을 배포하지 않는다 | [OpenSSF Best Practices badge criteria, passing level](https://www.bestpractices.dev/en/criteria/0) | 소유자 결정 | [security.yml](../.github/workflows/security.yml) | CI가 npm 패키지를 검사한다. 컨테이너 이미지의 버전을 언제 올릴지는 소유자가 정한다. |
| 보안 문제를 알리는 방법과 약속이 하나로 통일돼 있다 | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | 충족 | [SECURITY.md](../SECURITY.md) | 응답 기한은 소유자가 정한다. 지금은 약속하지 않는다. |
| 기본 브랜치와 자동 검사 환경이 보호돼 있다 | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | 충족 | [verify.yml](../.github/workflows/verify.yml)<br>[security.yml](../.github/workflows/security.yml) | main에는 PR로만 합치고 필수 검사 9개를 통과해야 한다. 관리자도 예외가 없고 강제 push와 삭제는 막혀 있다(2026-12-30에 GitHub 설정에서 확인). |
| 사용자가 릴리스가 바뀌지 않았는지 확인할 수 있다 | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | 소유자 결정 |  | 첫 출시와 함께 변경 불가 릴리스와 SBOM을 켠다. |
| 유료 모델 호출의 비용과 시간을 제한한다 | [OWASP Top 10 for LLM Applications](https://github.com/GenAI-Security-Project/GenAI-LLM-Top10/blob/main/2026/final/LLM06_UnboundedConsumption.md) | 충족 | [report-task.test.mjs](../tests/report-task.test.mjs) |  |

## 장애 복구

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 장애 때 잃을 수 있는 데이터와 복구 시간을 문서에 적는다 | [AWS Well-Architected Framework, Reliability pillar (REL13-BP01)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel13-bp01.html) | 충족 | [operations.ko.md](../packages/memory/docs/operations.ko.md) |  |
| 정기 복원 시험으로 최신 백업이 온전한지 확인한다 | [Google SRE Book, chapter 26 (Data Integrity)](https://sre.google/sre-book/data-integrity/) | 일부 | [restore-smoke.test.ts](../packages/memory/tests/scripts/restore-smoke.test.ts)<br>[run-backup-restore.sh](../packages/memory/tests/eval/run-backup-restore.sh) | 바뀐 정기 훈련은 CI에서 아직 돌지 않았다. |
| 백업이 벡터 서버에 전체 사본을 남기지 않는다 | [Qdrant documentation, Snapshots](https://qdrant.tech/documentation/snapshots/) | 충족 | [backup-manifest.test.ts](../packages/memory/tests/scripts/backup-manifest.test.ts) |  |
| 백업 사본을 암호화하고 서비스 서버가 지우지 못하게 한다 | [AWS Well-Architected Framework, Reliability pillar (REL09-BP05)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel09-bp05.html) | 충족 | [backup-encryption.test.ts](../packages/memory/tests/scripts/backup-encryption.test.ts)<br>[deployment.ko.md](../packages/memory/docs/deployment.ko.md) |  |
| 이전 버전으로 돌아가는 방법이 적혀 있고 연습돼 있다 | [GitLab Docs, Roll back to earlier GitLab versions](https://docs.gitlab.com/update/package/downgrade/) | 일부 | [operations.md](operations.md)<br>[operations.ko.md](../packages/memory/docs/operations.ko.md) | 이전 출시 버전으로 되돌리는 연습은 첫 출시 뒤에 할 수 있다. |
| 잘못 고친 기억을 되돌릴 수 있다 | [Claude Platform documentation, Using agent memory](https://platform.claude.com/docs/en/managed-agents/memory) | 충족 | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts)<br>[operations.ko.md](../packages/memory/docs/operations.ko.md) | 태그는 되돌리지 않는다. |

## 데이터 보존

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 데이터베이스와 벡터 저장소의 차이를 찾아 고치는 명령이 있다 | [Google SRE Book, chapter 26 (Data Integrity)](https://sre.google/sre-book/data-integrity/) | 충족 | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts) |  |
| 같은 저장을 두 번 보내도 기억이 두 개 생기지 않는다 | [AWS Well-Architected Framework, Reliability pillar (REL04-BP04)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel04-bp04.html) | 충족 | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) |  |
| 한 명령으로 개인이나 조직의 데이터를 모두 지우고 복원 뒤에도 다시 지운다 | [EDPB, 2025 Coordinated Enforcement Action: right to erasure](https://www.edpb.europa.eu/system/files/documents/2026-02/edpb_cef-report_2025_right-to-erasure_en.pdf) | 일부 | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) | 옛 백업을 복원하면 지운 기억이 돌아오므로 지우기를 다시 실행해야 한다. |
| 운영자가 정한 기간이 지난 데이터를 자동으로 지운다 | [Regulation (EU) 2016/679 (GDPR), Article 5(1)(e)](http://publications.europa.eu/resource/celex/32016R0679) | 일부 | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts) | 명령은 있지만 예약 실행은 운영자가 한다. 감사 기록의 보존 기간은 소유자가 정한다. |
| 개인 한 명이나 조직 하나의 데이터를 내보낼 수 있다 | [Regulation (EU) 2016/679 (GDPR), Articles 15 and 20](http://publications.europa.eu/resource/celex/32016R0679) | 일부 | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts) | 내보낸 파일을 다시 불러오는 명령은 없다. |
| doctor 명령이 손상된 로컬 데이터베이스를 알려 준다 | [SQLite documentation, PRAGMA statements](https://www.sqlite.org/pragma.html) | 충족 | [doctor.test.ts](../packages/code/tests/doctor.test.ts) |  |
| 옛 버전은 새 버전이 바꾼 데이터베이스를 건드리지 않는다 | [Gitea source code, database migration runner, v28.5.0](https://raw.githubusercontent.com/go-gitea/gitea/v28.5.0/modelmigration/migrations.go) | 충족 | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts)<br>[doctor.test.ts](../packages/code/tests/doctor.test.ts)<br>[report-task.test.mjs](../tests/report-task.test.mjs) |  |
| 배포된 스키마 변경 파일은 나중에 고치지 않는다 | [Flyway Documentation, Versioned migrations](https://documentation.red-gate.com/fd/versioned-migrations-273973333.html) | 충족 | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| 데이터베이스 이미지를 바꿔도 데이터가 조용히 사라져 보이지 않는다 | [PostgreSQL documentation, ALTER COLLATION](https://www.postgresql.org/docs/current/sql-altercollation.html) | 충족 | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| 정리 작업이 새 기억과 평가 전 기억, 장기 기억을 지우지 않는다 | [Zep documentation, Context retention](https://help.getzep.com/v4/context-retention) | 충족 | [compact-memory.test.ts](../packages/memory/tests/compact/compact-memory.test.ts) |  |

## 성능

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 벡터 저장소나 임베딩이 느려도 조회가 막히지 않는다 | [AWS Well-Architected Framework, Reliability pillar (REL05-BP05)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel05-bp05.html) | 충족 | [memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) |  |
| 과부하 때 서버가 초과 요청을 바로 거절한다 | [Google SRE Book, chapter 22 (Addressing Cascading Failures)](https://sre.google/sre-book/addressing-cascading-failures/) | 충족 | [tool-errors.test.ts](../packages/memory/tests/app/tool-errors.test.ts) |  |
| 큰 데이터에서 속도와 검색 품질을 재는 반복 가능한 시험이 있다 | [Mem0 paper: Building Production-Ready AI Agents with Scalable Long-Term Memory](https://arxiv.org/html/2504.19413v1) | 일부 | [eval](../packages/memory/tests/eval) | 기억 10만 개에서 속도와 재현율을 함께 잰 결과가 없다. |
| 긴 글을 검사해도 서버가 멈추지 않는다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x24-V15-Secure-Coding-and-Architecture.md) | 충족 | [entity-extraction.test.ts](../packages/memory/tests/entities/entity-extraction.test.ts)<br>[lexical-score.test.ts](../packages/memory/tests/search/lexical-score.test.ts) |  |

## 운영

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 벡터 저장소나 임베딩이 멈춰도 저장과 검색이 된다 | [AWS Well-Architected Framework, Reliability pillar (REL05-BP01)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel05-bp01.html) | 충족 | [canonical-recovery.test.ts](../packages/memory/tests/store/canonical-recovery.test.ts)<br>[compose-config.test.ts](../packages/memory/tests/scripts/compose-config.test.ts) |  |
| 데이터베이스 작업에 조정 가능한 시간 제한이 있다 | [PostgreSQL 19 documentation](https://www.postgresql.org/docs/current/runtime-config-client.html) | 충족 | [connection.test.ts](../packages/memory/tests/db/connection.test.ts) |  |
| 요청과 각 의존 서비스가 얼마나 느린지 지표로 보인다 | [OpenTelemetry semantic conventions, HTTP and database client metrics](https://opentelemetry.io/docs/specs/semconv/http/http-metrics/) | 충족 | [metrics.test.ts](../packages/memory/tests/app/metrics.test.ts)<br>[memory-write-concurrency.integration.test.ts](../packages/memory/tests/store/memory-write-concurrency.integration.test.ts) | 따로 띄운 worker 프로세스에는 지표 주소가 없다. |
| 서비스 목표와 경보 규칙을 함께 제공한다 | [Google SRE Workbook, chapter 5 (Alerting on SLOs)](https://sre.google/workbook/alerting-on-slos/) | 일부 | [prometheus-alerts.example.yml](../packages/memory/docs/prometheus-alerts.example.yml)<br>[operations-docs.test.ts](../packages/memory/tests/scripts/operations-docs.test.ts) | `promtool`로 확인하지 않았다. 서비스 목표 값은 운영자가 정한다. |
| 멈춘 백그라운드 작업을 확인하고 다시 실행할 수 있다 | [AWS Well-Architected Framework, Reliability pillar (REL05-BP04)](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel05-bp04.html) | 충족 | [cli-operators.integration.test.ts](../packages/memory/tests/cli-operators.integration.test.ts)<br>[metrics.test.ts](../packages/memory/tests/app/metrics.test.ts) |  |
| 상태 확인이 빨리 답하고 고장 난 서비스를 알려 준다 | [Kubernetes documentation, Liveness, Readiness, and Startup Probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/) | 충족 | [check-dependencies.test.ts](../packages/memory/tests/health/check-dependencies.test.ts)<br>[readyz-schema.integration.test.ts](../packages/memory/tests/app/readyz-schema.integration.test.ts) |  |
| 재시작할 때 하던 일을 끝내고 확인된 저장을 잃지 않는다 | [Kubernetes documentation, Termination of Pods](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/) | 충족 | [sweeper-loop.test.ts](../packages/memory/tests/compact/sweeper-loop.test.ts)<br>[ingest-sweeper-loop.test.ts](../packages/memory/tests/compact/ingest-sweeper-loop.test.ts) |  |
| 모든 로그 항목과 기록하지 않는 내용, 보관 기간을 문서에 적는다 | [OWASP Application Security Verification Standard (ASVS)](https://github.com/OWASP/ASVS/blob/v5.0.0_release/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md) | 충족 | [operations-docs.test.ts](../packages/memory/tests/scripts/operations-docs.test.ts) |  |
| 서버가 스키마 변경 권한 없이도 동작한다 | [Keycloak Upgrading Guide, 26.8.4](https://www.keycloak.org/docs/latest/upgrading/index.html) | 충족 | [security.ko.md](../packages/memory/docs/security.ko.md)<br>[migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| 감사 기록을 골라 회사 로그 시스템으로 보낸다 | [OpenHands Enterprise documentation, Audit Log (Beta)](https://docs.openhands.dev/enterprise/audit-log.md) | 충족 | [operations.ko.md](../packages/memory/docs/operations.ko.md)<br>[memory-repository.test.ts](../packages/memory/tests/store/memory-repository.test.ts) |  |
| 외부 접속 주소를 안내하고 회사 프록시에서도 동작한다 | [Claude Code documentation, Enterprise network configuration](https://code.claude.com/docs/en/network-config.md) | 충족 | [operations.md](operations.md)<br>[report-task.test.mjs](../tests/report-task.test.mjs) |  |
| CI 검사가 빠진 이력을 설명하고 도입 순서를 안내한다 | [Microsoft Learn, Use Test Impact Analysis (Azure Pipelines)](https://learn.microsoft.com/en-us/azure/devops/pipelines/test/test-impact-analysis?view=azure-devops) | 충족 | [ci-log.test.ts](../packages/code/tests/ci-log.test.ts) |  |
| 무엇을 언제까지 지원하는지 한곳에 적는다 | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | 일부 | [SECURITY.md](../SECURITY.md) | 지원 기간은 소유자가 정한다. 지금은 약속하지 않는다. |
| 모든 구성 요소가 같은 버전 번호를 알려 준다 | [OpenSSF OSPS Baseline, 2026.08.28](https://baseline.openssf.org/versions/2026-08-28) | 일부 | [cli-help.test.ts](../packages/code/tests/cli-help.test.ts)<br>[mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts) | 패키지마다 버전 번호가 다르다. 첫 출시 때 맞춘다. |

## 업그레이드

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 스키마 업그레이드가 기다리는 동안 다른 사용자를 막지 않는다 | [PostgreSQL 19 Documentation, Client Connection Defaults](https://www.postgresql.org/docs/current/runtime-config-client.html) | 충족 | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) |  |
| 옛 버전이 쓴 데이터로 업그레이드를 시험한다 | [OpenSSF Best Practices badge criteria, silver level](https://www.bestpractices.dev/en/criteria/1) | 일부 | [migrate.test.ts](../packages/memory/tests/db/migrate.test.ts) | 이전 출시 버전의 실제 dump로 시험하려면 첫 출시가 필요하다. |
| 벡터 데이터베이스를 올리는 방법이 적혀 있다 | [Qdrant Documentation, Upgrades](https://qdrant.tech/documentation/upgrades/) | 일부 | [operations.ko.md](../packages/memory/docs/operations.ko.md) | 새 Qdrant 버전으로 직접 연습하려면 이미지를 내려받아야 한다. |
| 함께 쓰는 런타임이 지원 기간 안에 있고 시험된다 | [Node.js Release Working Group, release schedule](https://github.com/nodejs/Release) | 소유자 결정 | [.tool-versions](../.tool-versions) | 컨테이너의 Node를 24로 올리려면 이미지를 내려받아야 한다. |
| 새 버전은 스키마에 더하기만 하고, 아니면 미리 알린다 | [GitLab Docs, Avoiding downtime in migrations](https://docs.gitlab.com/development/database/avoiding_downtime_in_migrations/) | 충족 | [CONTRIBUTING.ko.md](../packages/memory/CONTRIBUTING.ko.md)<br>[operations.ko.md](../packages/memory/docs/operations.ko.md) | 업그레이드할 때는 서비스를 멈춘다. 멈추지 않는 업그레이드는 지원하지 않는다. |
| 지원하는 MCP 버전을 밝히고 시험한다 | [Model Context Protocol specification, Streamable HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) | 충족 | [README.ko.md](../packages/memory/README.ko.md)<br>[mcp-http.test.ts](../packages/memory/tests/app/mcp-http.test.ts)<br>[mcp.test.ts](../packages/code/tests/mcp.test.ts) | MCP 2026-07-28은 아직 지원하지 않는다. 그 버전의 클라이언트는 옛 방식으로 물러서서 쓴다. |

## 사용성

| 기준 | 출처 | 상태 | 증거 | 남은 것 |
| --- | --- | --- | --- | --- |
| 도움말을 요청하면 아무 작업도 실행하지 않는다 | [Command Line Interface Guidelines](https://clig.dev/) | 충족 | [cli-help.test.ts](../packages/code/tests/cli-help.test.ts)<br>[cli-operators.test.ts](../packages/memory/tests/cli-operators.test.ts) |  |
| 명령이 실패하면 이유와 정해진 종료 코드를 알려 준다 | [GitHub documentation, CodeQL CLI exit codes](https://docs.github.com/en/code-security/reference/code-scanning/codeql/codeql-cli/exit-codes) | 충족 | [operations.md](operations.md)<br>[product-cli.test.mjs](../tests/product-cli.test.mjs) |  |
| 모든 오류에 고정된 코드와 요청 번호가 있다 | [Claude API documentation, Errors](https://platform.claude.com/docs/en/api/errors) | 충족 | [tool-errors.test.ts](../packages/memory/tests/app/tool-errors.test.ts)<br>[api-reference.ko.md](../packages/memory/docs/api-reference.ko.md) |  |
| 웹 화면을 읽기 쉽고 화면 낭독기로도 쓸 수 있다 | [W3C, Web Content Accessibility Guidelines (WCAG) 2.2](https://www.w3.org/TR/WCAG22/) | 일부 | [ui.test.ts](../packages/code/tests/ui.test.ts) | 화면 낭독기로 직접 써 보지 않았다. |
| 어떤 기능이 안정적인지, 무엇이 바뀌었는지 알 수 있다 | [Semantic Versioning Specification, 2.0.0](https://semver.org/spec/v2.0.0.html) | 충족 | [operations.md](operations.md)<br>[CHANGELOG.md](../CHANGELOG.md) |  |
| 자주 하는 관리 작업마다 순서대로 된 안내가 있다 | [Diátaxis, How-to guides](https://diataxis.fr/how-to-guides/) | 충족 | [operations.ko.md](../packages/memory/docs/operations.ko.md)<br>[deployment.ko.md](../packages/memory/docs/deployment.ko.md)<br>[configuration.ko.md](../packages/memory/docs/configuration.ko.md) |  |
| 모르는 입력과 옵션은 무시하지 않고 거부한다 | [Kubernetes documentation, API concepts (field validation)](https://kubernetes.io/docs/reference/using-api/api-concepts/) | 소유자 결정 |  | 기존 클라이언트가 멈출 수 있어 소유자가 정한다. |
