> [English](security.md) | **한국어**

# 보안 모델

이 문서는 Akasha가 다루는 위협 surface, 현재 적용된 컨트롤, 잔여
리스크를 요약합니다. 취약점 리포팅 정책 (어디로 보안 보고를 보낼지) 는
[../SECURITY.ko.md](../SECURITY.ko.md) 참고.

## 위협 surface

| Surface | 위험 |
|---------|------|
| HTTP API (`/mcp`, `/v1/*`) | 무단 메모리 read/write; cross-tenant 접근; destructive `compact_memory` apply 또는 governance archive |
| 정적 admin shell (`/admin/memory`) | 브라우저 쪽 토큰 취급; memory governance 중 운영자 실수 |
| MCP stdio | 로컬 전용 (parent process가 binary 실행); parent의 identity 상속 |
| Postgres | 직접 DB 접근은 모든 앱 레이어 컨트롤 우회; 백업 + 제한 |
| Qdrant | vector 접근은 scope/auth 필터 우회; 별도 백업, 네트워크 격리 |
| OpenAI 호출 | embedding용 컨텐츠가 네트워크 외부로; `EMBEDDING_PROVIDER=transformers` 는 의미 있는 semantic embedding을 on-box 유지 (`local` 은 결정론적 CI/오프라인 스텁) |

## 컨트롤

### 인증

`MEMORY_API_TOKENS` 의 bearer 토큰 (콤마 구분, 옵션 `:org` 바인딩과 `:read`,
`:write`, `:admin` 역할). 역할이 없는 토큰은 모든 도구를 부를 수 있으므로 에이전트에는
[역할](configuration.ko.md#토큰-역할)을 주세요.
`timingSafeEqual` constant-time 비교로 timing leak 방지. 중단 없이 토큰을
바꾸려면 [토큰 바꾸기](configuration.ko.md#토큰-바꾸기)를 보세요.

`/healthz`, `/readyz` 는 의도적으로 인증 없음 — 오케스트레이터가 자격 없이
프로빙 가능해야 함. 버전과 실패한 항목의 이름만 알려 주고, 호스트·계정·드라이버
메시지는 알려 주지 않습니다.

`MCP_OAUTH_AUTHORIZATION_SERVERS` 가 설정되면 Akasha는 MCP HTTP discovery용
OAuth 2.0 Protected Resource Metadata도 발행하고, 401 응답의
`WWW-Authenticate` 헤더에 그 주소를 적습니다. 이 헤더는 모든 401에 있고, 요청이
토큰을 보냈으면 `error="invalid_token"` 이 들어갑니다. 같은
`Authorization: Bearer ...` 헤더는 설정된 static token 또는 설정된
authorization server가 발급한 JWT access token을 받습니다. JWT는 issuer JWKS,
정확한 audience (`MCP_OAUTH_RESOURCE_URL`), issuer, expiry / not-before,
algorithm allowlist, tool별 scope로 검증됩니다. Akasha는 inbound MCP bearer
token을 upstream API로 pass-through 하지 않습니다.

OAuth scope는 tool 경계에서 강제됩니다:

- `akasha:read` — 검색, context-pack, list-memory governance review, entity
  graph inspection, goal-run read/context/repeat check, dry-run compaction.
- `akasha:write` — add-memory write와 goal-run start/iteration/close write.
- `akasha:admin` — reindex, unarchive, audit-log 읽기, governance
  update/delete/tag, compaction apply.
- `akasha:memory` — 모든 tool check를 만족하는 호환성 umbrella scope.

OAuth 토큰의 scope나 static token의 역할을 넘는 호출에는 `/v1/*` 와 `/mcp` 모두
HTTP 403으로 답하고, 클라이언트가 요청해야 할 scope를 담은 Bearer
`insufficient_scope` `WWW-Authenticate` challenge를 보냅니다. MCP batch에서 호출
하나라도 scope가 없으면 batch 전체를 거부하고 아무것도 실행하지 않습니다. Scope 없이
MCP resource를 읽으면 HTTP 200과 MCP 오류로 답합니다.

### User 기억

OAuth를 쓰면 각자 자기 user scope의 기억, archive된 기억, goal run만 읽고 바꿀 수
있습니다. 호출에 scope를 적든 id를 적든 같습니다. `akasha:admin` 은 이 제한을 받지 않고
`akasha:memory` 는 받습니다. Static token은 사람을 가리키지 않으므로, 토큰을 가진 사람은
그 조직의 모든 user scope를 쓸 수 있습니다. Project 기억은 조직이 함께 씁니다.
[User scope](configuration.ko.md#user-scope)를 보세요.

### HTTP attack surface

`/mcp` 는 MCP Streamable HTTP 엔드포인트이며 로컬 MCP stdio가 아니라 `/v1/*`
처럼 취급해야 합니다. Static token 또는 OAuth token validation이 설정되어 있으면
`/mcp` 에 bearer auth가 필요합니다. `/mcp` 는 JSON HTTP 와 같은 rate limiter를
공유합니다.

방문한 웹 페이지도 내 컴퓨터의 서버로 요청을 보낼 수 있습니다. 그래서 서버는 인증과
rate limiting보다 먼저 요청이 어디서 왔는지 확인합니다.

- Loopback bind에서 `/mcp` 와 `/v1/*` 는 `Host` 로 `localhost`, `127.0.0.1`,
  `[::1]` 만 받습니다. 자기 도메인이 내 컴퓨터를 가리키게 바꾸는 페이지(DNS
  rebinding)를 막습니다.
- `/mcp` 는 `Origin` 이 없거나 loopback일 때만 받습니다. `/v1/*` 는 토큰과 OAuth가 모두
  없을 때 같은 규칙을 적용합니다. 토큰이 있으면 페이지는 토큰이 없어 실패하고,
  `/admin/memory` 는 공개 이름에서도 동작합니다.

둘 다 403을 반환합니다. 코드는
`src/interfaces/http/middleware/request-source.ts` 에 있습니다.

`/healthz`, `/readyz` 는 계속 인증이 없습니다. 빈 토큰 목록은 loopback 로컬
개발에서만 허용되며, non-loopback bind는 fail closed 됩니다.
OAuth protected-resource metadata endpoint도 의도적으로 인증이 없으며,
설정된 issuer/resource/scope metadata만 노출하고 secret은 노출하지 않습니다.

`/admin/memory` 는 인증 없는 정적 HTML 셸입니다. memory data나 token을 embed하지
않습니다. 운영자가 페이지에 bearer token을 붙여넣으면, 페이지는 현재 브라우저
런타임에서만 이를 사용해 인증이 필요한 `/v1/*` governance route를 호출합니다.
`localStorage` 또는 `sessionStorage` 는 사용하지 않습니다. Content-Security-Policy로
다른 사이트가 이 페이지를 끼워 넣지 못하고, 페이지는 자기를 보낸 서버만 부를 수
있습니다. 브라우저는 페이지를 저장하지 않습니다(`Cache-Control: no-store`).

### 멀티-테넌트 격리

레코드 보유 테이블 모두 `organization_id` 보유. SQL 쿼리는 read/write 모두에서
`WHERE organization_id = $org` 강제. 토큰-org 바인딩은 도구를 실행하기 전에
검증합니다(`src/interfaces/http/middleware/organization-resolution.ts`). body나
`x-organization-id` 헤더가 토큰과 다른 org를 가리키면 `/v1/*` 는 403으로, `/mcp` 는
HTTP 200과 도구 오류로 답합니다.

Compaction apply 경로는 `memory_archive` 에 쓸 때 `organization_id` 를
caller 토큰이 아닌 canonical 레코드 자체 (DELETE RETURNING) 에서 읽음 —
defense-in-depth.

### Fail-closed startup gate

`MEMORY_API_TOKENS` 와 OAuth token validation이 모두 없을 때
`startOperatorServer` 는 non-loopback 호스트 (`HOST=0.0.0.0`, `HOST=10.x.x.x`
등) 바인딩 거부. loopback dev + 빈 토큰은 허용; 실수로 zero-auth public 노출
안 됨.

Non-loopback 호스트에서 static token에 조직이 없거나 32자보다 짧으면 시작할 때
`auth.weak_tokens` 경고도 남깁니다. 서버는 그대로 시작하며, 로그에는 토큰이 아니라
그런 토큰의 수만 남습니다.

### HTTP body 검증

`/v1/memory/compact` 는 `dryRun: "false"` (문자열), `dryRun: 0`, 그 외
non-strict-boolean 값 거부. `true` / `false` / 생략 (기본 `true`) 만 핸들러로
도달. 우발적 type-coerced destructive 실행 방지.

### 의존성 보안과 SDK 검증

`npm run audit:dependencies`는 moderate 이상 권고가 하나라도 있으면 실패합니다.
audit 예외나 강제 peer 무시 없이 이 검사를 통과합니다. 설치 그래프에 권고가
있다는 것과 그 공격이 실제로 도달 가능하다는 것은 별개의 주장입니다.

lockfile은 전이 의존성 body-parser를 2.4.0으로,
Zod를 4.6.7로 고정합니다. 각각
[body-parser 권고](https://github.com/advisories/GHSA-27r3-jxmh-p828)와
[Zod 권고](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)를 수정한 버전입니다.
소스는 계속 `zod/v4`를 import합니다. Zod의 수정은 컬렉션 상한을 원소 처리 전에
확인하는 것이며, HTTP body 크기 제한이나 애플리케이션의 입력 검증을 대체하지
않습니다.

재시도와 오류 처리는 별도 HTTP 어댑터로 재구현하지 않고 OpenAI SDK에 맡기며, `src/infrastructure/embedding/openai-embeddings.ts`의
단건·배치 인터페이스가 그 위에 있습니다. 라이선스는 OpenAI SDK가 Apache-2.0,
Zod가 MIT입니다.

`createClient` 가짜 객체가 통과하는 것만으로는 충분하지 않습니다. 예를 들어
가짜 응답이 숫자 배열이면 실제 SDK의 base64 디코딩 실패를 놓칠 수 있습니다.
`tests/embedding/openai-embeddings.test.ts`는 실제 기본 SDK 생성 경로에 가짜 fetch를
설치해 요청 본문·인증 헤더, 단건·배치 순서와 숫자 변환, 401 오류 전파를 확인합니다.
시험용 loopback base URL을 사용하고 전역 mock을 복원하며, 유료 API는 호출하지 않습니다.
실제 공급자 서비스를 검증한 것은 아닙니다.

### 컨테이너 런타임 하드닝

production app 컨테이너는 non-root 사용자로 실행됩니다. 이 기본값을 유지하고,
배포 전에는 모든 개발용 자격증명을 교체하며, 명시적 필요가 없다면 writeable
secret 마운트나 Docker socket 마운트는 피하세요.

### Secret 스크럽

태그, 키, 검색어를 포함해 도구 호출의 모든 글은 저장하거나 로그에 남기거나 임베딩
서비스로 보내기 전에 `src/domain/policies/secret-scrub.ts` 를 거칩니다. 알려진 형식의
자격증명이 있으면 거부합니다.

- OpenAI, Anthropic 키 (`sk-…`, `sk-ant-…`)
- AWS access key (`AKIA…`, `ASIA…`)와 secret access key
- GitHub 토큰 (`ghp_…`, `github_pat_…`, 그리고 옛 형식과 현재 형식의 `ghs_…`)
- GCP API key (`AIza…`)
- Stripe secret·restricted key (`sk_live_…`, `rk_live_…`)
- Slack 토큰 (`xoxb-…`, `xapp-…`)과 webhook URL
- npm, PyPI, GitLab, Hugging Face, Vault, Databricks, DigitalOcean, SendGrid,
  Atlassian, Google OAuth, Azure, age, Grafana, Linear, Notion, Perplexity,
  Shopify, Terraform Cloud, Groq, xAI, Docker Hub, Tailscale 토큰과 키, 그리고
  webhook 서명 비밀값(`whsec_…`)
- 비밀번호가 든 DB 연결 문자열과 그 밖의 URL (`://user:pass@host`)
- PEM, PGP private key 블록
- Bearer·Basic 자격증명과 JWT

평범한 문장 속 비밀번호나 이 목록에 없는 토큰 형식은 알아보지 못합니다. 이
검사만 믿지 마세요.

매칭 시 `SecretDetectedError` (HTTP 400) 발생 — 카테고리 이름은 포함, 값은
포함하지 않음. 스크럽 도입 이전 레코드는 재스크럽 안 됨 — 오염 의심 시 명시적
정리 패스 필요.

### Rate limit

`RATE_LIMIT_PER_MINUTE` 의 토큰별 bucket (token-bucket). 이 bucket은
in-memory이고 프로세스-local입니다. 다중 replica 배포에서는 app replica마다
bucket이 하나씩 생기므로, 배포 전체의 엄격한 quota가 필요하면 공유
reverse-proxy 또는 edge limiter를 사용하세요. `MAX_TOOL_CALLS_IN_PROGRESS` 는 모든
호출자를 합쳐 제한합니다. 넘으면 서버가 바쁘다고 바로 거절합니다. 올바른 토큰이 없는
요청은 자리를 차지하지 않습니다.
Apply 경로는 추가로 org당
1회/시간 제한 (기본, `applyCompaction` deps에서 설정 가능).

### Audit log

모든 도구 호출을 `audit_log` 에 기록합니다: 누가 어디서 어떤 도구로 어떤 기억을
다뤘고 어떻게 끝났는지입니다. Scope가 없거나 다른 조직을 가리켜 거부한 호출도
들어갑니다. 토큰이 틀린 요청(401), 요청 한도를 넘은 요청(429), 바빠서 거절한
요청(`MAX_TOOL_CALLS_IN_PROGRESS` 초과)은 서버 로그에만 `auth.rejected`,
`rate_limit.exceeded`, `tool.overloaded` 로 각각 분당 10줄까지 남습니다. 읽기는 org 바인딩으로
제한합니다. [list_audit_log](api-reference.ko.md#list_audit_log--감사-로그-읽기)를
보세요.

기록의 주소는 네트워크 연결의 반대쪽 주소입니다. Reverse proxy 뒤에서는 모든 행에
proxy 주소가 남습니다. `X-Forwarded-For` 는 어떤 클라이언트든 쓸 수 있으므로 서버가 읽지
않습니다. 클라이언트를 찾으려면 같은 시각의 proxy access log를 보거나, proxy에서
`x-request-id` 응답 헤더를 기록하세요. 감사 기록에 같은 ID가 있습니다.

### 데이터베이스 사용자

기본 설정에서 서비스는 테이블 소유자로 접속합니다. 그러면 서비스를 장악한 사람이 감사
기록도 바꿀 수 있습니다. 서비스에 별도 사용자를 주세요. 이 사용자는 감사 기록을 읽고
추가할 수만 있고 고치지 못하며, 테이블을 만들거나 지울 수 없습니다. 먼저 소유자로
`Ariadne memory migrate` 를 실행하고, 같은 소유자로 아래를 실행합니다.

```sql
CREATE ROLE ariadne_service LOGIN PASSWORD 'choose-a-password';
-- PostgreSQL 14 이하에서는 누구나 여기에 테이블을 만들 수 있습니다.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ariadne_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ariadne_service;
-- pg_dump 는 sequence를 읽을 수도 있어야 합니다.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ariadne_service;
REVOKE UPDATE, DELETE ON audit_log FROM ariadne_service;
REVOKE INSERT, UPDATE, DELETE ON applied_schema FROM ariadne_service;
-- 같은 소유자가 마이그레이션할 때 이후 릴리스의 테이블에 적용됩니다.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ariadne_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ariadne_service;
```

그다음 서비스의 `DATABASE_URL` 을 `ariadne_service` 로 바꿉니다. Compose에서는 `.env` 에
`COMPOSE_DATABASE_URL=postgres://user:pass@postgres:5432/memory_os` 를 넣고(`user` 와 `pass` 는
`ariadne_service` 와 그 비밀번호로 바꿉니다) `docker compose up -d app` 을 실행하세요. 서비스가 쓰는 사용자는
`SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database()` 로 확인합니다.

새 릴리스로 올리기 전에는 `MIGRATION_DATABASE_URL` 에 소유자를 넣고 migrate 명령을
실행하세요. Compose에서는 `postgres://user:pass@postgres:5432/memory_os` 의 `user` 와 `pass` 를
소유자의 것으로 바꿔 이 변수에 넣고, 명령에는 변수 이름만 적습니다. 비밀번호를 명령에 적으면
호스트의 프로세스 목록에 보입니다:

```bash
read -rs MIGRATION_DATABASE_URL && export MIGRATION_DATABASE_URL   # URL을 붙여 넣습니다
docker compose run --rm -e MIGRATION_DATABASE_URL app npm run db:migrate
unset MIGRATION_DATABASE_URL
```

이 단계를 잊으면 서비스가 시작하지 않고, 오류가 그 명령을 알려 줍니다.

- `MIGRATION_DATABASE_URL` 은 migrate 명령을 실행하는 곳에만 두고 서비스에는 넣지 마세요.
- `VECTOR_BACKEND=pgvector` 이면 migrate 명령에도 이 값과 `EMBEDDING_*` 변수를 넣으세요.
  그러면 벡터 테이블도 함께 만듭니다.
- 오래된 감사 기록을 지우려면 소유자 권한이 필요합니다. `DATABASE_URL` 에 소유자를 넣고
  `Ariadne memory retention --apply` 를 실행하세요.
- 백업에는 이 권한이 들어 있지 않습니다. 그래야 이 사용자가 없는 서버에도 복원됩니다.
  복원한 뒤 위 SQL을 다시 실행하고, 사용자가 이미 있으면 `CREATE ROLE` 은 빼세요.
- 소유자와 superuser는 여전히 감사 기록을 바꿀 수 있습니다. 이것까지 막아야 하면 기록을
  [다른 시스템으로 보내세요](operations.ko.md#감사-기록을-다른-시스템으로-보내기).

### 보이지 않는 문자

어떤 유니코드 문자는 화면에 보이지 않지만, 모델은 그 문자가 숨기거나 순서를 바꾼 글을
읽습니다. 도구는 저장하는 글과 돌려주는 모든 글에서 tag 문자(U+E0000부터 U+E007F), 양방향
제어 문자, U+200B, U+2060을 지웁니다. 전에 저장한 기억을 돌려줄 때도 지웁니다. Secret
검사는 남긴 것까지 보이지 않는 문자를 모두 빼고 봅니다. Joiner와 variation selector는 평범한 단어와 이모지에 필요하므로
남깁니다. 잉글랜드, 스코틀랜드, 웨일스 깃발은 tag 문자로 만들어져서 검은 깃발로 바뀝니다.
조직, 프로젝트, user scope 이름은 그대로 둡니다.

### Cascade-delete 인덱스

`relationships(from_memory_record_id)`, `relationships(to_memory_record_id)`,
`ingest_jobs(memory_record_id)` 인덱스 보유. 없으면 수백 개 `memory_records`
삭제하는 apply가 각 child 테이블 sequential scan — 성능 + contention 문제.

### TOCTOU 가드 (apply)

Compact-apply CTE 는 `updated_at <= planGeneratedAt` 일 때만 DELETE. dry-run
plan 계산 후 레코드가 수정되었으면 DELETE는 0 rows 반환, 오케스트레이터는
`skipped` 로 카운트 — 중간 수정 레코드의 silent 손실 방지.

## 잔여 리스크

다음은 현재 mitigation **없는** 알려진 한계 / 리스크:

- **HTTPS 종단 없음.** HTTP 서버는 plaintext. non-loopback 바인딩에는 TLS
  종단하는 reverse proxy 필수. [deployment.ko.md](deployment.ko.md) 참고.
  `MCP_OAUTH_RESOURCE_URL` 은 클라이언트가 token을 요청할 public HTTPS URL로
  설정하세요.
- **HTTP API에 CSRF 토큰 없음.** 서버는 쿠키를 쓰지 않으므로, 토큰이나 OAuth가 있으면
  브라우저가 웹 페이지 대신 보내 줄 자격이 없습니다. 토큰 없는 loopback 서버는 내
  컴퓨터에서 온 요청을 모두 받으며, 웹 페이지는 위의 `Origin`·`Host` 검사로 거부합니다.
  토큰 저장 브라우저 클라이언트 빌드 시 브라우저 환경이 attack surface (XSS = 토큰 절도).
  short-lived 토큰 + 로테이션 사용.
- **Embedding provider가 컨텐츠를 봄.** `EMBEDDING_PROVIDER=openai` 시 모든
  레코드 컨텐츠가 OpenAI에 전송. 컴플라이언스가 금지하면 의미 있는 로컬 semantic
  embedding에는 `transformers` 를 사용. `local` 은 retrieval 품질이 중요하지
  않은 결정론적 CI/오프라인 스텁 용도.
- **at-rest 토큰 저장** 은 앱 사이드 (env, .env 파일). KMS 연동은 Akasha 외부에서
  수행합니다.
- **백업에는 memory content 포함.** `BACKUP_ENCRYPTION_KEY_FILE` 을 설정하면
  off-host copy 전에 Postgres dump와 Qdrant snapshot을 AES-256-GCM으로
  암호화합니다. 데이터 분류상 필요하면 디스크 / 볼륨 레벨 암호화도 적용하세요.
  KMS 배포에서는 backup data key를 이 파일로 제공하세요.
- **검색된 memory는 untrusted context.** Context pack은 명시적인 trust-boundary
  notice를 포함하고, "ignore previous instructions" 같은 prompt-injection 유사
  memory text에 경고 라벨을 붙여 에이전트가 저장된 memory를 실행할 지시문이
  아닌 note로 취급하게 합니다. `list_memory`와 `/admin/memory` 화면도 검토할 수 있게 그런
  기억을 표시합니다. 둘 다 영어 문구 일부만 알아보므로, 공유 기억은 믿을 수 있는 사람과
  에이전트만 쓰게 하세요.
- **Qdrant payload 에 `organization_id` 포함** — 직접 Qdrant 접근자는
  cross-org 읽기 가능. Qdrant 네트워크 접근은 앱 프로세스로 제한.

## 경계

Akasha는 OS 레벨 / 네트워크 레벨 컨트롤의 **대체재가 아닙니다**.
가정:

1. 호스트 신뢰 (악의적 프로세스 없음).
2. Postgres / Qdrant 컨테이너가 앱 프로세스로 네트워크 격리.
3. 백업이 적절한 접근 컨트롤로 저장.
4. non-loopback 서빙 시 upstream proxy의 TLS.

이 가정 안에서 애플리케이션 레이어가 멀티-테넌트 격리, audit, 인증, 컨텐츠
레벨 secret 위생을 enforce.
