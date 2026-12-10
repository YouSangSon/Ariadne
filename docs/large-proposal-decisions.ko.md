# 큰 개선 제안 네 가지의 첫 단계 결정 노트

작성: 소유자의 개선 보고서 10~13번을 바탕으로 작성 · 2026-12-11
상태: 결정 대기. 이 문서는 제품 코드, DB 스키마, MCP 계약을 바꾸지 않는다.
기준: `f1f69cc`. 요구사항: [large-proposal-notes](../.harness/reqs/large-proposal-notes.yaml).

네 제안은 밤사이 무인으로 구현하고 병합하기에는 크거나 위험하다. 각 절은 현재 상태, 가장 작은 첫 단계, 전제와 시험, 위험, 소유자가 정할 것을 적는다. 코드 근거는 `f1f69cc`의 줄 번호다. 파일 이름만 적은 근거는 다음 위치의 구현 파일이다. 같은 이름의 한 줄 re-export 파일은 가리키지 않는다.

- `packages/memory/src/infrastructure/postgres`에는 `migrate.ts`, `memory-repository.ts`, `audit-log-repository.ts`, `ingest-job-repository.ts`가 있다.
- `packages/memory/src/composition/runtime`에는 `canonical-services.ts`가, `packages/memory/src/application/tools`에는 `audit-handlers.ts`와 `tool-registry-instrumentation.ts`가 있다.
- `packages/memory/src/interfaces/http/server.ts`, `packages/memory/src/interfaces/mcp/tool-schemas.ts`, `packages/memory/src/domain/policies/rank-results.ts`도 근거로 쓴다.
- `.sql`은 `packages/memory/src/db/migrations` 아래에, `mcp.go`와 `mcp_schema.go`는 `runtime/go/internal/memory/adapters/httpapi` 아래에 있다. 웹 자료는 [5절](#5-확인한-자료와-미확인-사항)에 있고 모두 2026-12-11에 직접 열었다.

| 번호 | 제안 | 권고하는 첫 단계 | 소유자가 정할 것 |
| --- | --- | --- | --- |
| 10 | PostgreSQL RLS로 조직 격리를 한 겹 더 둔다 | `audit_log` 한 테이블 pilot. 효과를 보려면 앱 DB role을 superuser가 아닌 role로 나눠야 한다 | DB role 계약 변경, 조직 값이 없을 때 0행과 오류 중 선택 |
| 11 | MCP `tools/list` 크기를 줄인다 | 클라이언트가 모델에 넘기는 필드를 먼저 확인한다 | 외부 MCP 계약 변경과 유료 평가 |
| 12 | 시간축 기억과 지식 갱신을 평가한다 | 모델 호출 없는 knowledge-update와 abstention 검색 시험 | `update_memory` 덮어쓰기를 유지할지 |
| 13 | Go adapter가 MCP 2026-07-28도 지원한다 | 구현하지 않고 현재 fallback 동작을 고정하는 시험만 더한다 | Go가 Node 기준 계약보다 먼저 갈지 |

## 1. PostgreSQL RLS (10번)

### 현재 상태

- 런타임 SQL이 접근하는 14개 테이블에 모두 `organization_id`가 있다(`002_add_organization.sql:7-20`, `003_add_audit_log.sql:7`, `005_add_compaction_archive.sql:13,40`, `011_entity_temporal_graph.sql:7,22,36`, `012_memory_governance_tags.sql:7`, `013_add_goal_runs.sql:13,30`). 쿼리는 `organization_id = $n`을 직접 붙인다.
- pool은 `canonical-services.ts:29`, `server.ts:497`, `migrate.ts:571`에서 만든다. 명시 `BEGIN`은 9곳이고 autocommit `pool.query`는 49개다. `set_config(..., true)`는 transaction 안에서만 유지되므로 RLS 테이블을 쓰는 autocommit 호출은 transaction으로 감싸야 한다.
- compose와 CI는 공식 이미지의 `POSTGRES_USER`로 접속한다(`packages/memory/compose.yaml:6,52`, `.github/workflows/memory.yml:31,68`). 이 사용자는 superuser이고 superuser는 RLS를 항상 우회한다. 지금 RLS를 켜도 걸러지는 행이 없다.
- 앱은 시작할 때 같은 pool로 마이그레이션을 실행하므로(`canonical-services.ts:35`) 테이블 소유자다. 소유자는 `FORCE ROW LEVEL SECURITY` 없이는 RLS를 우회한다. 마이그레이션은 매번 다시 실행되고(`migrate.ts:9-13`) 내장 사본도 있다(`migrate.ts:33`). `CREATE POLICY`에는 `IF NOT EXISTS`가 없다.
- 백업은 앱과 같은 `DATABASE_URL`로 `pg_dump`를 실행한다(`packages/memory/scripts/backup-postgres.sh:36`). `pg_dump`는 RLS를 우회할 수 없으면 오류로 멈춘다.
- `runtime/go`에는 아직 PostgreSQL 연결이 없다. Node와 Go가 마이그레이션을 공유하는 위험은 G3 저장소 이식 때 생긴다.
- RLS 설정값은 앱이 해석한 조직에서 나온다. 조직이 없는 입력은 `"default"`가 된다(`audit-handlers.ts:20`, `tool-registry-instrumentation.ts:40`). 그래서 RLS는 빠진 WHERE는 막지만 잘못 해석된 조직은 막지 못한다.

### 가장 작은 첫 단계

`audit_log` 한 테이블로 pilot한다. 접근은 한 파일의 두 호출뿐이고(`audit-log-repository.ts:35,71`) 조직을 넘는 reader가 없다.

1. 마이그레이션 `017`이 `ENABLE`과 `FORCE ROW LEVEL SECURITY`, 그리고 `USING`과 `WITH CHECK`가 `organization_id = current_setting('app.organization_id', true)`인 정책을 만든다. `DROP POLICY IF EXISTS` 뒤에 만들고 내장 사본에도 넣는다.
2. 두 호출을 `BEGIN`, `set_config('app.organization_id', $1, true)`, 원래 쿼리, `COMMIT` 순서로 감싼다. 세션 범위 `SET`은 pool 연결에 남으므로 쓰지 않는다.
3. 아래 시험을 PG 통합 job에 넣는다.

superuser로 접속하는 현재 compose 배포에서는 동작도 효과도 바뀌지 않는다.

### 전제와 시험

전제는 두 가지다. 소유자 role이 마이그레이션과 백업을 맡고, 앱은 `NOSUPERUSER NOBYPASSRLS`이며 소유자가 아닌 role로 접속한다. 이렇게 나누면 앱 시작 시 마이그레이션 절차도 바뀐다. 또 CI가 superuser이므로 시험은 `SET ROLE`로 우회 권한이 없는 role로 바꾼 뒤 실행한다.

1. 조직을 설정하지 않으면 SELECT는 0행, INSERT는 정책 오류다.
2. A로 설정하고 B 행을 INSERT하면 `WITH CHECK` 오류다.
3. A로 설정하고 `WHERE organization_id = 'B'`로 읽으면 0행이다.
4. 같은 pool 연결에서 앞 transaction의 설정이 다음 transaction에 남지 않는다.
5. 도구를 호출한 뒤 `audit_log` 행이 실제로 생긴다.
6. 우회 권한이 없는 role의 `pg_dump`는 오류이고, 백업 role의 `pg_dump`는 모든 조직의 행을 담는다.
7. 마이그레이션을 두 번 실행해도 성공한다(`packages/memory/tests/db/migrate.test.ts`).

### 위험

- 조직 값을 빠뜨린 경로는 오류 없이 0행을 낸다. `current_setting(..., true)`가 NULL을 돌려주기 때문이다. 오류로 바꾸려면 값이 비면 예외를 던지는 함수를 정책에서 부른다.
- 감사 기록은 결과를 기다리지 않는다(`tool-registry-instrumentation.ts:79-89`). 정책 오류는 경고 로그로만 남는다. 시험 5가 이 위험을 잡는다.
- ingest 재시도 sweep(`ingest-job-repository.ts:211-252`)과 queue metrics는 여러 조직을 한 번에 읽는다. 다른 테이블로 넓히기 전에 worker용 `BYPASSRLS` role이나 조직별 반복이 필요하다.
- 앱 role이 소유자인 관리형 배포에서는 `FORCE`가 바로 적용되고 그 role의 `pg_dump`가 멈춘다.

### 소유자가 정할 것

1. DB role을 소유자와 앱으로 나누는 배포 계약 변경을 받아들일지 정한다. 이것 없이는 RLS가 아무것도 막지 않는다.
2. 조직 값이 없을 때 0행과 오류 중 하나를 고른다.

## 2. MCP tools/list 크기 (11번)

### 현재 상태

`contracts/memory/mcp-node-v1/expected.json`의 `tools_list` 응답을 다시 직렬화해 UTF-8 byte를 셌다. 도구 24개의 `result`는 52,470 bytes다.

| 필드 | bytes | 비율 |
| --- | ---: | ---: |
| `name` | 429 | 0.8% |
| `description` | 2,088 | 4.0% |
| `inputSchema` | 10,368 | 19.8% |
| `outputSchema` | 37,270 | 71.0% |
| `execution` | 648 | 1.2% |
| 키와 구분 기호 | 1,667 | 3.2% |

- `build_context_pack` 하나가 15,497 bytes, 29.5%이고 그중 14,854 bytes가 `outputSchema`다.
- `memoryRecordOutputSchema`(`tool-schemas.ts:47`) 약 2.6 KB가 사용처 9곳에서 `$ref` 없이 펼쳐진다. 반복 사본은 21,924 bytes, 41.8%다. 도구마다 스키마가 별개 문서이므로 `$defs`로 줄일 수 있는 것은 같은 문서 안의 반복 11,054 bytes, 21.1%뿐이다.
- 토큰 수는 byte를 4와 3으로 나눈 추정이다. 전체는 약 13k~17k, `name`과 `description`과 `inputSchema`만은 약 3.2k~4.3k다. 토크나이저를 실행하지 않았으므로 오차는 모른다.

### 가장 작은 첫 단계

계약을 바꾸기 전에 실제 클라이언트가 모델 문맥에 넣는 필드를 확인한다. 클라이언트가 `outputSchema`를 넘기지 않으면 71%를 줄여도 모델 토큰은 그대로다. Anthropic의 advanced-tool-use 글은 도구 58개가 약 55K 토큰을 쓴 예를 든다. 이 목록의 모델 쪽 비용은 그보다 훨씬 작을 수 있다.

### 평가와 계약 영향

- 평가에는 24개 도구를 모두 쓰는 고정 과제와 판정기, 현재 목록과 줄인 목록 두 조건, 같은 모델과 effort의 반복 실행이 필요하다. 입력 토큰은 제공자의 usage로만 확정하므로 유료다. 기록은 `eval compare` v1(`evaluation/README.md:56-83`)에 담고, `paired.reported_regressions`가 0이어야 채택한다.
- `$ref` 해석 요구는 2026-07-28 spec에 새로 들어왔다(SEP-2106). 이전 버전 클라이언트의 지원은 확인하지 않았다.
- `tools/list`는 외부 MCP 계약이다. 원본은 Node `tool-schemas.ts`다. 바꾸면 `packages/memory/scripts/mcp-contract-goldens.ts --write`로 골든을 다시 만들고 Go `toolschema`와 `mcp_schema.go:90-112`를 맞춘다. `outputSchema`를 빼면 그 스키마로 `structuredContent`를 검증하던 클라이언트가 검증을 잃는다.

### 소유자가 정할 것

1. 클라이언트가 `outputSchema`를 모델에 넘기지 않으면 이 제안을 닫을지 정한다.
2. 넘긴다면 `$defs`와 `outputSchema` 제거 중 무엇을 평가할지, 유료 평가를 승인할지 정한다.

## 3. 시간축 기억과 지식 갱신 평가 (12번)

### 현재 상태

- 기록 시간은 있다. `memory_records`의 `created_at`과 `updated_at`(`001_initial.sql:24-25`), `entity_relationships.created_at`(`011_entity_temporal_graph.sql:44`)이다.
- 유효 시간은 관계에만 일부 있다. `valid_from`은 본문의 날짜로 `temporal_context` 관계를 만들 때 채운다(`memory-repository.ts:1884-1924`). `valid_to`는 읽기만 하고(`memory-repository.ts:1047-1048`) INSERT 열에는 없다(`memory-repository.ts:1799-1812`). 무효화된 관계는 없다.
- `update_memory`는 같은 행을 덮어쓰고(`memory-repository.ts:680-693`) 이전 본문을 남기지 않는다. `memory_archive`는 compaction의 `duplicate`와 `decay`만 받는다(`005_add_compaction_archive.sql:42-43`).
- 검색의 최신성 가산점은 최대 25점이고 종류 가중치는 decision 120, fact 45다(`rank-results.ts:8-31`). 오래된 decision이 그것을 뒤집는 새 fact보다 앞설 수 있다. 실제로 그런지는 시험하지 않았다.
- `eval memory-ablation`은 기억 하나를 넣은 기록과 뺀 기록을 비교한다(`evaluation/README.md:85-101`). `memory-evolution-design.md:199`는 평가 fixture를 계획만 했다. knowledge-update와 abstention 질문 세트는 없다.

### 연구 근거

- LongMemEval(arXiv 2410.10813)은 information extraction, multi-session reasoning, temporal reasoning, knowledge updates, abstention의 다섯 능력을 질문 500개로 평가한다.
- Zep(arXiv 2501.13956)은 사건 시간축과 수집 시간축을 함께 두는 bi-temporal 모델을 쓰고, 모순되는 edge는 지우지 않고 무효 시각을 채운다.
- Mem0(arXiv 2504.19413) 기본형은 모순된 기억을 DELETE하고, graph 변형은 invalid로 표시한다.
- A-MEM(arXiv 2502.12110)은 새 기억이 기존 기억의 문맥과 속성을 갱신한다.

### 가장 작은 첫 단계

모델 호출 없는 검색 fixture와 PG 통합 시험을 만든다.

- knowledge-update 사례는 같은 scope에 옛 사실과 그것을 바꾸는 새 사실을 저장하고 `search_memory`의 첫 결과가 새 사실인지 본다. `update_memory`로 바꾼 사례와 새 기억을 더한 사례를 둘 다 둔다.
- abstention 사례는 근거 기억이 없는 질문에 검색이 빈 결과나 낮은 점수만 내는지 본다.
- 비용은 fixture JSON 하나와 시험 파일 하나다. 기존 pg-integration job에서 돌고 모델 비용이 없다. 스키마는 바꾸지 않는다.

모델 답의 정확도를 보는 LongMemEval식 평가는 다음 단계다. 실행 수는 질문 수, 조건 수, 반복 수의 곱이고 유료다.

### 위험

- 검색 순위가 맞아도 모델이 옛 사실을 쓸 수 있다. 검색 시험은 답의 정확도를 대신하지 않는다.
- 덮어쓰기를 버전 행으로 바꾸면 recordDigest CAS, 재확인 dependency, 벡터 색인, compaction, MCP 출력 골든이 모두 바뀐다.

### 소유자가 정할 것

1. Memory가 지금 믿는 사실만 답하면 되는지, 언제부터 언제까지 참이었는지도 답해야 하는지 정한다. 후자라면 무효 시각이나 버전 행이 필요하다.
2. `valid_to`를 채우는 코드를 만들지, 쓰지 않는 열로 둘지 정한다.

## 4. Go adapter의 MCP 2026-07-28 이중 지원 (13번)

### 현재 상태

- Go 서버는 legacy 시대만 지원한다. 버전 목록은 2025-11-25까지이고(`mcp.go:22,28`) `initialize`, GET stream, DELETE, `ping`, 100개까지의 batch를 처리한다(`mcp.go:61-66,117,200,283`).
- 지원하지 않는 `MCP-Protocol-Version`에는 400과 JSON-RPC `-32000`을 낸다(`mcp.go:358-371`). 골든 사례 `protocol_header_unknown`이 이 응답을 고정한다.
- Node 기준 구현의 `@modelcontextprotocol/sdk`는 1.32.1이다(`packages/memory/package-lock.json:1030-1031`). 이 버전과 npm 최신 1.32.2(2026-10-23 게시)는 2025-11-25까지만 지원하고 npm에 2.x는 없다. 2026-07-28을 대조할 Node 골든을 만들 수 없다.

### 지금도 동작하는 것

dual-era 클라이언트는 modern 요청을 먼저 보내고, 4xx 본문이 알려진 modern 오류가 아니면 `initialize`로 돌아간다. 현재 서버의 `-32000`은 구현 정의 범위라 modern 오류가 아니다. 그래서 dual-era 클라이언트는 legacy로 동작하고 modern 전용 클라이언트만 실패한다. 2026-07-28 헤더를 직접 보낸 시험은 하지 않았다. 같은 코드 경로를 탄다는 추론이다.

### 이중 지원이 더할 것

1. `initialize`로 열린 요청은 legacy, `_meta`에 `io.modelcontextprotocol/protocolVersion`이 있는 요청은 modern으로 처리한다.
2. modern 요청의 미지원 버전에는 400과 `UnsupportedProtocolVersionError`(`-32022`, `supported`와 `requested`)를 낸다.
3. 반드시 구현해야 하는 `server/discover`를 더한다. `supportedVersions`, `capabilities`, serverInfo, `ttlMs`, `cacheScope`를 낸다.
4. modern POST에 `MCP-Protocol-Version`과 `Mcp-Method`를, `tools/call`에는 `Mcp-Name`도 요구한다. 어긋나면 400과 `HeaderMismatch`(`-32020`)다. 지금은 버전 헤더가 없으면 통과시킨다(`mcp.go:359-362`).
5. modern 결과마다 `resultType: "complete"`를, `tools/list`에는 `ttlMs`와 `cacheScope`를 넣는다.
6. modern의 모르는 메서드는 HTTP 404다. 지금은 200 SSE 안의 `-32601`이다(`mcp.go:206`).
7. `ping`, batch, GET stream, DELETE, `Mcp-Session-Id`는 legacy 경로에만 남긴다.
8. 도구 항목의 `execution.taskSupport`(`mcp_schema.go:94`)와 draft-07 `$schema`(`mcp_schema.go:110`)가 modern에서 유효한지는 확인하지 않았다.

### 가장 작은 첫 단계

이중 지원은 구현하지 않는다. spec 예시로 만든 2026-07-28 요청에 현재 서버가 modern 오류가 아닌 400을 준다는 Go 시험 하나만 더한다. 이 시험은 dual-era 클라이언트의 fallback을 지키고 제품 동작을 바꾸지 않는다.

### 위험

- Go가 먼저 가면 "같은 요청에서 Node와 Go의 응답이 일치한다"는 기준(`.harness/reqs/go-memory-mcp.yaml` AC3)이 이 범위에서 깨진다. 골든 대신 spec에서 손으로 만든 fixture를 믿어야 한다.
- 한 endpoint가 두 시대를 받으면 인증 gate, `Limiter`, Host 검사가 두 경로에 모두 걸리는지 다시 확인해야 한다.

### 소유자가 정할 것

1. Node SDK의 2026-07-28 지원을 기다릴지, Go가 spec 기반 fixture로 먼저 갈지 정한다.
2. modern 전용 클라이언트를 지원해야 하는 실제 사용처가 있는지 확인한다.

## 5. 확인한 자료와 미확인 사항

아래 자료를 2026-12-11에 직접 열었다. PostgreSQL current 문서는 19판이다. RLS 핵심 문장은 프로젝트가 쓰는 16판 문서에서도 확인했다.

- PostgreSQL [Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)와 같은 문서의 [16판](https://www.postgresql.org/docs/16/ddl-rowsecurity.html)에서 기본 거부, 소유자와 `FORCE`, superuser와 `BYPASSRLS`, 참조 무결성 우회, `row_security` off의 오류를 확인했다.
- PostgreSQL [CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)에는 `IF NOT EXISTS`가 없다. 명령별 `USING`과 `WITH CHECK` 적용표도 이 문서에 있다.
- PostgreSQL [SET](https://www.postgresql.org/docs/current/sql-set.html)과 [설정 함수](https://www.postgresql.org/docs/current/functions-admin.html)에서 `SET LOCAL`과 `set_config`의 `is_local`이 transaction 범위이고, `current_setting`이 `missing_ok`일 때 NULL을 돌려준다는 것을 확인했다.
- PostgreSQL [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)는 기본으로 `row_security`를 off로 두고 우회 권한이 없으면 오류를 낸다.
- Docker 공식 이미지의 [postgres 문서](https://raw.githubusercontent.com/docker-library/docs/master/postgres/content.md)는 `POSTGRES_USER`를 superuser로 만든다고 적는다.
- Anthropic 엔지니어링 글 [advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)(2025-11-24)는 도구 정의의 문맥 비용과 Tool Search Tool을, [code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)(2025-11-04)는 필요한 도구 정의만 읽는 방식을 다룬다.
- MCP spec 문서는 [2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog), [versioning](https://modelcontextprotocol.io/specification/versioning), [versioning and compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning), [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [server/discover](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)를 열었다.
- MCP TypeScript SDK는 [1.32.1](https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/1.32.1/src/types.ts)과 [1.32.2](https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/1.32.2/src/types.ts)의 `src/types.ts`, 그리고 `npm view @modelcontextprotocol/sdk`의 dist-tags와 게시 시각을 확인했다.
- arXiv는 [2410.10813](https://arxiv.org/abs/2410.10813) LongMemEval, [2501.13956](https://arxiv.org/abs/2501.13956) Zep, [2502.12110](https://arxiv.org/abs/2502.12110) A-MEM, [2504.19413](https://arxiv.org/abs/2504.19413) Mem0의 초록을 열었다. Zep과 Mem0의 세부 내용은 각 HTML 본문에서 확인했다.

다음은 확인하지 않았다.

- 대상 MCP 클라이언트가 `outputSchema`와 `execution`을 모델 문맥에 넣는지 확인하지 않았다.
- 실제 토큰 수는 모르고, 어떤 토크나이저도 실행하지 않았다.
- 끝난 transaction의 `app.organization_id`가 같은 연결에서 NULL인지 빈 문자열인지 확인하지 않았다.
- SDK는 git tag 소스만 봤고 npm에 게시된 tarball은 열지 않았다.
- Go 서버에 2026-07-28 헤더를 직접 보내지 않았다.
- `execution.taskSupport`와 draft-07 `$schema`가 2026-07-28에서 유효한지 확인하지 않았다.
- 현재 검색이 옛 decision을 새 fact보다 앞세우는지, abstention 점수 하한이 있는지 확인하지 않았다.
