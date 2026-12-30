> [English](configuration.md) | **한국어**

# 설정 레퍼런스

Akasha는 환경 변수만으로 설정됩니다. 설정 파일이나 런타임 플래그가
없습니다. 이 문서는 프로젝트가 읽는 모든 변수의 정식 레퍼런스입니다.

복사해서 쓰는 템플릿은 repo 루트의 [.env.example](../.env.example) 참고.
`install.sh` wrapper가 첫 실행 시 그 템플릿에서 `.env` 를 자동 생성합니다.

## 설정 흐름

```
.env (사용자 파일)
   ├─→ docker compose 치환            (compose.yaml의 ${VAR:-default})
   └─→ Node process.env               (src/config.ts에서 읽음)
```

Postgres / Qdrant 컨테이너 안의 모든 것은 compose 레이어에서 옵니다. Node
앱은 `src/config.ts` 의 `resolveServiceConfig` 를 통해 `process.env` 를 직접
읽습니다. `compose up` 에 전달된 값은 양쪽 모두에 전파됩니다.

## 검증 동작

**필수**로 표시된 변수는 누락 / invalid 시 시작 시 throw 합니다. 의도적입니다 —
정의되지 않은 값으로 silently 실행하는 것보다 fail-closed 가 낫습니다.
선택 변수는 미설정 시 문서화된 기본값을 쓰지만, 명시적으로 설정한
whitespace-only 값은 invalid 입니다.

`MEMORY_API_TOKENS` 와 OAuth token validation이 모두 없는 상태에서
non-loopback 호스트 (`HOST=0.0.0.0`, `HOST=10.x.x.x` 등) 바인딩도
fail-closed gate가 거부합니다 — 실수로 zero-auth public 노출되는 것을
막습니다.

## 필수

| 변수 | 기본값 | 메모 |
|---|---|---|
| `MEMORY_API_TOKENS` | — | 콤마 구분 static bearer 토큰. non-loopback 바인딩에서는 OAuth token validation을 설정하지 않았다면 필수. 아래 [Auth](#auth) 참고. |

`OPENAI_API_KEY` 는 기본 동작에 **필수가 아닙니다**. 기본 임베딩 provider 는
`transformers` (무료 로컬 ONNX) 입니다. `EMBEDDING_PROVIDER=openai` 로 설정한
경우에만 `OPENAI_API_KEY` 를 지정하세요. [Embedding](#embedding) 섹션 참고.

## Postgres

compose 번들 Postgres가 기본. 외부 인스턴스를 쓰려면 `DATABASE_URL` 과
`COMPOSE_DATABASE_URL` 을 그 주소로 설정합니다.

| 변수 | 기본값 | 메모 |
|---|---|---|
| `DATABASE_URL` | (계산됨) | 호스트에서 실행하는 명령이 쓰는 전체 URL. `POSTGRES_*` 보다 우선. compose의 `app` 컨테이너는 읽지 않습니다. |
| `COMPOSE_DATABASE_URL` | `POSTGRES_*` 로 만듦 | compose의 `app` 컨테이너가 쓰는 전체 URL. |
| `MIGRATION_DATABASE_URL` | (없음) | `Ariadne memory migrate` (`npm run db:migrate`) 전용이며 `DATABASE_URL` 보다 먼저 씁니다. 서비스가 [권한이 적은 사용자](security.ko.md#데이터베이스-사용자)로 돌 때 테이블 소유자를 넣으세요. |
| `POSTGRES_USER` | `memory` | |
| `POSTGRES_PASSWORD` | (없음) | `compose.yaml` 에 필수. `./install.sh` 가 생성. |
| `POSTGRES_DB` | `memory_os` | |
| `POSTGRES_HOST` | `127.0.0.1` (호스트 프로세스) / `postgres` (compose) | |
| `POSTGRES_PORT` | `5432` | |
| `PG_POOL_MAX` | `10` | Node process pool당 최대 연결 수. Postgres connection 용량이 충분할 때만 늘리세요. 쓰기는 이 중 절반까지만 씁니다. [Qdrant와 OpenAI 호출](#qdrant와-openai-호출)을 보세요. |
| `PG_IDLE_TIMEOUT_MS` | `30000` | idle client를 닫기 전 대기 시간(ms). |
| `PG_CONNECT_TIMEOUT_MS` | `5000` | 새 pool connection을 얻기 전까지 기다리는 시간(ms). |
| `PG_KEEPALIVE_DELAY_MS` | `30000` | 이만큼(ms) 조용하면 TCP keep-alive로 상대가 살아 있는지 확인합니다. |
| `PG_STATEMENT_TIMEOUT_MS` | `30000` | 이보다 오래(ms) 실행되는 문장을 Postgres가 취소합니다. |
| `PG_LOCK_TIMEOUT_MS` | `10000` | 이보다 오래(ms) lock을 기다리는 문장을 Postgres가 취소합니다. 다른 쓰기가 같은 기억을 바꾸고 있을 때가 그 예입니다. 호출자는 503을 받고 다시 시도하면 됩니다. |
| `PG_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `60000` | 트랜잭션을 연 채 이보다 오래(ms) 아무 문장도 보내지 않는 세션을 Postgres가 닫습니다. |
| `PG_QUERY_TIMEOUT_MS` | `PG_STATEMENT_TIMEOUT_MS` + `5000` | 이보다 오래(ms) 쿼리에 답이 없는 연결을 서버가 버리고 새 연결을 엽니다. |

compose 관리 Postgres 사용 시 `DATABASE_URL` 은 `POSTGRES_*` 부분에서
자동 빌드됩니다 (네트워크 내부 host=`postgres`). 호스트에서 마이그레이션
스크립트 실행 시 `install.sh` 가 host를 `127.0.0.1:5432` 로 다시 씁니다.

`PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, `PG_CONNECT_TIMEOUT_MS` 는 runtime
service와 migration이 사용하는 Node Postgres client pool을 조정합니다.
일반 십진수 양의 정수만 허용하며, whitespace, 소수, scientific notation,
prefix가 붙은 숫자 형식은 시작 시 거부됩니다.

### 시간 제한

`PG_KEEPALIVE_DELAY_MS` 부터 아래 설정은 `0` 부터 `2147483647` 까지의 정수를
받습니다. `0` 은 그 제한을 끕니다.

제한은 요청에 답하는 연결과 sweeper의 연결에 적용됩니다. migration, 시작할 때의
인덱스 준비, `reindex_memory` 는 몇 분씩 걸릴 수 있습니다. 그래서 서버 프로세스마다
이런 제한이 없는 연결을 최대 두 개 더 씁니다. `npm run db:migrate` 와 `pg_dump` 에도
제한이 없습니다.

스키마를 바꾸는 migration은 테이블을 최대 5초 기다리고, 뒤에 밀린 쿼리를 보낸 다음 다시
시도합니다. 모두 5번 시도합니다. 그래도 안 되면 아무것도 바꾸지 않고 오류로 끝납니다. 백업이나
다른 긴 트랜잭션이 끝난 뒤 다시 시작하세요. 다른 migration을 기다리는 시간에는 제한이
없습니다.

### 암호화된 연결

데이터베이스가 다른 컴퓨터에 있으면 `DATABASE_URL` 에 `?sslmode=verify-full` 을 붙이고
`QDRANT_URL` 에는 `https` 주소를 쓰세요. 빠져 있으면 프로세스가 시작할 때 경고
(`connection.plain_text`)를 남깁니다. 이 컴퓨터, `host.docker.internal`, `postgres` 처럼 점이
없는 이름에는 경고하지 않습니다. 점이 없는 이름은 같은 네트워크의 컨테이너로 봅니다. 사설
인증 기관을 쓰면 `&sslrootcert=/path/to/ca.pem` 을 더하세요.

네트워크가 아무 신호 없이 끊기면 데이터베이스 호스트는 자기 쪽 TCP keep-alive가
알아챌 때까지 끊긴 세션과 그 lock을 붙잡고 있습니다. Linux에서는 Postgres의
`tcp_keepalives_idle` 을 줄이지 않으면 두 시간쯤 걸립니다.

### PgBouncer

session pooling을 쓰세요. 서버는 여러 문장에 걸쳐 advisory lock을 잡고 있는데,
transaction pooling에서는 이 lock이 깨집니다.

서버는 연결할 때 statement, lock, idle-in-transaction 제한을 함께 보냅니다.
`pgbouncer.ini` 에서 허용하기 전에는 PgBouncer가 연결을 거부합니다
(`unsupported startup parameter`).

```ini
ignore_startup_parameters = statement_timeout,lock_timeout,idle_in_transaction_session_timeout
```

세 설정을 `0` 으로 두어도 됩니다. 두 경우 모두 Postgres는 세 제한을 적용하지
않습니다. `PG_QUERY_TIMEOUT_MS` 는 그대로 동작합니다.

## 벡터 백엔드

| 변수 | 기본값 | 메모 |
|---|---|---|
| `VECTOR_BACKEND` | `qdrant` | `qdrant` (기본) 또는 `pgvector`. `pgvector` 선택 시 벡터를 Postgres 에 저장 — Qdrant 서비스 불필요, Qdrant 자격증명도 불필요. 백엔드 전환 시 `reindex_memory` 필수. |

### pgvector — 관리자 사전 요건

`VECTOR_BACKEND=pgvector` 사용 시 앱 시작 전에 Postgres `vector` 확장이 설치되어 있어야 합니다. 앱은 부팅 시 확장 존재 여부를 확인하고 없으면 명확한 에러를 던집니다 — 앱 자체적으로 `CREATE EXTENSION` 을 실행하지 **않습니다** (슈퍼유저 권한 필요, 앱 role에는 보통 없음).

**Docker / 로컬** (`pgvector/pgvector:pg16` 이미지에 확장 포함; `postgres` 슈퍼유저로 실행):

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

**RDS / Cloud SQL / Supabase**: 관리형 확장 패널 또는 일회성 슈퍼유저 마이그레이션 스크립트로 활성화. Supabase 신규 프로젝트는 기본 활성화됨. RDS 는 `rds_superuser` 권한으로 마이그레이션 실행.

확장이 존재하면 테이블과 인덱스는 앱 role이 만듭니다 (테이블 소유자 권한으로 충분). [권한이 적은 서비스 사용자](security.ko.md#데이터베이스-사용자)를 쓰면 migrate 명령이 만듭니다.

## Qdrant

Qdrant 변수는 `VECTOR_BACKEND=qdrant` (기본값) 일 때만 필요합니다.

| 변수 | 기본값 | 메모 |
|---|---|---|
| `QDRANT_URL` | `http://localhost:6333` | 호스트에서 실행하는 명령이 쓰는 주소. compose의 `app` 컨테이너는 `COMPOSE_QDRANT_URL` 이 없을 때만 이 값을 씁니다. |
| `COMPOSE_QDRANT_URL` | `http://qdrant:6333` | compose의 `app` 컨테이너가 쓰는 주소. 외부 Qdrant를 쓰면 두 값을 모두 그 주소로 설정합니다. |
| `QDRANT_API_KEY` | (없음) | `compose.yaml` 에 필수. `./install.sh` 가 생성. |
| `QDRANT_COLLECTION_NAME` | `memory_chunks_v1` | 버전 bump 시 reindex 필요. |

프로세스가 Memory 서비스를 처음 열 때 collection의 `organization_id`에
`is_tenant: true` keyword payload index가 있는지 확인하고 없으면 만듭니다.
HTTP 서버는 첫 tool 호출 때, sweeper를 켰다면 listen 직후에 하고, CLI는 명령마다
합니다. Qdrant 1.11 이상과 collection index를 관리할 수 있는 key나 JWT(전체 권한
key 또는 collection `rw`)가 필요합니다. compose와 CI는 v1.13.2와 전체 권한 key를
씁니다. 요청이 실패하면 `vector.open_failed` 로그를 남기고, 기억을 글자로만 저장·검색하며,
다음 호출 때 요청을 다시 보냅니다. 권한만 없는 경우 `/readyz`는 Qdrant를 정상으로
보고합니다. 새 collection은 point를 쓰기 전에 index를 받습니다. 이전 snapshot에서
복원한 collection을 포함해 기존 collection은 서비스를 다음에 열 때 index를
받습니다. Qdrant는 저장된 payload로 index를 만들므로 다시 올리거나 reindex할
필요가 없고, 첫 tool 호출은 index가 끝날 때까지 기다립니다. 이후에도 같은 요청을
보내며, Qdrant는 이미 같은 index가 있는 segment를 건너뜁니다. 운영자가 이
index의 schema를 `on_disk` 등으로 바꿔 두었다면 다음에 열 때 위 schema로
바뀝니다.

이 index가 있으면 Qdrant가 organization별 point 수를 정확히 세고, 작은
organization의 point를 모든 point의 payload를 확인하지 않고 바로 읽습니다.
Qdrant는 한 segment 안의 point 수가 full-scan 기준(384차원에서 약 6,700개)보다
많은 organization마다 HNSW 연결을 더 만들지만, segment의 graph를 만들 때만
만듭니다. 이 연결이 없으면 큰 segment에서 비중이 작은 organization은 recall을
대부분 잃을 수 있습니다. 로컬 Qdrant v1.13.2에서 107,005개 point를 segment
하나에 둔 시험에서 7,500개와 10,000개 point의 organization은 index가 없을 때
recall@10이 0~0.11, point를 넣기 전에 index가 있었을 때 1.0이었습니다. 이보다
작은 organization은 두 경우 모두 1.0이었습니다. segment의 4분의 1인 25,000개
point의 organization은 0.18~0.71에서 0.76~0.86으로 올랐지만 1.0에는 닿지
않았습니다.

시작할 때 index를 받은 기존 collection은 예전 graph를 그대로 쓰므로 recall이
바뀌지 않습니다. graph를 그 자리에서 다시 만들려면 `payload_m`을 collection의
`m`(기본값 16)으로 설정합니다. `payload_m`이 이미 그 값이면 이 요청은 아무것도
바꾸지 않습니다.

```bash
curl -fsS -X PATCH "$QDRANT_URL/collections/$QDRANT_COLLECTION_NAME" \
  -H "api-key: $QDRANT_API_KEY" -H 'Content-Type: application/json' \
  -d '{"hnsw_config": {"payload_m": 16}}'
```

그러면 Qdrant가 background에서 segment를 다시 만듭니다. 107,005개 point의 시험
collection은 약 32초 걸렸습니다.

데이터베이스는 만들 때의 비밀번호를 계속 씁니다. 바꾸려면 먼저
`ALTER ROLE memory PASSWORD '...'` 를 실행하고 `POSTGRES_PASSWORD` 를 고치세요.

## Qdrant와 OpenAI 호출

| 변수 | 기본값 | 메모 |
|---|---|---|
| `REMOTE_CALL_TIMEOUT_MS` | `10000` | Qdrant나 OpenAI embeddings API 호출 하나가 걸려도 되는 시간(ms). `1` 부터 `600000` 까지의 정수. |

실패하거나 너무 오래 걸린 OpenAI 호출은 한 번만 다시 합니다. OpenAI가 더 오래
기다리라고 해도 두 번을 합쳐 이 시간의 두 배를 넘지 않습니다. Qdrant 호출은 다시
하지 않지만, [ingest sweeper](#ingest-sweeper)가 인덱싱을 다시 합니다. 서비스를 열 때
collection을 준비하는 호출은 각각 30초까지 기다립니다.

쓰기는 이 호출을 기다리는 동안 Postgres 연결을 잡고 있습니다. 모든 쓰기를 합쳐
`PG_POOL_MAX` 의 절반까지만 쓰므로, Qdrant나 OpenAI가 멈춰도 Postgres만 읽는 호출은
빈 연결을 얻습니다. 그러려면 `PG_POOL_MAX` 가 2 이상이어야 합니다. 나머지 쓰기는
차례를 기다리고, 30초가 지나면 503을 받으며 다시 시도하면 됩니다.

## 서버 바인드 (HTTP API)

| 변수 | 기본값 | 메모 |
|---|---|---|
| `HOST` | `127.0.0.1` | 바인드 인터페이스. `0.0.0.0` 은 외부 노출 — `MEMORY_API_TOKENS` 또는 OAuth token validation과 함께 사용. |
| `PORT` | `8787` | 1부터 65535까지의 plain decimal integer. |
| `NODE_ENV` | unset | `production` 시 connection pooling 기본값 활성. |

## Embedding

| 변수 | 기본값 | 메모 |
|---|---|---|
| `EMBEDDING_PROVIDER` | `transformers` | `transformers` (무료 로컬 ONNX, 기본값), `openai` (유료 API), 또는 `local` (CI용 결정론적 스텁). |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | 1536-dim. 변경 시 reindex 필요. |
| `TRANSFORMERS_EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | Hugging Face ONNX 모델 id. 기본 모델은 384차원이고 고정된 revision을 받으며, 다른 모델은 `EMBEDDING_DIMENSIONS`도 맞춰야 합니다. |
| `EMBEDDING_DIMENSIONS` | `384` | `transformers` / `local` provider의 일반 십진수 양의 정수 벡터 크기. |
| `EMBEDDING_MODEL` | `local-deterministic-v1` | `EMBEDDING_PROVIDER=local` 일 때만 의미. |

Transformer 청커는 특수 토큰을 포함한 실제 모델 토큰 수를 세고, 설정된 청크 목표와 토크나이저 한도 중 작은 값을 사용합니다. 기본 모델의 현재 입력 한도는 512토큰입니다. 원문 UTF-16 위치와 제한된 겹침을 보존하며, 다른 provider의 기존 분할 방식은 유지합니다. 검색 질의와 직접 임베딩 입력은 모델 한도 안에 들어가야 하며, 초과하면 명시적인 오류를 반환합니다.

### Provider 선택 — 비용 vs. 품질 vs. 셋업

| Provider | 비용 | 의미 검색 품질 | 셋업 |
|---|---|---|---|
| `openai` | 유료 API; [가격표](https://openai.com/api/pricing) 참고 | 사용할 데이터로 평가 필요 | `OPENAI_API_KEY` 설정 |
| `transformers` | 임베딩 API 요금 없음; 로컬 CPU/RAM 사용 | 모델·언어·데이터에 따라 다름; 아래 실측 한계 참고 | 프로젝트가 설치 (`@huggingface/transformers`); 모델 파일은 처음 사용할 때 다운로드 |
| `local` | 무료 | **없음 — 의미 없음**, 정확 일치만 | 셋업 불필요, 단 실제 검색에는 부적합 |

기본 모델은 `Xenova/all-MiniLM-L6-v2`이며 ONNX로 로컬 실행합니다.
모델 캐시는 설치된 Transformers.js 런타임의 `env.cacheDir`가 소유합니다.
Node에서는 보통 라이브러리 설치 위치의 `.cache`입니다. 오프라인 배포를
준비할 때는 대상 런타임에서 실제 경로를 먼저 확인하세요.

**provider 변경은 reindex 필수** — 다른 vector dimension / 컨텐츠 의미는
호환되지 않는 Qdrant point를 만듭니다. 변경 후 `reindex_memory` MCP 도구
또는 `POST /v1/memory/reindex` 실행. `openai`와 `transformers` 사이의 전환
절차는 [docs/migrations/openai-to-transformers.ko.md](migrations/openai-to-transformers.ko.md)
참고 (Qdrant collection 을 새 차원으로 재생성하는 `curl`
명령 포함).

<a id="multilingual-retrieval"></a>
### 실험용 다국어 검색

기본 모델은 한국어·일본어·중국어 및 교차 언어 질문 18개 중 9개를 놓쳤습니다.
Multilingual MPNet은 모두 top5에 찾았지만 중국어 청구 파일 질문 한 건에서
감사 파일을 먼저 반환했습니다. 엄격한 언어 방향별 품질 판정은 **RED**입니다.
질문과 정답은 `tests/eval/fixtures/queries-multilingual.json`에, 판정 기준은
`tests/eval/retrieval.eval.test.ts`의 `MULTILINGUAL_REQUIREMENTS`에 있습니다.

기존 provider 설정으로 별도의 Qdrant 인덱스에서 시험할 수 있습니다.

```dotenv
VECTOR_BACKEND=qdrant
EMBEDDING_PROVIDER=transformers
TRANSFORMERS_EMBEDDING_MODEL=Xenova/paraphrase-multilingual-mpnet-base-v2
EMBEDDING_DIMENSIONS=768
QDRANT_COLLECTION_NAME=memory_multilingual_experiment_v1
```

새 collection 이름을 사용하세요. 일반 조회·쓰기를 멈춘 상태에서 필요한 모든
조직과 project/user 범위를 원본 레코드로 재색인하고, 완료를 확인한 뒤 조회를
엽니다. 기존 384차원 collection에는 이 벡터를 저장할 수 없습니다. 이전 인덱스는
복귀용으로 보존하세요. 모델 이름 변경만으로 벡터가 이관되지는 않습니다.
검색 결과는 Qdrant에서 측정했습니다. pgvector와 기존 인덱스 전환·복귀 절차는
이 실험에서 검증하지 않았습니다.

기본 모델을 바꾸지 않는 선택적 실험입니다. 방향별 두 질문은 소규모 smoke 평가이며
광범위한 언어 품질 보장이 아닙니다. [모델 설명](https://huggingface.co/sentence-transformers/paraphrase-multilingual-mpnet-base-v2)도 참고하세요.
검색 결과만으로 이 모델의 반복 판정이나 의미 중복 정리 임계값이 검증되지는 않습니다.
의미 중복 정리는 비활성 상태로 두고, 반복 판정은 자동화에 쓰기 전에 따로 확인하세요.

## Auth

`MEMORY_API_TOKENS` 는 콤마 구분 bearer 토큰 리스트. 각 토큰은 `:` 문법으로
organization에 옵션 바인딩 가능:

토큰 값 자체에는 `:` 를 넣지 마세요. Akasha는 항목을
`token`, `token:org`, `token:org:role` 로 읽고, 다른 형식은 시작할 때 거부합니다.

```bash
# 단일 토큰, 어느 org든:
MEMORY_API_TOKENS=dev-token

# 다중 토큰 로테이션 (둘 다로 배포 → 클라이언트 로테이션 → 옛날 거 제거):
MEMORY_API_TOKENS=old-token,new-token

# Org 바인딩 (멀티-테넌트): 각 토큰은 바인딩된 org만 read/write.
MEMORY_API_TOKENS=alpha-token:dev-team,beta-token:finance-team

# 혼합:
MEMORY_API_TOKENS=alpha-token:dev-team,legacy-token

# 역할 지정:
MEMORY_API_TOKENS=agent-token:dev-team:write,operator-token:dev-team:admin
```

토큰은 `openssl rand -hex 32` 의 출력처럼 길고 무작위인 값을 쓰세요. 감사 기록은 토큰을 짧은
해시로 표시하므로, 짧거나 흔한 토큰은 그 해시로 추측할 수 있습니다. Non-loopback
호스트에서 토큰이 32자보다 짧거나 조직이 없으면 시작할 때 `auth.weak_tokens` 경고를
남깁니다. Static token은 기계가 쓰는 용도이고, 사람은 OAuth로 로그인하게 하세요.

### 토큰 역할

| 역할 | 부를 수 있는 도구 |
| --- | --- |
| `read` | 검색, 목록, 그래프와 영향, context pack, goal run 읽기, 압축 미리 보기 |
| `write` | 위에 더해 기억 저장과 goal run 기록 |
| `admin` | 수정, 삭제, 태그, 보관 해제, 재색인, 압축 적용, 감사 기록을 포함한 모든 도구 |
| 없음 | `admin` 과 같음 |

역할을 넘는 호출은 `/v1/*` 와 `/mcp` 모두 **403** `insufficient_scope` 로 거부하고 감사 기록에 남깁니다. 역할은
OAuth scope와 같지만, `akasha:write` 만으로는 읽을 수 없다는 점이 다릅니다.

### 토큰 바꾸기

1. `openssl rand -hex 32` 로 새 토큰을 만들어 `MEMORY_API_TOKENS` 의 옛 토큰 옆에 같은 조직과
   역할로 넣습니다. 서버를 다시 시작하면(`docker compose up -d app`) 두 토큰이 모두 됩니다.
2. 모든 클라이언트에 새 토큰을 넣습니다.
3. 옛 토큰을 쓰는 클라이언트가 남지 않았는지 확인합니다. 감사 기록에는 토큰의 hash가 남습니다.

   ```bash
   printf 'token:%s\n' "$(printf %s "$OLD_TOKEN" | openssl dgst -sha256 -r | cut -c1-12)"
   ```

   이 값을 `actor` 로, 2번을 마친 시각을 `since` 로 넣어
   [`list_audit_log`](api-reference.ko.md#list_audit_log--감사-로그-읽기) 를 부르면 결과가 없어야 합니다.
4. `MEMORY_API_TOKENS` 에서 옛 토큰을 빼고 다시 시작합니다. 옛 토큰은 이제 **401** 을 받습니다.

토큰이 새어 나갔다면 4번을 먼저 하고 새 토큰은 그 뒤에 나눠 주세요. 그런 다음 옛 토큰의
`actor` 로 감사 기록을 읽어 그 토큰으로 무엇을 했는지 확인하세요.

설정된 콤마 리스트 안의 빈 항목은 거부됩니다. 앞/뒤 콤마, 반복 콤마,
whitespace-only 항목은 invalid 입니다. 전체 값을 비운
`MEMORY_API_TOKENS=` 는 loopback 로컬 개발에서 인증을 끌 때만 사용하세요.

토큰에 org 바인딩이 있을 때:
- 요청은 자동으로 `organizationId = <bound org>` 상속.
- 요청 body 또는 `x-organization-id` 헤더가 다르면 → `/v1/*` 는 **403**, `/mcp` 는 도구
  오류.

토큰에 바인딩이 없을 때 (legacy):
- `x-organization-id` 헤더를 쓰고, 없으면 body 또는 MCP 도구 인자의
  `organizationId` 를 사용. 헤더는 `/mcp` 에서도 똑같이 동작합니다.
- 둘 다 없으면 default-strict 가드가 명확한 에러로 차단 — 운영자가 (토큰
  org 바인딩 / 헤더 / body) 세 가지 수정 경로 중 하나를 선택하도록 안내.
  production 에서는 반드시 토큰을 org에 바인딩.
- 의도적인 단일 테넌트 설치 (org 추가 계획 없음) 의 경우 `.env` 에
  `LEGACY_ANONYMOUS_SEARCH=true` 명시 — 매 요청마다 플래그 읽어서 재시작
  없이 토글 가능. 이 플래그는 이제 **모든** 읽기 경로를 제어합니다:
  `retrieve_memory` (검색), `compact_memory` dry-run (`listMemory`),
  벡터 하이드레이션 단계 (`getMemoryRecordsByIds`). 플래그 없이 org 를
  생략하면 해당 읽기 호출이 운영 안내 에러를 던집니다.

### OAuth/OIDC protected-resource discovery 및 JWT 검증

Akasha는 MCP Streamable HTTP 클라이언트용 OAuth 2.0 Protected Resource
Metadata를 광고하고, 설정된 authorization server가 발급한 JWT access token을
검증할 수 있습니다. 정적 `MEMORY_API_TOKENS` 는 계속 동작합니다. HTTP
클라이언트는 설정된 static token 또는 issuer/audience/signature/expiry/scope
검증을 통과한 JWT 중 하나로 인증할 수 있습니다. Origin check와 rate limit도
계속 적용됩니다.

비활성화하려면 `MCP_OAUTH_AUTHORIZATION_SERVERS` 를 설정하지 마세요. 이 값이
설정되면 `MCP_OAUTH_RESOURCE_URL` 이 필수이며, 앱은 다음 metadata endpoint를
인증 없이 제공합니다:

- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/mcp`

그러면 401 응답의 `WWW-Authenticate` challenge에 `resource_metadata` 와 `scope` 가
들어가고, 요청이 토큰을 보냈으면 `error="invalid_token"` 도 들어갑니다. Metadata에는
authorization server를 적은 그대로 싣습니다. 마지막 `/` 까지 provider가 쓰는 issuer와
똑같이 적으세요.

OAuth access token은 다음 조건을 모두 만족할 때만 허용됩니다:
- `iss` 가 `MCP_OAUTH_AUTHORIZATION_SERVERS` 중 하나와 일치.
- `aud` 가 `MCP_OAUTH_RESOURCE_URL` 을 포함.
- Signature가 issuer의 JWKS로 검증됨.
- 만료 시각(`exp`)과 주체(`sub`)가 있음.
- `MCP_OAUTH_JWT_CLOCK_TOLERANCE_SECONDS` 허용치 안에서 만료/nbf 검증 통과.
- 요청한 tool에 필요한 scope 보유.

JWKS나 issuer metadata를 받지 못하면 OAuth 요청에 401이 아니라 **503**과
`Retry-After` 로 답합니다. 그래서 클라이언트가 멀쩡한 토큰을 버리지 않습니다.
정적 토큰은 계속 동작합니다. RFC 8414에 따라 metadata의 `issuer` 는 설정한
issuer와 같아야 합니다. 다르게 적는 provider라면 `MCP_OAUTH_JWKS_URLS` 를
설정하세요.

Scope:
- `akasha:read` — `search_memory`, `build_context_pack`,
  `list_memory`, `inspect_memory_graph`, `get_goal_run`, `list_goal_runs`,
  `build_goal_context`, `check_repeat_attempt`, `list_workspace_roots`,
  `classify_memory_candidate`, dry-run `compact_memory`.
- `akasha:write` — `add_memory`, `add_memory_interactive`,
  `start_goal_run`, `record_iteration`, `complete_goal_run`,
  `abandon_goal_run`.
- `akasha:admin` — `reindex_memory`, `unarchive_memory`, `list_audit_log`,
  `update_memory`, `delete_memory`, `tag_memory`, `dryRun: false` 인
  `compact_memory`.
- `akasha:memory` — 위 scope를 모두 만족하는 호환성 umbrella scope.

JWT에 `MCP_OAUTH_ORGANIZATION_CLAIM` (기본 `organization_id`) 이 비어 있지
않은 문자열로 있으면 Akasha는 이를 토큰-org 바인딩처럼 취급합니다. 요청은 해당
`organizationId` 를 자동 상속하고, body/header org가 충돌하면 똑같이 거부합니다. claim이 없는
JWT는 묶이지 않으며, 요청이 직접 조직을 적습니다. 조직이 둘 이상이면 모든 토큰에 claim이
들어가도록 identity provider를 설정하세요.

| 변수 | 기본값 | 메모 |
|---|---|---|
| `MCP_OAUTH_AUTHORIZATION_SERVERS` | unset → 비활성 | Authorization server issuer HTTPS URL 콤마 구분 목록. 설정하면 빈 항목은 거부됩니다. |
| `MCP_OAUTH_RESOURCE_URL` | 활성화 시 필수 | 외부에서 접근 가능한 public protected resource HTTPS URL. 보통 `https://.../mcp`. |
| `MCP_OAUTH_SCOPES` | `akasha:memory` | Metadata에는 배열로, challenge header에는 공백 구분으로 들어가는 콤마 구분 scope. 설정하면 빈 항목은 거부됩니다. |
| `MCP_OAUTH_JWKS_URLS` | issuer metadata에서 discovery | 선택적 HTTPS JWKS URL 콤마 구분 목록. 설정 시 authorization server마다 하나씩 제공하며 빈 항목은 거부됩니다. |
| `MCP_OAUTH_JWT_ALGORITHMS` | `RS256,RS384,RS512,PS256,PS384,PS512,ES256,ES384,ES512,EdDSA` | 허용할 JWS `alg` 값. 설정하면 빈 항목은 거부됩니다. |
| `MCP_OAUTH_JWT_CLOCK_TOLERANCE_SECONDS` | `60` | `exp` / `nbf` 검증 시 clock skew 허용치. |
| `MCP_OAUTH_JWT_TYPE` | unset | 선택적 JWT `typ` header 강제값. 예: `at+jwt`. 설정한다면 non-whitespace text가 필요합니다. Provider가 access token에 `at+jwt` 를 적는다면(RFC 9068) 설정하세요. 그러면 ID token을 거부합니다. Provider 호환성을 위해 기본은 미강제. |
| `MCP_OAUTH_ORGANIZATION_CLAIM` | `organization_id` | 존재할 때 org 바인딩으로 쓰는 JWT claim. 설정한다면 non-whitespace text가 필요합니다. |
| `MCP_OAUTH_JWKS_TIMEOUT_MS` | `5000` | JWKS와 issuer metadata 요청 하나의 시간 제한. |
| `MCP_OAUTH_RESOURCE_NAME` | unset | 선택적 human-readable `resource_name`. 설정한다면 non-whitespace text가 필요합니다. |
| `MCP_OAUTH_RESOURCE_DOCUMENTATION_URL` | unset | 선택적 HTTPS URL. Metadata의 `resource_documentation` 으로 노출. 설정한다면 non-whitespace text가 필요합니다. |

## 개인 / 단일 테넌트 사용

`organization_id` 는 단순한 문자열 라벨이며 "회사" 나 "계정" 개념이 아닙니다 —
별도 가입이나 사용자 시스템은 존재하지 않습니다. 레코드 보유 테이블은 org 를
생략한 쓰기를 `'default'` 로 저장하지만, 읽기 경로는 기본적으로 strict 입니다:
search/context-pack/compact 읽기에는 `organizationId` 를 전달하거나 토큰을 org에
바인딩하세요. 명시적으로 `LEGACY_ANONYMOUS_SEARCH=true` 를 설정한 경우에만
과거의 org-blind 읽기를 허용합니다. 1인 사용에서도 하나의 org 라벨을 정하고
일관되게 사용하세요.

격리 강도가 점점 높아지는 3가지 개인 사용 셋업:

| 사용 사례 | `MEMORY_API_TOKENS` | `HOST` | 결과 |
|---|---|---|---|
| 로컬 솔로, 인증 없음 | (빈 값) | `127.0.0.1` | 쓰기는 `'default'` org 를 사용할 수 있음. 읽기에는 `organizationId: "default"` 를 전달하거나 `LEGACY_ANONYMOUS_SEARCH=true` 를 명시. |
| 로컬 솔로, 토큰 보호 | `mytoken` (콜론 없음) | `127.0.0.1` 또는 LAN | 토큰 검증. strict 읽기 경로에는 `x-organization-id: default` 또는 body `organizationId` 전달. |
| 향후 확장 대비 단일 테넌트 | `mytoken:team-a` | 자유 | 토큰 바인딩으로 명명된 단일 테넌트에 격리 — 추후 인원 추가는 콤마 구분 항목 1줄 추가뿐, 스키마 변경 불필요. |

멀티 테넌시는 같은 코드 경로의 **N=1 특수 케이스**이므로 "personal mode" 플래그나
별도 쿼리 경로가 존재하지 않습니다. 향후 진짜 사용자별 격리 (예: 여러 개인에게
SaaS 형으로 서빙) 가 필요하면 각 사용자에게 `token:org` 쌍을 하나씩 발급하면
됩니다 — SQL/Qdrant 양 계층의 org 필터가 나머지를 처리합니다.

## Rate limit

| 변수 | 기본값 | 메모 |
|---|---|---|
| `RATE_LIMIT_PER_MINUTE` | unset → 제한 없음 (compose 배포 기본값 **60**) | 토큰별 양의 정수 token-bucket 캡. MCP batch는 메시지마다 하나로 셉니다. production 권장. |
| `MAX_TOOL_CALLS_IN_PROGRESS` | `200` | 양의 정수. 한 프로세스에서 모든 호출자를 합쳐 동시에 실행할 도구 호출 수. 넘으면 기다리게 하지 않고 바로 거절합니다. HTTP API는 **503** 과 `Retry-After` 로 답하고, MCP는 다시 시도하라는 도구 오류를 돌려줍니다. 다른 요청은 세지 않습니다. |

이 limiter는 in-memory이며 프로세스-local입니다. 다중 replica 배포에서는 각
app replica가 자체 bucket을 가지므로 유효 limit이 replica 수만큼 커질 수
있습니다. 배포 전체 quota가 필요하면 Akasha 앞단에 공유 reverse-proxy 또는
edge limiter를 두세요(예: NGINX `limit_req_zone`/`limit_req`, Cloudflare
rate limiting rules).

Compaction-apply 경로에는 별도 더 엄격한 limit (org당 1회/시간 기본) 이
`applyCompaction` deps에 하드코딩되어 있습니다. 커스텀 통합에서는 다르게
구성 가능.

## 바꿀 수 없는 한도

설정으로 바꿀 수 없습니다. 넘는 요청은 어떤 한도인지 알려 주는 오류로 거절합니다.

| 대상 | 한도 |
|---|---|
| HTTP와 MCP 요청 본문. HTTP로 저장하는 기억 하나의 크기도 여기에 걸립니다 | 1 MB (**413**) |
| `search_memory` 와 `build_context_pack` 의 결과 | 100개 |
| `list_memory`, `compact_memory`, `inspect_memory_graph` 가 읽는 기억 | 호출마다 5,000개 |
| `inspect_memory_impact` 와 `list_audit_log` 의 결과 | 호출마다 1,000개 |
| `build_goal_context` 의 기억 | 200개 |
| 쓰기용 연결이 모두 바쁠 때 쓰기가 차례를 기다리는 시간 | 30초 (**503**) |

기억, 프로젝트, 사용자의 수에는 한도가 없습니다. 디스크 크기를 지켜보고, 정리할 테이블은
[테이블 증가](operations.ko.md#테이블-증가)를 보세요. 설정으로 바꾸는 한도는
[시간 제한](#시간-제한), [Rate limit](#rate-limit),
[Resource limit](deployment.ko.md#배포-전-체크리스트)에 있습니다.

## Compaction sweeper

archive 된 레코드의 인라인 Qdrant delete가 실패한 경우 sweeper가 재시도.
기본 off — 지속 실행 HTTP replica 하나에서 켜거나, 이 값을 설정한 전용
`npm run start:worker` 프로세스로 실행합니다.

| 변수 | 기본값 | 메모 |
|---|---|---|
| `COMPACTION_SWEEP_ENABLED` | `false` | truthy 값: `true`, `1`, `yes` (대소문자 무관). 그 외 = false. |
| `COMPACTION_SWEEP_INTERVAL_MS` | `30000` | tick 간격. ≥ 1000 필수. |

활성 시 각 tick 에서 pending row 최대 100개 처리, 300회(약 하루) 시도 후 포기
(`qdrant_status='failed'` 로 표시 — ops 검토용). 시도 횟수는 시도를 시작할 때
센다(archive 직후 인라인 정리, sweeper 삭제). 그래서 정리 도중 죽은 worker도 한도에 닿는다.
claim만 되고 시작하지 않은 row는 횟수를 쓰지 않는다.

## Ingest sweeper

ingest sweeper 는 크래시로 Qdrant upsert 가 중단됐거나, Qdrant나 embedding 서비스가
멈춘 동안 저장된(응답에 `indexPending: true`) 메모리 레코드를 재인덱스합니다.
활성화하지 않으면 이런 레코드는 대기열에 남고 글자 검색으로만 찾을 수 있습니다. 기본 off — 지속 실행 HTTP replica 하나에서 켜거나, 이 값을 설정한 전용
`npm run start:worker` 프로세스로 실행합니다.

| 변수 | 기본값 | 메모 |
|---|---|---|
| `INGEST_SWEEP_ENABLED` | `false` | truthy 값: `true`, `1`, `yes` (대소문자 무관). 그 외 = false. 비워 두면 `compose.yaml` 이 `true` 로 설정. |
| `INGEST_SWEEP_INTERVAL_MS` | `30000` | tick 간격(ms). ≥ 1000 필수. |

활성 시 각 tick 에서 만료된 row 최대 100개 claim, 300회(약 하루) 시도 후 포기
(`qdrant_status='failed'` 로 표시 — ops 검토용). 시도 횟수는 sweeper가 row 작업을
시작할 때 세므로 sweep 도중 죽은 worker의 row도 한도에 닿는다. claim만 되고 시작하지 않은
row는 횟수를 쓰지 않는다. 백오프는 지수 증가:
1 s, 2 s, 4 s, 8 s, 최대 5분.

## 백업

| 변수 | 기본값 | 메모 |
|---|---|---|
| `BACKUP_DIR` | `./.developer-memory-os/backups` | `npm run backup:create` 의 출력 디렉토리. |
| `BACKUP_TARGET_HOST` | unset | 옵션. 오프-호스트 복제용 SSH/scp 대상. 비워두면 `backup:create` 는 로컬에만 저장; 그때 `backup:verify` 는 로컬 파일만 확인. |
| `BACKUP_TARGET_DIR` | `BACKUP_DIR` | 옵션. 백업 복사와 검증 스크립트가 사용하는 원격 디렉토리. 설정한다면 non-whitespace text가 필요합니다. |
| `BACKUP_ENCRYPTION_KEY_FILE` | unset | 32-byte AES key(hex, base64, raw bytes)를 담은 선택적 파일. 설정한다면 non-whitespace text가 필요합니다. 설정하면 off-host copy 전에 backup artifact를 AES-256-GCM으로 암호화. |
| `BACKUP_ENCRYPTION_KEEP_PLAINTEXT` | `false` | 로컬 디버깅 때만 `true`; 앞뒤 공백을 제거한 뒤 대소문자 구분 없이 `true` 또는 `false` 만 허용. 그 외 설정값은 encryption 시작 전 실패. 기본값은 encrypted `.enc` artifact와 manifest checksum 작성 후 plaintext artifact 제거. |

백업/복원 워크플로는 [docs/operations.ko.md](operations.ko.md) 참고.

## 로깅과 MCP identity

| 변수 | 기본값 | 메모 |
|---|---|---|
| `LOG_LEVEL` | production은 `info`, 그 외는 `debug` | 대소문자를 구분하지 않는 pino 로그 레벨: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`. MCP stdio JSON-RPC를 깨지 않도록 로그는 stderr로 출력. |
| `DEVELOPER_MEMORY_USER_ID` | [User scope](#user-scope) 참고 | `userScopeId`를 적지 않은 호출이 쓰는 user scope. 적지 않은 모두가 함께 쓰게 되므로 한 사람만 쓰는 서버에서만 설정하세요. 설정한다면 non-whitespace text가 필요합니다. |
| `DMO_CWD` | `process.cwd()` | MCP stdio 시작 작업 디렉토리 override. 빌드된 CLI를 다른 디렉토리에서 실행할 때 유용. 설정한다면 non-whitespace text가 필요합니다. |

### User scope

`scope: "user"` 인 기억과 goal run은 한 사람의 것입니다. 누구의 것인지는 호출한
자격증명이 정합니다.

| 호출자 | scope를 적지 않았을 때 | 다른 `userScopeId` 지정 |
|---|---|---|
| OAuth 토큰 | 본인 것: `oauth-` 와 issuer·subject의 해시 | `akasha:admin` 이 있을 때만 |
| Static token | `DEVELOPER_MEMORY_USER_ID`. 없으면 400으로 실패 | 같은 조직 안에서 모두 가능 |
| 토큰 없음 (loopback 서버, MCP stdio) | `DEVELOPER_MEMORY_USER_ID`, 없으면 Git 이메일, 그다음 OS username | 가능 |

Static token은 사람을 가리키지 않습니다. 토큰을 가진 사람은 그 조직의 모든 user scope를
읽을 수 있으므로, 한 서버에 여러 사람이 개인 기억을 둔다면 OAuth를 쓰세요. 쓸 scope가
없는 검색은 project 기억만 돌려줍니다.

아래 명령은 OAuth 사용자 `alice` 의 scope를 앞의 `oauth-` 없이 출력합니다. issuer는
마지막 `/` 없이 적습니다.

```bash
printf '%s\n%s' https://issuer.example alice | shasum -a 256 | cut -c1-32
```

이 규칙이 생기기 전에는 여러 사람이 쓰는 서버가 모두의 user 기억을 서버를 실행한 계정의
scope 하나에 넣었습니다. 그런 scope는 이렇게 찾습니다.

```sql
SELECT scope_id, count(*) FROM memory_records WHERE scope_type = 'user' GROUP BY scope_id;
```

Static token을 쓴다면 `DEVELOPER_MEMORY_USER_ID` 를 그 scope로 설정해 계속 쓸 수
있습니다. OAuth를 쓴다면 `akasha:admin` 권한을 가진 사람이 `userScopeId` 로 목록을
보고, 각자 자기 것을 다시 저장합니다.

## Restore smoke

`npm run restore:smoke` 는 일반 request serving 경로가 아닌 운영 검증 helper입니다.
`BACKUP_DIR` 의 최신 manifest를 격리된 compose 프로젝트에 복원하고 search /
context-pack 동작을 검증합니다.

| 변수 | 기본값 | 메모 |
|---|---|---|
| `RESTORE_POSTGRES_URL` | 필수 | 격리 restore Postgres 연결 문자열. |
| `RESTORE_QDRANT_URL` | Qdrant manifest에서 필수 | 격리 restore Qdrant URL. pgvector manifest는 Qdrant restore를 건너뜁니다. |
| `RESTORE_SMOKE_POSTGRES_RESTORE_CMD` | 필수 | `RESTORE_SMOKE_POSTGRES_ARTIFACT_PATH` 를 복원하는 shell command. |
| `RESTORE_SMOKE_QDRANT_RESTORE_CMD` | Qdrant manifest에서 필수 | `RESTORE_SMOKE_QDRANT_ARTIFACT_PATH` 를 복원하는 shell command. pgvector manifest는 이 command를 건너뜁니다. |
| `RESTORE_SMOKE_PROJECT` | `restore-smoke` | 격리 stack의 Docker Compose project 이름. 설정한다면 non-whitespace text가 필요합니다. |
| `RESTORE_SMOKE_PROJECT_KEY` | `project-alpha` | smoke search와 context-pack check에 쓰는 project key. 설정한다면 non-whitespace text가 필요합니다. |
| `RESTORE_SMOKE_ORGANIZATION_ID` | unset | strict search/context-pack check에 전달할 선택적 organization id. 설정한다면 non-whitespace text가 필요합니다. 기본 strict restore에서는 설정하고, 의도적으로 `LEGACY_ANONYMOUS_SEARCH=true`를 쓸 때만 생략. |
| `RESTORE_SMOKE_USER_SCOPE_ID` | unset | restore check에 포함할 선택적 user scope. 설정한다면 non-whitespace text가 필요합니다. |
| `RESTORE_SMOKE_SEARCH_QUERY` | `continue work` | 복원된 search check에 쓰는 query. 설정한다면 non-whitespace text가 필요합니다. |
| `RESTORE_SMOKE_PACK_TASK` | `continue work` | 복원된 context-pack check에 쓰는 task text. 설정한다면 non-whitespace text가 필요합니다. |
| `RESTORE_APP_PORT` | `18787` | 격리 app 서비스에 기대하는 host port. 1부터 65535까지의 plain decimal integer. |

## 흔한 설정

### 로컬 솔로 dev (loopback, 인증 불필요)

```bash
EMBEDDING_PROVIDER=local
MEMORY_API_TOKENS=
HOST=127.0.0.1
```

Loopback 바인드 + 빈 토큰 = fail-closed gate가 dev에서는 허용. 임베딩
오프라인. 외부 API key 불필요.

### OpenAI 사용 단일 사용자

```bash
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-...
MEMORY_API_TOKENS=YOUR_GENERATED_TOKEN
HOST=127.0.0.1
PORT=8787
```

### 멀티-테넌트 production

```bash
HOST=0.0.0.0
PORT=8787
DATABASE_URL=postgres://memory:STRONG_PW@db.internal:5432/memory_os
COMPOSE_DATABASE_URL=postgres://memory:STRONG_PW@db.internal:5432/memory_os
QDRANT_URL=https://qdrant.internal:6333
COMPOSE_QDRANT_URL=https://qdrant.internal:6333
QDRANT_API_KEY=STRONG_QDRANT_KEY
EMBEDDING_PROVIDER=openai
OPENAI_API_KEY=sk-prod-...
MEMORY_API_TOKENS=team-a-token:team-a,team-b-token:team-b,ops-token:ops
RATE_LIMIT_PER_MINUTE=300
COMPACTION_SWEEP_ENABLED=true
NODE_ENV=production
```

reverse proxy 레이어에서 TLS와 같이 사용. [docs/deployment.ko.md](deployment.ko.md)
참고.
