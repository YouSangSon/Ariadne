---
type: guide
title: 메모리 서비스 인터페이스·인증·운영
description: 메모리 서비스의 진입점(serve, worker, mcp, migrate, init/pack/remember/reindex)과 HTTP /v1·MCP stdio·Streamable HTTP /mcp가 같은 서비스 registry를 쓰는 구조, 토큰·조직·scope·OAuth 검증, 주요 설정 변수, 백업 생성·검증·복원 스모크, 통합 테스트 환경을 설명한다.
tags: [memory, http, mcp, oauth, configuration, backup]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-11460ebad7dd08775784be14
    resource: repo://.github/workflows/memory.yml
  - id: openwiki-source-141656cb98e8b84eee866655
    resource: repo://bin/Ariadne.mjs
  - id: openwiki-source-633d04457e20c5818724227c
    resource: repo://contracts/memory/http-node-v1/README.md
  - id: openwiki-source-5c96afae607750081dacf05f
    resource: repo://core/domain/product.mjs
  - id: openwiki-source-52ce65154019d8ecbd42faba
    resource: repo://packages/memory/docs/architecture.ko.md
  - id: openwiki-source-8d82337e4ffb67d0790ccf4c
    resource: repo://packages/memory/docs/configuration.ko.md
  - id: openwiki-source-b96bd6cff4db421b2f1b7000
    resource: repo://packages/memory/docs/security.ko.md
  - id: openwiki-source-d97bdfcec102f8b41f757b18
    resource: repo://packages/memory/scripts/create-backup.sh
  - id: openwiki-source-8a427c7dfc6ebd74ee9611f4
    resource: repo://packages/memory/src/interfaces/cli/cli.ts
  - id: openwiki-source-f67cb347e7d63157b296afbb
    resource: repo://packages/memory/src/interfaces/http/server.ts
  - id: openwiki-source-d48a85373f697c025c84e419
    resource: repo://packages/memory/src/interfaces/mcp/tool-schemas.ts
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 메모리 서비스 인터페이스·인증·운영

메모리 서비스(`packages/memory`)는 세 가지 전송 방식을 제공하지만 모두 **같은 서비스 registry**를 쓴다. 따라서 조직 검사, scope 검사, 오류 동작이 전송 방식과 상관없이 같다. 저장 구조와 데이터 흐름은 [영속 메모리 구조](architecture.md)를 본다.

| 전송 | 진입점 | 용도 |
| --- | --- | --- |
| MCP stdio | `Ariadne memory mcp` | 로컬 에이전트가 프로세스로 띄워 쓰는 MCP 서버 |
| MCP Streamable HTTP | `/mcp` (HTTP 서버) | 원격 MCP 클라이언트 |
| JSON HTTP | `/v1/*` (HTTP 서버) | 도구별 POST 경로 |

## 루트 CLI 진입점

`Ariadne memory <command>`는 빌드된 `packages/memory/dist` 아래 파일로 라우팅된다.

| 명령 | 실행 대상 | 내용 |
| --- | --- | --- |
| `serve` | `src/app/server.js` | HTTP 서버(`/v1`, `/mcp`, `/healthz`, `/readyz`, `/metrics`, `/admin/memory`) |
| `worker` | `src/app/worker.js` | 압축·ingest sweeper 전용 프로세스 |
| `mcp` | `src/mcp/server.js` | MCP stdio 서버 |
| `migrate` | `src/db/migrate.js` | migration 적용 |
| `init` | `src/cli.js`의 `runCli` | 대상 저장소용 초기화 파일 생성. 루트 `.env` 경로를 넘긴다 |
| `pack`, `remember`, `reindex` | `src/cli.js` | 문맥 팩 생성, 기억 추가, 재색인 |
| `backup-create` | `scripts/create-backup.sh` | 백업 생성 |
| `backup-verify`, `restore-smoke` | `scripts/*.js` | 백업 검증, 격리 환경 복원 검사 |

`remember`와 `reindex`는 조직을 생략하면 `default`를 쓴다. `backup-create`와 `restore-smoke`는 `packages/memory`에서 실행하고, 나머지 명령은 호출한 디렉터리를 작업 디렉터리로 유지한다. 서비스 설정은 `node --env-file=<Ariadne>/.env <Ariadne>/bin/Ariadne.mjs memory ...` 형태로 넘긴다([루트 CLI](../architecture/root-cli.md)).

## HTTP 경로

`src/interfaces/mcp/tool-schemas.ts`의 `TOOL_ROUTES`가 `/v1` 경로와 도구를 1:1로 묶는다. 모두 POST다.

| 영역 | 경로(도구) |
| --- | --- |
| 기억 | `/v1/memory`(add_memory), `/search`, `/context-pack`, `/reindex`, `/compact`, `/list`, `/graph`, `/impact`, `/update`, `/delete`, `/tag`, `/unarchive` |
| 감사 | `/v1/audit/list` |
| 목표 실행 | `/v1/goal-run/start`, `/iteration`, `/get`, `/list`, `/complete`, `/abandon`, `/context`, `/check-repeat` |

`/healthz`, `/readyz`는 오케스트레이터가 자격 증명 없이 확인할 수 있도록 인증하지 않는다. `/admin/memory`는 데이터나 토큰을 포함하지 않는 정적 HTML이며, 붙여 넣은 토큰을 브라우저 저장소에 남기지 않는다. MCP stdio에는 `list_workspace_roots`, `add_memory_interactive`(form elicitation), `classify_memory_candidate`(sampling, 저장 안 함) 같은 MCP 전용 문맥 도구와 resource·prompt가 더 있다.

## 인증과 조직

**정적 토큰**: `MEMORY_API_TOKENS`는 쉼표로 구분한 bearer 토큰 목록이다. 각 항목은 `token:org` 형식으로 조직에 묶을 수 있다. 콜론이 둘 이상이거나 빈 항목이 있으면 시작할 때 거절한다. 비교는 `timingSafeEqual`로 한다.

```bash
MEMORY_API_TOKENS=<token-a>:<org-a>,<token-b>:<org-b>
```

**조직 결정 순서**: 토큰 바인딩 → `x-organization-id` 헤더 → 본문 `organizationId`. 바인딩된 토큰과 다른 조직을 보내면 403이다. 바인딩이 없고 조직도 없으면 읽기 경로가 안내 오류를 낸다(`LEGACY_ANONYMOUS_SEARCH=true`만 예외).

**시작 시 fail-closed**: 토큰도 OAuth 검증도 없는데 loopback(`127.0.0.1`, `localhost`, `::1`)이 아닌 주소에 바인드하면 서버가 시작하지 않는다(`assertSafeAuthConfig`). 인증 없는 공개 노출을 실수로 만들지 않기 위해서다.

**OAuth/JWT**: `MCP_OAUTH_AUTHORIZATION_SERVERS`를 설정하면 `MCP_OAUTH_RESOURCE_URL`이 필수가 되고, 서버는 `/.well-known/oauth-protected-resource`(및 `/mcp` 접미어) 메타데이터를 인증 없이 제공한다. 401 응답에는 `resource_metadata`와 `scope`가 든 `WWW-Authenticate`가 붙는다. JWT는 issuer, audience, issuer JWKS 서명, 만료·nbf(기본 60초 허용), 알고리즘 허용 목록, 도구별 scope를 모두 통과해야 한다. JWT의 `organization_id` claim(`MCP_OAUTH_ORGANIZATION_CLAIM`)은 토큰 바인딩처럼 취급한다. 들어온 토큰을 upstream API로 넘기지 않는다.

| scope | 허용 도구 |
| --- | --- |
| `akasha:read` | 검색, 문맥 팩, 목록, 그래프 조회, 목표 실행 조회·문맥·반복 확인, dry-run 압축 등 |
| `akasha:write` | 기억 추가, 목표 실행 시작·반복·종료 |
| `akasha:admin` | 재색인, 복원, 감사 로그, 수정·삭제·태그, 실제 압축 적용 |
| `akasha:memory` | 위 전체를 만족하는 호환 scope |

scope가 부족하면 403 `insufficient_scope`와 필요한 scope를 담은 challenge를 돌려준다. scope 검사는 OAuth 토큰에만 적용한다.

**`/mcp` 보호**: loopback 바인드에서는 Host 허용 목록(`localhost`, `127.0.0.1`, `[::1]`)을 먼저 적용해 DNS rebinding을 막고, 신뢰하지 않는 브라우저 Origin을 거절한다. `/mcp`는 `/v1`과 같은 rate limiter를 쓴다. `/v1/memory/compact`는 `dryRun`에 엄격한 boolean만 받으며 생략하면 `true`다.

## 주요 설정

| 변수 | 기본값 | 의미 |
| --- | --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | HTTP 바인드 |
| `DATABASE_URL` 또는 `POSTGRES_*` | compose 기본값 | PostgreSQL 연결 |
| `PG_POOL_MAX` | `10` | 프로세스당 연결 수 |
| `VECTOR_BACKEND` | `qdrant` | `pgvector`면 Qdrant 불필요 |
| `EMBEDDING_PROVIDER` | `transformers` | `openai`일 때만 `OPENAI_API_KEY` 필요 |
| `RATE_LIMIT_PER_MINUTE` | 미설정(무제한) | 토큰별 프로세스 로컬 token bucket. replica마다 따로 센다 |
| `COMPACTION_SWEEP_ENABLED`, `INGEST_SWEEP_ENABLED` | `false` | sweeper 활성화. tick당 최대 100행, 5회 실패 시 `failed` |
| `LOG_LEVEL` | production `info`, 그 외 `debug` | 로그는 stderr로 보내 MCP stdio를 깨지 않는다 |

필수 변수가 없거나 잘못되면 시작할 때 실패한다. 선택 변수를 공백만으로 설정해도 잘못된 값이다. `src/infrastructure/configuration/config.ts`의 `resolveServiceConfig`가 환경 변수를 읽는다. 전체 목록은 `packages/memory/docs/configuration.ko.md`와 `.env.example`에 있다.

## 백업과 복원 검사

- `backup-create`는 PostgreSQL 덤프와(Qdrant 사용 시) 스냅샷을 `BACKUP_DIR`에 만든다. `BACKUP_TARGET_HOST`가 있으면 SSH로 복사하고, `BACKUP_ENCRYPTION_KEY_FILE`이 있으면 복사 전에 AES-256-GCM으로 암호화한다. 기본적으로 암호화 뒤 평문을 지운다.
- `backup-verify`는 로컬·원격 사본의 무결성을 확인하며 원격 대상이 필요하다.
- `restore-smoke`는 최신 manifest를 격리된 compose 프로젝트(`RESTORE_POSTGRES_URL`, 복원 명령 변수 필수)에 복원한 뒤 검색과 문맥 팩이 동작하는지 확인한다. 요청 처리 경로가 아닌 운영 검증 도구다.

## 계약과 테스트

- `contracts/memory/`의 `http-node-v1`, `mcp-node-v1`, `auth-node-v1`, `oauth-node-v1`은 실제 Node 서버를 임시 loopback 포트에 띄워 인증·조직·scope 검사 순서와 응답을 골든으로 고정한다. 기본은 `--check`이고 원본 변경을 검토했을 때만 `--write`로 갱신한다. 실험용 Go 구현이 이 골든으로 대조된다([골든 계약 fixture](../testing/contracts-and-goldens.md)).
- 단위 테스트: `cd packages/memory && npm test`, `npm run typecheck`.
- PostgreSQL 통합 테스트는 `DATABASE_URL`, pgvector 통합 테스트는 `PGVECTOR_TEST_URL`을 명시해야 실행된다. 루트 `.github/workflows/memory.yml`이 일회용 서비스 컨테이너로 이를 실행한다.

## 관련 페이지

- [루트 CLI와 제품 수명 주기](../architecture/root-cli.md)
- [영속 메모리 구조와 데이터 흐름](architecture.md)
- [운영 가이드](../operations/guide.md)
- [골든 계약 fixture](../testing/contracts-and-goldens.md)
