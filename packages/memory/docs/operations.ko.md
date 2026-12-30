> [English](operations.md) | **한국어**

# 운영 runbook

Akasha production 운영을 위한 day-2 절차. 초기 배포는
[deployment.ko.md](deployment.ko.md) 참고.

## 복구 목표

이 문서의 구성에서 장애가 났을 때 잃을 수 있는 양입니다. [스케줄](#스케줄)을
설정하기 전에는 아무것도 백업되지 않습니다.

| 데이터 | 문서의 스케줄 | 잃을 수 있는 최대 데이터 | 복구 시간 | 더 적게 잃으려면 |
|---|---|---|---|---|
| PostgreSQL: 모든 기억, 감사 기록 | 하루 한 번 dump | 24시간에 dump 한 번의 시간을 더한 만큼 | `npm run restore:smoke` 가 자기 데이터의 `restore time` 을 출력합니다. 새 호스트를 준비하는 시간을 더하세요. | 더 자주 dump하거나, 관리형 PostgreSQL의 시점 복구를 사용 |
| 벡터 (Qdrant 또는 pgvector) | dump와 함께 하루 한 번 | 영구히 잃는 것은 없음: PostgreSQL에서 다시 만듦 | 스냅샷을 복원하거나 `reindex --all` 실행. 모든 기억을 다시 임베딩함 | 필요 없음 |
| 코드 패키지의 `.parallax/impact.db` | 없음 | 마지막 [복사](../../code/docs/operations.ko.md) 뒤에 기억한 사실. 인덱스는 저장소에서 다시 만듦 | 파일을 되돌려 놓고 `parallax index` 실행 | 스케줄로 복사 |

이 값은 최신 백업을 복원할 수 있을 때만 맞습니다.
[매주 복원 테스트](#smoke-테스트-주간-권장)로 확인하세요.

## 백업

```bash
npm run backup:create
```

`VECTOR_BACKEND=qdrant` 에서는 `npm run backup:create` 가 Postgres
(`pg_dump` 를 gzip으로 압축) 와 Qdrant snapshot data를 `BACKUP_DIR` 로
캡처하고 checksum manifest를 씁니다. 파일명:
`postgres-YYYYMMDD-HHMM.sql.gz`, `qdrant-YYYYMMDD-HHMM.snapshot`,
`qdrant-memory_chunks_v1-YYYYMMDD-HHMM.json` (metadata sidecar),
`manifest-YYYYMMDD-HHMM.json`.

manifest에는 테이블별 행 수, 벡터 수, 스키마 번호, 백업을 만든 버전과 커밋도
들어갑니다. `restore:smoke` 가 복원한 데이터를 이 값과 비교합니다. 스냅샷은 Qdrant가
알려 준 checksum과 비교한 뒤 Qdrant 서버에서 지웁니다.

`VECTOR_BACKEND=pgvector` 에서는 벡터가 Postgres 안에 있으므로 Qdrant 스냅샷
데이터는 논리 데이터 경로의 일부가 아닙니다. `npm run backup:create` 는 pgvector
manifest에서 `scripts/snapshot-qdrant.sh` 를 건너뛰므로 pgvector backup에는
`DATABASE_URL`, `BACKUP_DIR` 만 필요하고 `QDRANT_URL` 은 필요하지 않습니다.
환경 기본값과 무관하게 backend를 고정하려면 `npm run backup:create:qdrant` 또는
`npm run backup:create:pgvector` 를 사용하세요.

### 스케줄

cron 예시 (매일 03:00):

```cron
0 3 * * * cd /opt/akasha && set -a && . ./.env && set +a && /usr/bin/npm run backup:create >>/var/log/akasha-backup.log 2>&1
```

파일 이름의 시각에는 초가 없으므로 같은 분에 시작한 두 번째 백업은 거절됩니다. cron은
`.env` 를 읽지 않으므로 명령에서 직접 불러옵니다. 백업은 호스트에서
실행되므로 `.env` 의 `DATABASE_URL` 은 호스트가 `127.0.0.1:5432` 인 주소로
설정하세요. 호스트의 `pg_dump` 는 서버와 major 버전(16)이 같아야 합니다. 낮은 버전은 실행을
거부하고, 더 높은 버전의 dump는 복원되지 않을 수 있습니다.

systemd timer 대안 — 동작하는 unit 파일은
[docs/self-hosted-operations.ko.md](self-hosted-operations.ko.md) 참고.

### 오프-호스트 복제

`.env` 에 `BACKUP_TARGET_HOST=user@host` 설정 시 로컬 스냅샷 완료 후 scp
copy. 대상 백업 디렉토리에 scope 된 SSH key (passphrase 없음) 필요.

### Retention

스크립트는 오래된 백업을 자동으로 지우지 **않습니다**. 별도 cron으로 관리하세요. 가장 최근
백업을 검증한 뒤에만 지웁니다. 그러지 않으면 새 백업이 30일 동안 실패했을 때 마지막으로 성공한
백업까지 지웁니다.

```cron
# 30일 보관
0 4 * * * cd /opt/akasha && set -a && . ./.env && set +a && /usr/bin/npm run backup:verify && find "$BACKUP_DIR" -type f -mtime +30 -delete
```

### 검증

`npm run backup:verify` 는 최신 manifest가 24시간 미만인지, 로컬 artifact
checksum이 맞는지 검증합니다. `BACKUP_TARGET_HOST` 를 설정하면 그 호스트의 복사본도
검증합니다. 설정하지 않으면 로컬 파일만 확인하고, 출력에 그 사실을 적습니다. 매 백업
사이클 끝에 실행:

```cron
5 3 * * * cd /opt/akasha && set -a && . ./.env && set +a && /usr/bin/npm run backup:verify
```

### Qdrant 서버에 남은 스냅샷

이 버전 이전에는 백업할 때마다 collection 전체 사본이 Qdrant 서버에 남았습니다.
백업이 강제로 종료되면 지금도 하나가 남을 수 있습니다. 목록을 보고 필요 없는 것을
지우세요:

```bash
SNAPSHOTS="${QDRANT_URL:-http://127.0.0.1:6333}/collections/${QDRANT_COLLECTION_NAME:-memory_chunks_v1}/snapshots"
curl -fsS -H "api-key: $QDRANT_API_KEY" "$SNAPSHOTS" | jq -r '.result[] | "\(.creation_time) \(.size) \(.name)"'
curl -fsS -H "api-key: $QDRANT_API_KEY" -X DELETE "$SNAPSHOTS/NAME"
```

## 테이블 증가

`audit_log` 와 `context_pack_runs` 는 호출할 때마다 늘어나며 자동으로 지워지지
않습니다. 보관된 복사본과 끝난 goal run도 남습니다. 보관 기간을 정하고, 백업한 뒤
오래된 행을 지우세요. `--apply` 가 없으면 개수만 셉니다:

```bash
node --env-file=.env dist/src/cli.js retention --older-than 180d --all
node --env-file=.env dist/src/cli.js retention --older-than 180d --all --apply
```

지우지 않는 행은 [오래된 행 삭제](#오래된-행-삭제)를 보세요.

## 복원

### Smoke 테스트 (주간 권장)

```bash
npm run restore:smoke
```

격리된 compose 스택 (`compose.restore-smoke.yaml`) 을 띄워 최신 백업을
복원하고 데이터 검증 실행. 테이블, 스키마 번호, 벡터 수가 manifest와 다르면
실패하고, 백업이 만들어진 지 얼마나 됐는지와 복원에 걸린 시간을 출력합니다. 암호화한
백업에는 `BACKUP_ENCRYPTION_KEY_FILE` 이 필요합니다.
**Production을 건드리지 않음.** 실패는 critical
경고로 처리 — 백업이 신뢰 불가. Qdrant manifest는 `RESTORE_QDRANT_URL` 과
`RESTORE_SMOKE_QDRANT_RESTORE_CMD` 를 요구합니다. pgvector manifest는 Qdrant
복원 단계를 건너뛰고 `VECTOR_BACKEND=pgvector` 로 검증합니다. 전체 설정과 매주 실행할
timer는 [self-hosted-operations.ko.md](self-hosted-operations.ko.md#복원-스모크-테스트)에
있습니다.

### Production 복원

백업을 만든 빌드나 그보다 새 빌드를 사용하세요. manifest의 `productCommit` 이 그
커밋입니다. `.enc` 파일은 먼저 [복호화](self-hosted-operations.ko.md#야간-백업)합니다.

```bash
set -eu
BACKUP=/var/lib/developer-memory-os/backups
set -a; . ./.env; set +a
# pgvector 사용 시: export COMPOSE_FILE=compose.yaml:compose.pgvector.yaml

DB=${POSTGRES_DB:-memory_os}
STAMP=YYYYMMDD-HHMM
DUMP="$BACKUP/postgres-$STAMP.sql.gz"
sql() { docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-memory}" "$@"; }

# 1. 트래픽을 멈추고, 현재 DB 옆에 새 DB를 만들어 복원.
#    손상됐거나 호환되지 않는 dump는 여기서 실패하고, 현재 데이터는 그대로 남음.
docker compose stop app
gunzip -t "$DUMP"
gunzip -c "$DUMP" | tail -n 20 | grep "PostgreSQL database dump complete"
sql -d postgres -c "DROP DATABASE IF EXISTS \"${DB}_restored\"" -c "CREATE DATABASE \"${DB}_restored\""
gunzip -c "$DUMP" | sql --single-transaction -d "${DB}_restored"

# 2. 행 수를 manifest와 비교.
jq -r '.postgres.rowCounts // {} | to_entries[] | "\(.value) \(.key)"' "$BACKUP/manifest-$STAMP.json" |
while read -r expected table; do
  actual=$(sql -d "${DB}_restored" -At -c "SELECT count(*) FROM $table" </dev/null)
  [ "$actual" = "$expected" ] || { echo "$table has $actual rows, not $expected" >&2; exit 1; }
done

# 3. 이름을 바꿈. 이전 DB는 ${DB}_old 로 남음.
sql -d postgres --single-transaction \
  -c "ALTER DATABASE \"${DB}\" RENAME TO \"${DB}_old\"" \
  -c "ALTER DATABASE \"${DB}_restored\" RENAME TO \"${DB}\""

# 4. VECTOR_BACKEND=qdrant 인 경우 Qdrant 스냅샷 복원.
#    pgvector 에서는 벡터가 Postgres dump 안에 있으므로 이 단계 생략.
QDRANT_COLLECTION_NAME=${QDRANT_COLLECTION_NAME:-memory_chunks_v1}
curl -fsS -H "api-key: ${QDRANT_API_KEY:?set it in .env}" -X POST \
  "${QDRANT_URL:-http://127.0.0.1:6333}/collections/${QDRANT_COLLECTION_NAME}/snapshots/upload?priority=snapshot" \
  -F "snapshot=@$BACKUP/qdrant-$STAMP.snapshot"

# 5. 트래픽 재개 후 검증.
docker compose up -d --wait app
curl -fsS http://localhost:8787/readyz
node dist/src/cli.js index-check --all
```

`index-check` 는 호스트에서 실행하며 백업 작업에 쓰는 `DATABASE_URL` 이 필요합니다. 차이가
나오면 `--repair` 를 붙여 다시 실행하세요.

백업에는 데이터베이스 사용자의 권한이 들어 있지 않습니다. 서비스가 [별도
사용자](security.ko.md#데이터베이스-사용자)를 쓰면 5단계 전에 복원한 DB에서 그 절의 SQL을
실행하세요. 다른 사용자의 권한도 다시 주어야 합니다.

DB 사본 하나를 더 담을 디스크 공간이 필요합니다. 별도 worker 같은 다른 클라이언트가
연결돼 있거나 이전 복원의 `_old` DB가 남아 있으면 3단계는 아무것도 바꾸지 않고
실패합니다. 이전 데이터가 필요 없어지면 `_old` DB를 삭제하세요. Postgres 자체가
시작되지 않으면 재해 복구 절차를 따릅니다.

호스트 완전 손실 시 복구는 [deployment.ko.md §재해 복구](deployment.ko.md#재해-복구)
참고.

## Compaction

2단계 모델: **dry-run 먼저, apply 나중.**

### 일상 compaction (수동 검토)

아래 예시는 토큰 하나를 보냅니다. `MEMORY_API_TOKENS` 의 첫 항목에서 `:org` 를
뺀 값으로 설정하세요:

```bash
TOKEN=${MEMORY_API_TOKENS%%[:,]*}
```

```bash
# Dry-run 으로 archive 될 것 확인.
curl -X POST http://localhost:8787/v1/memory/compact \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectKey": "my-project"}' | jq

# duplicateGroups + decayCandidates 검토...

# 만족 시 apply.
curl -X POST http://localhost:8787/v1/memory/compact \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectKey": "my-project", "dryRun": false}' | jq
```

내용이 같은 기록은 하나만 남기고 archive합니다. Decay는 `update_memory` 로
`importance` 를 받았고, `durable` 이 아니며, 점수가 `decayThreshold` 보다 낮은
기록만 archive합니다. 점수는 `importance` 가 `halfLifeDays` 마다 절반이 된
값입니다. `importance` 가 없는 기록은 decay되지 않습니다.

기본 rate limit: 1 apply / hour / org. 필요 시 커스텀 오케스트레이터 deps로
조정.

### Sweeper 백로그

Apply 후 Qdrant 실패 시 `applyStats.qdrantPointsPending` 가 백로그 카운트.
Sweeper 활성화로 drain:

```bash
COMPACTION_SWEEP_ENABLED=true
COMPACTION_SWEEP_INTERVAL_MS=30000
npm run start:worker
```

같은 env var를 HTTP replica 하나에 설정해도 됩니다. 다중 replica 배포에서는 전용
worker 프로세스 하나를 선호하고 request-serving replica에서는 이 flag를 끄세요.

각 tick은 pending archive row를 atomic 하게 claim하고
`qdrant_next_retry_at` 을 짧은 visibility window 로 밀어둡니다. claim 이후
worker 가 크래시되면 window 만료 후 해당 row가 다시 due 상태가 됩니다.

pino log와 metrics는 sweeper가 어디서 도는지에 맞춰 확인합니다. Sweeper loop는
audit-log row가 아니라 process log event를 남깁니다. HTTP replica에서
sweeper를 실행한다면 app log를 확인하세요:

```bash
docker compose logs --no-log-prefix --since 10m app \
  | jq 'select(.event=="compact.sweep_tick" or .event=="compact.sweep_tick_failed")'
```

HTTP 프로세스 내 sweeper tick metrics는 그 HTTP 프로세스가 sweeper를 실행할 때만
해당 프로세스의 `/metrics` endpoint에 나타납니다:

```bash
curl -s http://localhost:8787/metrics \
  | grep '^akasha_sweeper_.*worker="compaction"'
```

Dedicated worker mode는 다릅니다. `npm run start:worker`의 tick activity는
worker process log에서 보고, HTTP `/metrics` 는
`akasha_background_queue_rows{queue="compaction",...}` 같은 backlog gauge
확인에만 사용하세요. 해당 service가 worker가 아니라면 HTTP `app` service log를
dedicated-worker source로 보지 마세요.

### Stuck rows

`qdrant_status='failed'` (300번 시도, 약 하루) 인 행은 수동 검토 필요:

```sql
SELECT id, organization_id, qdrant_attempt_count, qdrant_last_error
FROM memory_archive
WHERE qdrant_status = 'failed'
ORDER BY archived_at DESC;
```

흔한 원인: `QDRANT_COLLECTION_NAME` 변경 후 collection 이름 불일치, Qdrant
영구 outage, 스키마 drift. 근본 원인을 고친 뒤
[`queue --requeue`](#실패한-색인-작업) 로 되돌립니다. `qdrant_status` 만 직접 바꾸면
시도 횟수 300이 남아서 다음 sweep이 시도하지 않고 다시 포기합니다.
`failed` row는 백그라운드가 무한 재시도하는 상태가 아니라 운영자가 검토해야
하는 큐로 취급하세요.

## Ingest sweeper

원본 생성, 검색 필드 수정, governance 보관, 복원은 레코드 변경과 pending ingest
작업을 함께 커밋합니다. Sweeper는 메모리를 잠근 뒤 현재 작업과 원본을 다시 읽고,
없거나 오래된 청크를 복구해 색인합니다. 보관된 레코드는 포인트 ID가 기록되지
않았더라도 조직과 레코드 ID로 정리합니다. Provider·model·dimensions·version이
다르면 명시적으로 `reindex_memory`를 실행해야 하며 재시도가 기존 벡터를 임의로
다른 설정으로 해석하지 않습니다.

업그레이드 후 기존 데이터가 있는 각 조직·프로젝트/사용자 scope에서
`reindex_memory`를 실행하세요. 최초 레코드 ID 범위 안에서 처리하며 이후 생성된
레코드는 자신의 쓰기 작업이 색인합니다. 정상 청크의 ID는 유지합니다.
수정·재색인·compaction·goal-run pin 변경이 같은 레코드 잠금을 사용하며,
복원은 아카이브 ID도 잠급니다.

잠금과 짧은 SQL 트랜잭션, pgvector 작업은 같은 연결을 사용합니다. Qdrant 호출은
pending 작업 커밋 후 실행합니다. 연결 오류가 확인되면 해당 작업 범위를
무효화하고 새 DB·벡터 작업을 거부합니다. 분산 트랜잭션은 아니므로 DB 연결을 잃은 뒤
이미 전송된 Qdrant 요청까지 차단하지는 못합니다. 연결 상실 사고가 있었다면
정리 상태를 확인하고 영향받은 scope를 재색인하세요.

지속 실행 replica 정확히 1개에서 활성화:

```bash
INGEST_SWEEP_ENABLED=true
INGEST_SWEEP_INTERVAL_MS=30000
npm run start:worker
```

공유 worker 프로세스에는 ingest와 compaction sweeper flag를 같은 환경에 함께
설정할 수 있습니다. 기존 단일 프로세스 topology에서는 HTTP replica 하나에만
설정하세요.

실패한 ingest row 확인:

```sql
SELECT id, organization_id, memory_record_id, qdrant_attempts, qdrant_last_error
FROM ingest_jobs
WHERE qdrant_status = 'failed'
ORDER BY updated_at DESC;
```

근본 원인을 고친 뒤 [`queue --requeue`](#실패한-색인-작업) 로 되돌립니다. 시도 횟수도
함께 초기화합니다.

## Memory governance

정적 운영자 셸:

```text
http://localhost:8787/admin/memory
```

셸 자체는 인증이 없고 memory data나 token을 embed하지 않습니다. 페이지에서 API
URL, bearer token, organization, scope를 입력하면 실제 list/edit/tag/archive
동작은 인증이 필요한 `/v1/*` governance API 를 호출합니다. 토큰은 현재 브라우저
런타임 메모리에만 유지됩니다.

CLI 대응 명령:

```bash
# 레코드 검토. tag 또는 archived 상태로 필터 가능.
curl -X POST http://localhost:8787/v1/memory/list \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectKey": "my-project", "tag": "ops", "limit": 50}' | jq

# content 또는 metadata 수정. entity와 vector 상태를 갱신.
curl -X POST http://localhost:8787/v1/memory/update \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryId": 42, "summary": "Updated operational summary"}' | jq

# governance tag 교체.
curl -X POST http://localhost:8787/v1/memory/tag \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryId": 42, "tags": ["ops", "reviewed"]}' | jq

# 복구 가능한 archive 경로로 레코드 1개 보관.
curl -X POST http://localhost:8787/v1/memory/delete \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryId": 42}' | jq
```

OAuth 기준 `list_memory`, `inspect_memory_graph`, `inspect_memory_impact` 는 read scope,
`update_memory`, `delete_memory`, `tag_memory` 는 admin scope가 필요합니다.
`delete_memory` 응답이 `indexCleanupPending: true`이거나
`qdrantPointsPending > 0`이면 ingest sweeper를 활성화하고 `ingest_jobs`를
점검하세요. Compaction 정리는 `memory_archive`와 compaction sweeper를 사용합니다.

## Unarchive

Apply 가 실수였을 때 archive 된 레코드 복원:

```bash
# 최근 archive 찾기:
psql -c "SELECT id, source_record_id, archive_reason, archived_at
         FROM memory_archive
         WHERE organization_id='dev-team'
           AND archived_at > NOW() - INTERVAL '1 hour'
         ORDER BY archived_at DESC;"

# 복원:
curl -X POST http://localhost:8787/v1/memory/unarchive \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"archiveIds": [42, 43, 44]}' | jq
```

복원된 레코드는 새 BIGSERIAL id; 응답이 각각의 원래 `sourceRecordId` 와
매핑 — 호출자가 레퍼런스 업데이트.

### 수정 되돌리기

`update_memory`는 이전 글을 남기고 `previousArchiveId`로 답합니다. 그 ID를
`unarchive_memory`에 넣으면 같은 기억에 이전 글이 돌아옵니다. 감사 기록에도 `update_memory`
행의 `metadata.archiveIds`에 ID가 있어서, 한 호출자가 한 수정을 나중에 찾아 되돌릴 수
있습니다. `list_audit_log`는 `tool`, `actor`, 시각으로 거릅니다.

되돌리면 그 수정 뒤에 다른 사람이 고친 내용도 바뀌고, 그사이 삭제한 기억이면 다시
살아납니다. 되돌리기도 바꾸기 전의 글을 남기므로 다시 취소할 수 있습니다. 태그는 남기지
않습니다.

기억마다 최근 수정 20번의 이전 글이 남습니다. 그래서 기억을 고치는 것만으로는 개인정보가
데이터베이스에서 지워지지 않습니다. `erase`는 기억과 사본을 함께 지웁니다. 사본만 지우려면
`retention --only archived-copies`를 쓰세요. 최근 하루의 사본은 남고, compaction으로 정리된
기억의 글도 함께 지워집니다. 그 글은 다른 곳에 없습니다.

## 영구 삭제

`delete_memory` 는 기억을 보관 처리하고 글은 남깁니다. 유출된 자격증명이나 떠난 사람의
데이터처럼 글 자체를 지우려면 서버에서 다음을 실행하세요. 서버의 데이터베이스 설정이
필요하며, 이 명령은 지울 대상만 보여 줍니다.

```bash
node --env-file=.env dist/src/cli.js erase --organization-id dev-team --memory 42
```

대상은 `--memory <id>`, `--project <key>`, `--user <scope id>`, 조직 전체인 `--all` 중
하나만 씁니다. `--apply` 를 붙이면 지웁니다. 되돌릴 수 없습니다.

기억과 보관된 복사본, 벡터, goal run, compaction 기록, context pack을 지웁니다. 도중에
멈추면 다시 실행하세요. `sameTextMemoryIds` 는 같은 글이 든 다른 기억입니다. 필요하면 함께 지우세요.

다음 복사본은 남으므로 따로 처리하세요: 백업과 Qdrant snapshot, 서버 로그, 그리고
감사 기록(ID와 호출자만 있고 기억의 글은 없음).

## 운영 명령

서버의 데이터베이스 설정으로 서버에서 실행합니다. `--help` 는 모든 명령을 보여 줍니다.
명령마다 `--organization-id <id>` 나 모든 조직을 뜻하는 `--all` 이 필요합니다. 종료
코드는 끝나면 0, 실패했거나 차이를 찾으면 1, 인자가 틀리면 2입니다. 데이터를 바꾸거나
내보내는 명령은 actor가 `cli` 인 감사 행을 남깁니다.

### 모든 벡터 다시 만들기

```bash
node --env-file=.env dist/src/cli.js reindex --all
```

모든 조직, 프로젝트, 사용자의 벡터를 다시 만듭니다. 임베딩 모델을 바꿨거나 벡터
저장소가 비었을 때 씁니다. 실패한 프로젝트가 있어도 계속하고, `failed` 에 적은 뒤 1로
끝납니다. `openai` provider에서는 기억마다 유료 호출이 생깁니다.

### 벡터와 데이터베이스 비교

```bash
node --env-file=.env dist/src/cli.js index-check --all
node --env-file=.env dist/src/cli.js index-check --all --repair
```

| 결과 | 뜻 | `--repair` 가 하는 일 |
|---|---|---|
| `missing` | 벡터가 모두 있지 않은 활성 기억 | 그 기억을 다시 색인 |
| `outdated` | 예전 글이나 다른 임베딩 모델의 벡터 | 그 기억을 다시 색인 |
| `extra` | 어느 활성 기억에도 속하지 않는 벡터 | 그 벡터를 삭제 |

Qdrant와 pgvector에서 모두 동작하고, 차이가 있으면 1로 끝나므로 타이머로 돌릴 수
있습니다. `count` 는 정확한 수이고 ID 목록은 1000개까지입니다. 검사하는 동안 저장 중인
기억이나 ingest sweeper를 기다리는 기억은 차이로 보일 수 있습니다. 원인을 찾기 전에 한 번
더 실행하세요. `--repair` 는 먼저 `extra` 벡터를 모두 지웁니다. 데이터베이스와 맞는 벡터가
하나도 없으면 서로 다른 설치본이므로 아무것도 바꾸지 않고 멈춥니다.

### 실패한 색인 작업

```bash
node --env-file=.env dist/src/cli.js queue --all
node --env-file=.env dist/src/cli.js queue --all --requeue
```

시도 횟수를 다 쓴 ingest와 compaction 작업을 마지막 오류와 함께 조직마다 각각 100개까지
보여 줍니다. `--requeue` 는 그 조직의 실패한 작업을 모두 지금 실행할 차례로 바꾸고 시도
횟수를 초기화합니다. 다른 작업은 그대로 둡니다. 다음 sweep이 실행하므로
[sweeper](#ingest-sweeper)가 켜져 있어야 합니다.

### 오래된 행 삭제

```bash
node --env-file=.env dist/src/cli.js retention --older-than 180d --organization-id dev-team
```

지정한 일수보다 오래된 행을 셉니다. `--apply` 는 1000개씩 지우며 되돌릴 수 없습니다.
기본 기간은 없습니다. 종류마다 보존 기간이 다르면 `--only` 에 `audit-rows`,
`context-packs`, `archived-copies`, `goal-runs` 중 하나를 줍니다.

| 데이터 | 기준 시점 | 항상 남기는 것 |
|---|---|---|
| 감사 기록 | 호출한 때 | |
| Context pack | 호출한 때 | |
| 보관된 복사본 | 보관한 때 | 벡터가 아직 지워지지 않은 복사본 |
| Goal run과 iteration | 끝난 때 | 진행 중인 run |

지운 복사본은 `unarchive_memory` 로 복원할 수 없습니다. 기억은 남으며, 지운 goal run에
연결된 기억도 남습니다.

### 내보내기

```bash
node --env-file=.env dist/src/cli.js export --organization-id dev-team > dev-team.jsonl
node --env-file=.env dist/src/cli.js export --organization-id dev-team --user alice > alice.jsonl
```

한 줄에 JSON 객체 하나 `{"table": ..., "row": ...}` 를 씁니다. source, tag가 든 기억,
보관된 복사본, goal run과 iteration, compaction 기록, context pack, 감사 행이 들어갑니다.
`--user` 를 쓰면 그 사람 scope의 행, 그 사람의 기억이 든 context pack, 그런 기억을 적은
감사 행만 나옵니다. 프로젝트 scope의 기억은 프로젝트의 것이므로 빠집니다. 행 수는
stderr에 나옵니다. 벡터, 글 조각, 색인 작업, 글에서 찾은 이름과 관계는
기억에서 만들어지므로 넣지 않습니다.

서버가 도는 동안 페이지 단위로 읽으므로 한 시점의 상태는 아닙니다. 복원에는
[백업](#백업)을 쓰세요. 파일에는 기억의 글이 그대로 있으니 데이터베이스처럼 보관하세요.

### 감사 기록을 다른 시스템으로 보내기

데이터베이스 소유자는 감사 행을 고칠 수 있습니다. 아무도 고치지 않았음을 보여야 한다면
기간마다 소유자가 쓸 수 없는 시스템으로 복사하세요. 아래 명령은 모든 조직의 하루치 행을
한 줄에 JSON 객체 하나씩 씁니다.

```bash
docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-memory}" -d "${POSTGRES_DB:-memory_os}" \
  -At -v since=2026-12-29T00:00:00Z -v until=2026-12-30T00:00:00Z > audit-2026-12-29.jsonl <<'SQL'
SELECT to_jsonb(audit_log) FROM audit_log
WHERE created_at >= :'since' AND created_at < :'until' ORDER BY id;
SQL
```

`since` 는 포함하고 `until` 은 포함하지 않습니다. 다음 실행을 지난번 `until` 부터 시작하면
빠지거나 두 번 보내는 행이 없습니다. 행의 시각은 쓰기 직전에 정해지므로 기간은 적어도 1분
전에서 끝내세요. [오래된 행 삭제](#오래된-행-삭제)가 지우기 전에 복사하세요.

데이터베이스에 접근할 수 없다면 `admin` 역할의 token으로
[`list_audit_log`](api-reference.ko.md#list_audit_log--감사-로그-읽기) 에 같은 `since` 와 `until` 을 넣어 자기
조직의 행을 읽을 수 있습니다.

## 모니터링

### 프로세스 로그

Akasha 는 pino JSON 을 **stderr** 로 출력. aggregator가 앱 컨테이너의
stderr 수집:

```bash
docker compose logs --since 1h app | jq 'select(.level >= 40)'  # warn+
```

모든 줄에 `time`, `level`(30 info, 40 warn, 50 error), `service`, `msg` 가 있습니다. 아래
표는 모든 `event` 입니다. 도구 호출의 줄에는 `requestId`, `tool`, `organizationId`,
`actor` 도 있고, 호출자가 준 경우 `projectKey` 와 `scope` 도 있습니다. 이유는 `err` 에
있습니다.

| 이벤트 | 수준 | 다른 필드 | 의미와 할 일 |
|---|---|---|---|
| `auth.disabled` | warn |  | 토큰도 OAuth도 없음. 개발 환경에서만 정상. |
| `auth.weak_tokens` | warn | `unbound`, `short` | 네트워크 주소에서 조직이 없는 토큰 수와 32자보다 짧은 토큰 수. 교체하세요. |
| `auth.rejected` | warn | `address`, `requestId`, `via`, `path` | 유효한 토큰이 없는 요청. 많으면 옛 토큰을 쓰는 클라이언트이거나 공격. |
| `auth.identity_provider_unavailable` | warn | `address`, `requestId`, `via`, `path`, `err` | OAuth 토큰을 확인할 수 없음. 인증 서버를 확인하세요. |
| `rate_limit.exceeded` | warn | `actor`, `address`, `requestId`, `via`, `path` | 호출자가 `RATE_LIMIT_PER_MINUTE` 을 넘음. |
| `tool.overloaded` | warn | `actor`, `address`, `requestId`, `via`, `tool` | 동시에 실행하는 도구 호출이 너무 많아 이 호출을 거절함. |
| `tool.denied` | warn | `reason` | 확인된 호출자가 토큰이 허용하지 않는 일을 요청함. 감사 기록에도 남음. |
| `tool.start` | info |  | 도구 호출 시작. |
| `tool.complete` | info | `durationMs` | 도구 호출 성공. |
| `tool.error` | error | `durationMs`, `err` | 도구 호출 실패. `err` 에 호출자에게 보이지 않는 이유가 있음. |
| `http.tool_error` | error | `tool`, `err` | 도구의 HTTP 경로가 500이나 503으로 답함. |
| `mcp_http.tool_error` | error | `tool`, `err` | 서버 안에서 MCP 도구 호출이 실패함. |
| `mcp_http.error` | error | `err` | MCP 요청이 도구에 닿기 전에 실패함. |
| `http.unhandled` | error | `err` | HTTP 핸들러의 예상 밖 오류. 버그로 알려 주세요. |
| `audit.record_failed` | warn | `auditOutcome`, `tool`, `err` | 감사 행 하나를 잃음. PostgreSQL과 디스크를 확인하세요. |
| `http.listening` | info | `host`, `port` | 서버가 시작됨. |
| `http.listen_failed` | error | `err` | 포트를 이미 쓰고 있거나 쓸 권한이 없음. |
| `http.shutdown_requests_dropped` | warn |  | 종료를 시작하고 20초가 지나도 요청이 남아 있었음. |
| `http.shutdown_cleanup_failed` | error | `err` | 종료 중에 연결 하나가 닫히지 않음. |
| `http.shutdown_failed` | error | `err` | 종료에 실패해 프로세스가 코드 1로 끝남. |
| `readyz.failed` | warn | `check`, `reason` | 의존성 확인 실패. 복구되거나 이유가 바뀔 때까지 한 번만 기록. |
| `connection.plain_text` | warn | | 다른 호스트의 PostgreSQL이나 Qdrant와의 연결이 암호화되지 않음. 어느 쪽인지는 `msg` 에 있음. |
| `postgres.migration_waits` | warn | `attempt` | 백업 같은 다른 세션이 테이블을 쓰고 있어 스키마 업그레이드가 기다림. |
| `postgres.connection_lost` | warn | `err` | 연결이 끊기거나 제때 답하지 않음. 다음 호출이 새 연결을 엶. |
| `postgres.collation_version_changed` | warn | `recorded`, `actual` | [troubleshooting.ko.md](troubleshooting.ko.md) 참고. |
| `vector.open_failed` | warn | `err` | Qdrant가 열리지 않음. 열릴 때까지 기억을 글자로 저장하고 검색함. |
| `search.vector_failed` | warn | `err` | 검색 한 번이 글자만 사용함. |
| `memory.index_pending` | warn | `err` | 기억은 저장됐지만 색인되지 않음. ingest sweeper가 색인함. |
| `memory.delete_vector_cleanup_failed` | warn | `memoryId`, `organizationId`, `qdrantPointCount`, `err` | 기억은 보관됐지만 벡터가 남음. ingest sweeper가 지움. |
| `background_queue_metrics.collect_failed` | error | `err` | `/metrics` 에 큐 크기가 빠짐. |
| `background_workers.started` | info | `workers` | 이 프로세스의 sweeper가 실행 중. |
| `background_workers.bootstrap_retry` | error | `err`, `retryMs` | sweeper가 PostgreSQL이나 벡터 저장소를 기다림. |
| `background_workers.start_failed` | error | `err` | HTTP 서버가 sweeper 없이 실행 중. 원인을 고치고 재시작하세요. |
| `background_worker.started` | info | `workers` | 별도 worker 프로세스가 시작됨. |
| `background_worker.no_workers_enabled` | warn |  | worker 프로세스가 할 일이 없음. `*_SWEEP_ENABLED` 변수를 설정하세요. |
| `background_worker.start_failed` | error | `err` | worker 프로세스가 코드 1로 끝남. |
| `background_worker.shutdown` | info | `signal` | worker 프로세스가 멈추는 중. |
| `background_worker.shutdown_failed` | error | `err` | 종료에 실패해 프로세스가 코드 1로 끝남. |
| `ingest.sweep_loop_started` | info | `intervalMs` | ingest sweeper가 실행 중. |
| `ingest.sweep_loop_stopped` | info |  | ingest sweeper가 멈춤. |
| `ingest.sweep_start_failed` | error | `err` | ingest sweeper가 시작되지 않음. 설정을 확인하세요. |
| `ingest.sweep_tick` | info | `scanned`, `completed`, `retried`, `failed` | 할 일이 있던 sweep 한 번. |
| `ingest.sweep_tick_failed` | error | `err` | sweep 한 번이 실패함. 루프는 계속됨. |
| `ingest.sweep_record_busy` | warn | `jobId`, `memoryRecordId` | 다른 쓰기가 그 기억을 잡고 있음. 다음 sweep에서 재시도. |
| `ingest.sweep_no_chunks` | info | `jobId`, `memoryRecordId` | 색인할 글이 없는 기억. |
| `ingest.sweep_mark_failed` | error | `jobId`, `err` | 작업 결과를 저장하지 못함. 작업을 다시 실행함. |
| `ingest.sweep_retry_failed` | warn | `jobId`, `memoryRecordId`, `attempt`, `err` | 시도 한 번이 실패함. 다음 sweep에서 재시도. |
| `ingest.sweep_giveup` | warn | `jobId`, `memoryRecordId`, `attempt`, `err` | 작업이 시도 횟수를 다 씀. [Ingest sweeper](#ingest-sweeper)의 실패한 행을 확인하세요. |
| `compact.replay` | info | `compactionRunId`, `archived` | 반복한 apply가 첫 결과를 돌려줌. |
| `compact.semantic_embed_failed` | warn | `err` | 이번 실행에서 비슷한 기억을 비교하지 않음. |
| `compact.qdrant_delete_failed` | warn | `archiveId`, `recordId`, `err` | compaction sweeper가 재시도함. |
| `compact.mark_pending_failed` | error | `archiveId`, `err` | 오류를 행에 저장하지 못함. 그래도 재시도함. |
| `compact.mark_run_failed` | error | `runId`, `err` | 실패한 실행이 아직 pending으로 보임. |
| `compact.sweep_loop_started` | info | `intervalMs` | compaction sweeper가 실행 중. |
| `compact.sweep_loop_stopped` | info |  | compaction sweeper가 멈춤. |
| `compact.sweep_start_failed` | error | `err` | compaction sweeper가 시작되지 않음. 설정을 확인하세요. |
| `compact.sweep_tick` | info | `scanned`, `cleaned`, `retried`, `failed` | 할 일이 있던 sweep 한 번. |
| `compact.sweep_tick_failed` | error | `err` | sweep 한 번이 실패함. 루프는 계속됨. |
| `compact.sweep_mark_failed` | error | `archiveId`, `err` | 정리 결과를 저장하지 못함. 다시 실행함. |
| `compact.sweep_retry_failed` | warn | `archiveId`, `attempt`, `err` | 시도 한 번이 실패함. 다음 sweep에서 재시도. |
| `compact.sweep_giveup` | warn | `archiveId`, `attempt`, `err` | 정리 작업이 시도 횟수를 다 씀. [Stuck rows](#stuck-rows) 참고. |
| `compact.unarchive_failed` | error | `archiveId`, `err` | archive 하나를 복원하지 못함. 응답에 나옴. |
| `compact.unarchive_index_pending` | error | `archiveId`, `restoredRecordId`, `err` | 기억은 복원됨. ingest sweeper가 색인함. |
| `compact.unarchive_vector_compensation_failed` | error | `archiveId`, `err` | 실패한 복원의 벡터가 남음. `index-check --repair` 를 실행하세요. |
| `compact.unarchive_sql_compensation_failed` | error | `archiveId`, `restoredRecordId`, `err` | 반쯤 복원된 기억이 남음. `restoredRecordId` 를 삭제하세요. |

**이벤트에 절대 넣지 않는 것:** 기억의 글, 검색어, 작업 설명, context pack, bearer token,
비밀번호, API key. 조직, 프로젝트, 사람의 ID는 나옵니다. 예외가 하나 있습니다. 거절된
데이터베이스 명령의 `err` 는 PostgreSQL이 거절한 값을 인용할 수 있습니다. 그래서 로그를
기밀로 다루고, 데이터베이스를 읽을 수 있는 사람에게만 보여 주세요.

**보관 기간:** Compose는 컨테이너마다 최대 50 MB를 남기고 오래된 줄을 버립니다. 더 오래
필요하면 자체 저장소로 보내세요. 흔히 90일로 시작합니다. 사고를 조사하기에 충분히 길고
개인 ID를 두기에는 짧은 기간입니다. 누가 무엇을 호출했는지는 `audit_log` 에 있으며, 보관
기간은 [따로](#테이블-증가) 정합니다.

### Health probe

- `GET /healthz` — 프로세스 살아 있음 (up 후 항상 200).
- `GET /readyz` — readiness gate. Postgres는 항상 프로브합니다. 또한
  `VECTOR_BACKEND=qdrant` 일 때 Qdrant, `EMBEDDING_PROVIDER=openai` 일 때
  OpenAI를 프로브합니다. `VECTOR_BACKEND=pgvector` 배포는 readiness에 Qdrant가
  필요하지 않습니다. 검사마다 800 ms까지 기다립니다. Postgres가 답하지 않거나 schema가 이
  버전과 맞지 않으면 503. Qdrant나 OpenAI만 실패하면 200과 `"status": "degraded"`. 이때도 기억을
  글자로 저장하고 검색하므로 알림은 `akasha_dependency_up` 0에 거세요.

### 메트릭

`GET /metrics` 는 native Prometheus text exposition
(`text/plain; version=0.0.4`) 을 제공하며 `/healthz`, `/readyz` 와 마찬가지로
인증이 없습니다.

주요 series:

- `akasha_http_requests_total{method,route,status}`
- `akasha_http_request_duration_seconds_count{method,route,status}`
- `akasha_http_request_duration_seconds_sum{method,route,status}`
- `akasha_http_request_duration_seconds_bucket{method,route,status,le}`
- `akasha_tool_calls_in_progress`
- `akasha_tool_calls_total{tool,outcome}`
- `akasha_audit_write_failures_total`
- `akasha_sweeper_ticks_total{worker,status}`
- `akasha_sweeper_tick_duration_seconds_count{worker,status}`
- `akasha_sweeper_tick_duration_seconds_sum{worker,status}`
- `akasha_sweeper_rows_total{worker,outcome}`
- `akasha_background_queue_collect_success`
- `akasha_background_queue_rows{queue,state}`
- `akasha_background_queue_oldest_due_seconds{queue}`
- `akasha_dependency_up{name="postgres"}`
- `akasha_dependency_check_duration_seconds{name="postgres"}`
- `akasha_dependency_call_duration_seconds_count{dependency,outcome}`, 그리고 `_sum`,
  `_bucket{dependency,outcome,le}`

HTTP label은 low-cardinality와 privacy-safe를 기준으로 제한합니다. `route` 는
`/v1/memory/search`, `/mcp`, `/admin/memory`, `/healthz`, `/readyz`, `/metrics`,
`unknown` 같은 static route 이름이며 raw URL이나 query string이 아닙니다.
Metrics에는 bearer token, organization ID, request body, search query, memory
content를 넣지 않습니다.

도구 호출이 느리면 `akasha_dependency_call_duration_seconds`에서 어느 의존 서비스가 시간을
쓰는지 봅니다. `dependency`는 `postgres`, `vector`, `embedding`이고 `outcome`은 `ok`나
`error`입니다. PostgreSQL 호출 하나는 SQL 문 하나이며 잠금을 기다린 시간도 들어갑니다.
pgvector에서는 벡터 호출이 PostgreSQL 호출로도 집계됩니다. 의존 서비스별 95번째 백분위수:

```promql
histogram_quantile(0.95, sum by (dependency, le) (rate(akasha_dependency_call_duration_seconds_bucket[5m])))
```

Sweeper metrics는 HTTP 프로세스 안에서 loop tick이 실제로 돈 뒤에만
생성됩니다. `worker` 는 `compaction` 또는 `ingest`, `status` 는 `success`
또는 `error`, `outcome` 은 `scanned`, `cleaned`, `completed`, `retried`,
`failed` 같은 제한된 row 결과입니다. 두 sweeper가 모두 비활성화되어 있으면
이 series는 비어 있습니다.

전용 `npm run start:worker` 프로세스에는 현재 HTTP metrics listener가 없습니다.
Prometheus scrape config는 설정된 target만 scrape하므로 HTTP listener가 없는
프로세스는 scrape target이 아닙니다. Prometheus가 그 프로세스의 per-worker tick
counter를 scrape해야 할 때만 worker-local metrics endpoint 또는 sidecar를
추가하세요.

[prometheus-alerts.example.yml](prometheus-alerts.example.yml)에 이 series로 만든 알림
규칙 예시가 있습니다. 서비스나 의존성 중단, 서버 오류 비율, 실패했거나 기다리는 큐 행,
잃은 감사 행을 다룹니다.

Background queue gauge는 `/metrics` scrape마다 Postgres에서 수집합니다.
`queue` 는 `ingest` 또는 `compaction`, `state` 는 `pending`, `due`,
`failed` 입니다. `due` 는 다음 sweeper claim 대상이 될 수 있는 work를
의미합니다. 수집이 실패하면 `akasha_background_queue_collect_success` 는 `0`
이고, metrics body에는 error detail 없이 scrape는 200으로 유지됩니다.

Dependency gauge는 가장 최근 `/readyz` report를 사용합니다. 아직 `/readyz` 가
실행되지 않았다면 dependency metrics는 생략됩니다. `/metrics` 는 Postgres,
Qdrant, OpenAI readiness probe를 호출하지 않지만, background queue gauge를
위해 read-only Postgres backlog count query는 실행합니다.

## 메모리 서비스 업그레이드

서버는 시작할 때 데이터베이스를 마이그레이션하고, 옛 빌드는 더 새로운 스키마를
거부합니다. 그래서 되돌아가려면 업그레이드 전 백업이 필요합니다. 먼저 두 버전 사이의
changelog를 읽으세요.

```bash
set -eu
cd /opt/akasha
set -a; . ./.env; set +a

# 1. 백업하고 검증. 되돌아갈 빌드인 커밋을 적어 둠.
git rev-parse HEAD
npm run backup:create
npm run backup:verify

# 2. 앱을 멈춤. 별도 worker가 있으면 함께 멈춤.
docker compose stop app

# 3. 새 버전을 받아 빌드.
git fetch && git checkout NEW_COMMIT_OR_TAG
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci && npm run build
docker compose build app

# 4. 마이그레이션한 뒤 시작.
docker compose run --rm app npm run db:migrate
docker compose up -d --wait app

# 5. 확인.
curl -fsS http://localhost:8787/readyz
node dist/src/cli.js index-check --all
```

백업과 정지 사이에 저장한 기억은 백업에 없습니다. 되돌아갈 때 하나도 잃지 않으려면
2단계를 1단계보다 먼저 실행하세요.

**되돌아가기.** 1단계의 커밋을 checkout하고 3단계처럼 빌드한 뒤 스키마 번호를
비교합니다:

```bash
docker compose exec -T postgres psql -U memory -d memory_os -At -c "SELECT version FROM applied_schema"
jq .schemaVersion "$BACKUP_DIR/manifest-YYYYMMDD-HHMM.json"
```

번호가 같으면 현재 데이터로 옛 빌드를 시작합니다. 데이터베이스의 번호가 더 크면 1단계의
백업으로 [production 복원](#production-복원)을 합니다. 그 백업 뒤에 저장한 기억은 `_old`
데이터베이스에만 남습니다.

## 벡터 저장소 업그레이드

| 저장소 | 테스트한 버전 | 동작할 것으로 보는 버전 |
|---|---|---|
| PostgreSQL | 16 | |
| pgvector | 1.0.0 | |
| Qdrant | 1.13.2 | 1.14와 1.15: 클라이언트 1.14.1은 서버와 minor 버전이 둘 이상 차이 나면 경고함 |

벡터는 언제든 PostgreSQL에서 다시 만들 수 있습니다. 옛 파일을 변환하지 말고 빈 저장소로
업그레이드하세요.

**Qdrant.** 먼저 백업합니다. 그다음 `.env` 에 `QDRANT_IMAGE=qdrant/qdrant:NEW_VERSION` 을
넣습니다. 스냅샷은 더 낮은 버전으로 복원할 수 없는데, 복원 훈련도 이 값을 읽습니다. Compose가
자동으로 읽는 `compose.override.yaml` 에는 새 volume을 적습니다. 옛 volume은 되돌아갈 때를 위해
남습니다:

```yaml
volumes:
  qdrant_storage:
    name: akasha_qdrant_NEW_VERSION
```

```bash
docker compose stop app
docker compose up -d --wait qdrant app
node dist/src/cli.js reindex --all
node dist/src/cli.js index-check --all
```

두 명령에는 백업 작업의 호스트 설정(`DATABASE_URL`, `QDRANT_URL`, `QDRANT_API_KEY`)과
서버의 임베딩 설정이 필요합니다. `reindex` 가 끝날 때까지 나머지 기억은 글자로만
검색됩니다. 되돌아가려면 `QDRANT_IMAGE` 와 override를 지우고 `docker compose up -d qdrant` 를 실행한 뒤, 그
사이에 저장한 기억을 위해 `index-check --all --repair` 를 실행하세요.

**pgvector.** 백업하고, PostgreSQL major 버전과 C 라이브러리가 같은 이미지를 사용한 뒤,
데이터베이스 관리자로 확장을 업데이트합니다:

```bash
docker compose exec postgres psql -U memory -d memory_os -c "ALTER EXTENSION vector UPDATE"
node dist/src/cli.js index-check --all
```

pgvector release note를 읽으세요. `REINDEX` 가 필요한 버전이 있습니다. 되돌아가려면
백업이 필요합니다.

**PostgreSQL major 버전.** 한 major 버전의 파일은 다른 버전에서 열리지 않습니다. 백업하고
빈 volume으로 새 버전을 시작한 뒤 [production 복원](#production-복원)을 하세요.

## 스키마 마이그레이션

모든 마이그레이션은 idempotent 이고 부트스트랩 시 적용. 현재 마이그레이션은
`001-018` 범위이며, 새 마이그레이션은 그 뒤의 다음 미사용 번호를 붙입니다.
새 마이그레이션 추가:

1. `src/db/migrations/NNN_description.sql` 생성 (다음 일련 번호, 현재 `019_*.sql`).
2. `src/infrastructure/postgres/migrate.ts` 의 `MIGRATION_FILES` 에 파일명 추가.
3. 같은 파일의 `embeddedPostgresMigrationSql` 에 SQL 추가
   (production fallback — SQL 파일이 디스크에 없을 때).
4. `CREATE … IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS` 사용.

dev DB에 영향 없이 로컬 검증:

```bash
docker compose exec postgres psql -U memory -d memory_os -c "\d memory_archive"
```

## 흔한 runbook

### "Apply 했는데 Qdrant가 stale"

응답에서 `qdrantPointsPending` 확인. > 0 이면 sweeper가 drain (활성화 안
했으면 활성화). 확인:

```sql
SELECT qdrant_status, COUNT(*) FROM memory_archive GROUP BY 1;
```

### "마이그레이션 후 검색이 비어 있음"

`EMBEDDING_PROVIDER` 또는 `OPENAI_EMBEDDING_MODEL` 변경 후 reindex 안 한
경우. 실행:

```bash
node --env-file=.env dist/src/cli.js reindex --all
node --env-file=.env dist/src/cli.js index-check --all
```

### "서버가 'fail-closed' 에러로 시작 거부"

`MEMORY_API_TOKENS` 설정 (production) 또는 loopback 바인드
(`HOST=127.0.0.1`, dev). `src/app/server.ts` 의 `assertSafeAuthConfig`
참고.

### "MEMORY_API_TOKENS 분실 — 복구 방법?"

토큰은 `.env` 에. .env 분실 시 새로 생성 (`openssl rand -hex 32`) 하고 `.env` + 모든
클라이언트에 업데이트. 새 `.env` 로드 (서버 재시작) 순간 옛 토큰 무효화.
