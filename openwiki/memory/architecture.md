---
type: component
title: 영속 메모리 구조와 데이터 흐름
description: packages/memory(akasha-mcp)의 계층 구조, 조직 범위 규칙, 쓰기 경로(비밀 거부 → PostgreSQL 원본 → 청크 → write-ahead outbox → 벡터 색인)와 단일 세션 쓰기 범위, 하이브리드 검색 경로, 압축·복원, 목표 실행, 엔티티 그래프, 기억 재확인, migration을 설명한다.
tags: [memory, postgres, vector-index, outbox, multi-tenant, migrations]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-11460ebad7dd08775784be14
    resource: repo://.github/workflows/memory.yml
  - id: openwiki-source-bb54fa95cdb0855cf128ec7d
    resource: repo://docs/memory-reuse.md
  - id: openwiki-source-52ce65154019d8ecbd42faba
    resource: repo://packages/memory/docs/architecture.ko.md
  - id: openwiki-source-9bd5738e5f1d85a417694f41
    resource: repo://packages/memory/package.json
  - id: openwiki-source-089aa9b9319e5a7901ca332e
    resource: repo://packages/memory/src/application/indexing/canonical-indexing.ts
  - id: openwiki-source-1f2c99047a519003a085acf1
    resource: repo://packages/memory/src/application/tools/goal-run-handlers.ts
  - id: openwiki-source-920aa8a46e1987978ca7da51
    resource: repo://packages/memory/src/domain/policies/assert-organization-id.ts
  - id: openwiki-source-417a4ecd26c0a919abfa4145
    resource: repo://packages/memory/src/infrastructure/postgres/migrate.ts
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 영속 메모리 구조와 데이터 흐름

`packages/memory`는 TypeScript 패키지 `akasha-mcp`이며 Ariadne의 영속 메모리 서비스다. PostgreSQL이 원본 저장소이고, 벡터 색인(Qdrant 또는 pgvector)은 PostgreSQL에서 다시 만들 수 있는 파생 데이터다. 메모리·목표 실행·엔티티 언급·검색·압축은 하나의 bounded context로, 같은 모델과 조직 권한 규칙을 공유한다. HTTP·MCP 인터페이스와 운영 명령은 [메모리 인터페이스와 운영](interfaces-and-operations.md)에 있다.

## 계층

| 위치 | 책임 |
| --- | --- |
| `src/domain/model/` | 메모리, 출처, 목표 실행, 압축, 벡터 값 |
| `src/domain/policies/`, `src/domain/evaluation/` | 비밀 거부, 범위 검증, 청크 분할, 순위, 중복 탐지, 시간 감쇠, 결정론적 평가 지표 |
| `src/application/contracts/`, `src/application/ports/` | 전송 방식과 무관한 명령·결과, 저장소·임베딩·벡터·쓰기 포트 |
| `src/application/tools/`, `usecases/`, `indexing/` | 도구 동작, 검색, 원본 인덱싱, 압축, 복원, 재시도 |
| `src/infrastructure/` | PostgreSQL SQL과 세션, 벡터·임베딩 어댑터, 파일, 설정 |
| `src/interfaces/` | HTTP·MCP 계약, 인증, CLI·운영 명령, worker 타이머 |
| `src/composition/runtime/` | 제공자 선택과 서비스·registry·worker 연결 |

domain은 domain만, application은 domain과 application만 import한다. `packages/memory/architecture-map.json`이 운영 파일마다 계층과 컨텍스트를 지정하고, `tests/architecture`의 TypeScript AST 검사가 이를 확인한다. 이 패키지에는 제품 dispatcher나 자동 복구 런타임이 없다.

## 조직 범위

레코드를 가진 모든 테이블에 `organization_id TEXT NOT NULL`이 있고, 읽기·쓰기 SQL은 조직 조건을 포함한다.

- 검색(`retrieveMemory`), 목록(`listMemory`), 벡터 결과 hydrate(`getMemoryRecordsByIds`)는 `organizationId`가 없으면 `assertOrganizationId`가 오류를 던진다. 운영자가 `LEGACY_ANONYMOUS_SEARCH=true`를 설정한 경우만 예외다.
- `MEMORY_API_TOKENS`의 `token:org` 형식으로 토큰을 조직에 묶으면, 토큰의 조직이 body·헤더 값보다 우선하고 불일치는 403이다.
- 조직 필터는 벡터 백엔드 쿼리와 PostgreSQL hydrate 양쪽에 적용한다. 벡터 백엔드가 다른 조직의 point를 반환해도 PostgreSQL join에서 걸러진다.
- 압축 적용 시 보관 행의 `organization_id`는 호출자 토큰이 아니라 삭제한 원본 행에서 가져온다.

## 쓰기 경로

```text
add_memory → writeCanonicalMemory
  1. content·title·summary 비밀 검사 (발견 시 어떤 저장도 하지 않고 카테고리만 담은 오류)
  2. PostgreSQL: sources, memory_records, 엔티티 언급
  3. PostgreSQL: memory_chunks
  4. PostgreSQL: ingest_jobs를 pending으로 기록 (write-ahead)
  5. 임베딩 계산 → 벡터 색인 upsert
  6. ingest_jobs를 completed로 기록
```

- **write-ahead outbox**: 청크가 커밋된 뒤 벡터 색인에 접근하기 전에 `markQdrantPending`으로 재시도 시각을 예약한다. 그 사이 프로세스가 죽으면 job이 pending으로 남고, opt-in ingest sweeper(`INGEST_SWEEP_ENABLED`)가 이미 커밋된 청크를 다시 색인한다. 프로세스 안의 오류는 원본 레코드를 지워 CASCADE로 청크·job까지 함께 정리하므로 `add_memory`의 성공·실패 의미는 바뀌지 않는다.
- **단일 세션 쓰기 범위**: `MemoryWriteCoordinator`는 record, archive, create, restore 작업을 제공한다. PostgreSQL 구현은 세션 하나를 예약하고 그 세션으로 쓰기 범위의 모든 저장소와 pgvector 어댑터를 만든다. advisory lock, 트랜잭션, 인덱싱 의도, 보상 처리, 벡터 정리가 같은 범위에 있다. 일반 SQL 실행기를 유스케이스에 넘기면 이 보장이 사라지므로 application은 타입이 있는 저장소와 쓰기 범위만 받는다.
- **point ID**: `buildVectorPoint`는 양의 정수 chunk ID에서 결정론적 UUIDv8 형태 ID를 만든다. Qdrant와 pgvector가 같은 ID를 쓰므로 재시도·재색인에도 안정적이다.

## 검색 경로

`search_memory`는 활성 벡터 백엔드의 범위 필터 유사도 검색과 PostgreSQL 어휘 후보를 합쳐 메모리 안에서 순위를 매긴다.

- 어휘 검색은 GIN 인덱스가 있는 생성 컬럼 `search_vector`와 `ts_rank_cd`를 쓰고, 정확한 경로·환경 변수·짧은 코드 토큰을 위해 부분 문자열 검색도 유지한다.
- 쓰기 시점에 코드 심볼·경로·URL·날짜·고유 명사 같은 엔티티 언급을 `entities`, `memory_entity_mentions`에 저장하고, 같은 레코드 안의 동시 언급과 날짜 문맥은 `entity_relationships`에 저장한다. 어휘 검색은 이 그래프를 정확 일치 보강 경로로 쓴다.

## 압축과 복원

- `compact_memory dryRun=false`는 `applyCompaction`을 실행한다. 조직별 기본 시간당 1회 제한, UUID idempotency key, 후보마다 원본 삭제와 `memory_archive` 삽입을 한 CTE로 처리하고 `updated_at <= planGeneratedAt` 조건으로 계획 이후 바뀐 행을 건드리지 않는다. 그다음 벡터 point를 지운다. 벡터 삭제가 실패하면 `pending`으로 남겨 sweeper가 정리한다.
- PostgreSQL을 먼저 커밋하므로 중간에 죽으면 고아 벡터가 남을 수 있고, sweeper가 이를 맞춘다. 반대 순서면 살아 있는 레코드가 지워진 벡터를 가리키게 된다.
- cleanup sweeper는 `FOR UPDATE SKIP LOCKED`로 pending 보관 행을 가져가며 재시도 시각을 짧게 미룬다. worker가 죽어도 그 시간이 지나면 다시 처리 대상이 된다.
- `unarchive_memory`는 원래 시각과 `source_id`를 보존해 새 ID로 원본을 다시 만들고, 청크·임베딩·벡터를 다시 생성한다. 임베딩 수가 청크 수와 다르면 그 보관 항목만 실패로 보고한다. 항목별 결과를 `outcomes[]`로 돌려준다.

## 목표 실행

`goal_runs`와 `goal_run_iterations` 테이블이 목표, 종료 조건, 순서 있는 반복 기록, 완료·포기 메모를 저장한다. 도구는 `start_goal_run`, `record_iteration`, `get_goal_run`, `list_goal_runs`, `complete_goal_run`, `abandon_goal_run`, `build_goal_context`다. `memory_records.goal_run_id`로 진행 중인 목표 실행에 묶인 기억은 압축에서 보호된다. 이것은 기록 저장소이며 목표를 자동 실행하는 런타임이 아니다.

## 기억 재확인과 정정 영향

- `update_memory`의 선택 필드 `revalidation`에 재확인 방법(실행 명령이 아닌 설명 문장), 계기, 연결한 내용 digest, 보고된 출처 관측, 의존 기억, 파생 산출물을 저장한다. 바꾸거나 지울 때는 마지막으로 읽은 `expectedRecordDigest`가 필요하고, 저장소가 같은 트랜잭션에서 행을 잠그고 대조한다. 충돌은 HTTP 409다.
- 조회 결과의 `bindingMatchesRecord`(설명이 현재 본문에 연결되어 있는지)와 `sourceCurrentness`(외부 원본이 최신인지)는 별개이며, 후자는 항상 `unknown`, 근거는 `reported`다.
- `inspect_memory_impact`는 같은 조직·범위에서 등록된 의존 관계를 거꾸로 따라가 다시 살필 기억과 파생 산출물을 돌려준다. 빈 결과는 "등록된 영향이 없다"는 뜻일 뿐이다.
- 기억 하나의 효용 비교는 오프라인 평가 도구가 맡는다([오프라인 평가](../evaluation/offline-evaluation.md)).

## 벡터 백엔드와 임베딩

| 설정 | 값 | 비고 |
| --- | --- | --- |
| `VECTOR_BACKEND` | `qdrant`(기본) | `QDRANT_URL`, `QDRANT_API_KEY` 필요 |
| | `pgvector` | 기존 PostgreSQL pool 재사용, 두 번째 서비스 불필요 |
| `EMBEDDING_PROVIDER` | `transformers`(기본) | 로컬 ONNX, `Xenova/all-MiniLM-L6-v2`, 384차원. 첫 호출에 모델을 받는다 |
| | `openai` | `text-embedding-3-small`, 1536차원, `OPENAI_API_KEY` 필요 |
| | `local` | 결정론적 SHA-256 해시 384차원. 의미 검색이 필요 없는 CI·오프라인용 |

백엔드나 임베딩 제공자를 바꾸면 차원과 의미가 달라지므로 `reindex_memory`로 다시 색인해야 한다.

## Migration

`src/db/migrations/`에 `001`부터 `016`까지 있고, `src/infrastructure/postgres/migrate.ts`의 `MIGRATION_FILES`가 적용 목록의 기준이다. 모두 `IF NOT EXISTS` 형태로 다시 실행해도 안전하다. 주요 항목은 ingest outbox(`007`), 보관 재시도(`009`), 전문 검색(`010`), 엔티티 시간 그래프(`011`), 거버넌스 태그(`012`), 목표 실행(`013`, `014`), 큐 지표 인덱스(`015`), 재확인 메타데이터(`016`)다. `src/db/schema.sql`은 예전 SQLite 산출물이며 현재 스키마가 아니다. 배포할 때는 새 코드를 시작하기 전에 migration을 적용한다.

## 검증

```sh
cd packages/memory
npm test
npm run typecheck
npm exec -- vitest run tests/architecture
```

실제 PostgreSQL·pgvector 동작은 명시적인 테스트 환경 변수가 필요한 통합 테스트로만 확인되며, 루트 CI의 `memory.yml`이 일회용 서비스로 실행한다. 단위 테스트나 구조 검사 통과가 이를 대신하지 않는다([검증 게이트와 CI](../testing/verification-and-ci.md)).

## 관련 페이지

- [메모리 인터페이스와 운영](interfaces-and-operations.md)
- [아키텍처 개요와 경계 검사](../architecture/overview.md)
- [오프라인 평가](../evaluation/offline-evaluation.md)
- [골든 계약 fixture](../testing/contracts-and-goldens.md)
