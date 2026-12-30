> [English](self-hosted-operations.md) | **한국어**

# 자체 호스팅 운영

이 runbook은 기본 Qdrant 또는 Postgres 단독 배포용 pgvector를 쓰는 활성
Postgres 운영자 스택을 다룹니다. SQLite는 역사적 계획/설계 문서에만 남아
있으며 배포된 런타임 경로의 일부가 아닙니다.

## 배포 운영

데이터 플레인과 운영자 서비스를 시작합니다:

```bash
(umask 077 && cp .env.example .env)
${EDITOR:-vim} .env   # POSTGRES_PASSWORD, QDRANT_API_KEY, MEMORY_API_TOKENS 설정
docker compose build app
docker compose up -d postgres qdrant
npm run build
docker compose run --rm app npm run db:migrate
docker compose up -d app
```

서비스에 [별도의 데이터베이스 사용자](security.ko.md#데이터베이스-사용자)를 만들었다면 migrate는 그
절의 명령으로 실행합니다.

비공개 운영자 surface를 확인합니다:

```bash
curl http://127.0.0.1:8787/healthz
```

예상 응답:

```json
{"success":true,"data":{"ok":true,"version":"1.0.0"}}
```

## 야간 백업

관련 환경 변수를 확인한 후 패키지된 백업 작업을 실행합니다:

```bash
npm run backup:create
```

관련 변수:

- `BACKUP_DIR`
- `DATABASE_URL`
- `VECTOR_BACKEND`
- `QDRANT_URL`
- `QDRANT_COLLECTION_NAME` (선택 사항, 기본값 `memory_chunks_v1`)
- `QDRANT_API_KEY` (인증 없는 로컬 배포에서는 선택 사항)
- `BACKUP_TARGET_HOST` (선택 사항; 비어 있지 않으면 백업 스크립트가 `ssh`/`scp` 로 artifact 복사)
- `BACKUP_TARGET_DIR` (선택 사항, 원격 호스트의 `BACKUP_DIR`가 기본값)
- `BACKUP_ENCRYPTION_KEY_FILE` (선택 사항; KMS/secret manager가 제공하거나
  직접 배치한 32-byte AES data key)
- `BACKUP_ENCRYPTION_KEEP_PLAINTEXT` (선택 사항; 기본 false)

호스트를 떠나는 모든 복사본에는 `BACKUP_ENCRYPTION_KEY_FILE` 을 설정하세요. key는
`(umask 077 && openssl rand -hex 32 > akasha-backup-data-key)` 로 만들고, [key와 `.env` 를
백업과 따로 보관](deployment.ko.md#오프-호스트-백업)합니다.

`VECTOR_BACKEND=qdrant` 에서는 `npm run backup:create` 가 Postgres와 Qdrant
snapshot data를 캡처합니다. 백업 스크립트가 생성하고 복사하는 파일:

- `postgres-YYYYMMDD-HHMM.sql.gz`
- `qdrant-YYYYMMDD-HHMM.snapshot`
- `qdrant-memory_chunks_v1-YYYYMMDD-HHMM.json`
- `manifest-YYYYMMDD-HHMM.json`

Qdrant metadata sidecar 파일명에는 collection 이름이 포함됩니다.

`BACKUP_ENCRYPTION_KEY_FILE` 이 설정되면 `backup:create` 는 Postgres dump와
Qdrant snapshot을 AES-256-GCM으로 암호화하고, manifest가 `.enc` artifact와
ciphertext checksum을 가리키도록 갱신하며, `BACKUP_ENCRYPTION_KEEP_PLAINTEXT=true`
가 아닌 한 plaintext artifact를 제거합니다. `BACKUP_TARGET_HOST` 도 설정되어
있으면 off-box로는 encrypted artifact, manifest, 민감하지 않은 Qdrant metadata
sidecar만 복사합니다. KMS 연동은 의도적으로 외부화되어 있습니다. backup job
직전에 KMS/secret manager가 data key를 `BACKUP_ENCRYPTION_KEY_FILE` 위치에
복호화/작성하고, job 이후 제거하도록 scheduler/secret-manager policy에서
관리하세요.

restore command 전에 artifact 하나를 복호화:

```bash
export BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/akasha-backup-data-key
export BACKUP_ENCRYPTED_INPUT=/var/lib/developer-memory-os/backups/postgres-YYYYMMDD-HHMM.sql.gz.enc
export BACKUP_DECRYPTED_OUTPUT=/var/lib/developer-memory-os/backups/postgres-YYYYMMDD-HHMM.sql.gz
npm run backup:decrypt
```

[production 복원](operations.ko.md#production-복원)이 이 위치에서 파일을 찾습니다. 이 파일에는 모든
기억이 평문으로 들어 있으니 복원이 끝나면 지우세요.

`VECTOR_BACKEND=pgvector` 에서는 벡터가 Postgres 안에 있으므로 Qdrant 스냅샷
데이터는 논리 데이터 경로의 일부가 아닙니다. `npm run backup:create` 는 pgvector
에서 `scripts/snapshot-qdrant.sh` 를 건너뛰므로 pgvector operator는 backup에
`QDRANT_URL` 이 필요하지 않습니다. 현재 환경 기본값과 무관하게 backend를
고정하려면 `npm run backup:create:qdrant` 또는 `npm run backup:create:pgvector`
를 사용하세요.

### systemd timer 예시

`/etc/systemd/system/akasha-backup.service`:

```ini
[Unit]
Description=Akasha backup
Wants=network-online.target
After=network-online.target
# Tells you about a failure; see the alert unit below.
OnFailure=akasha-alert@%n.service

[Service]
Type=oneshot
WorkingDirectory=/opt/akasha
EnvironmentFile=/opt/akasha/.env
# DATABASE_URL in .env must use a host address such as 127.0.0.1.
ExecStart=/usr/bin/npm run backup:create
ExecStartPost=/usr/bin/npm run backup:verify
```

`/etc/systemd/system/akasha-backup.timer`:

```ini
[Unit]
Description=Run Akasha backup nightly

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true
Unit=akasha-backup.service

[Install]
WantedBy=timers.target
```

활성화:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now akasha-backup.timer
```

`/etc/systemd/system/akasha-alert@.service` 는 실패한 unit의 이름을 보냅니다. 메일이나
채팅을 보내는 자체 명령을 사용하세요:

```ini
[Unit]
Description=Report the failure of %i

[Service]
Type=oneshot
ExecStart=/usr/local/bin/notify-operators "%i failed on %H"
```

매주 하는 복원 테스트는 `/etc/systemd/system/akasha-restore-smoke.service` 를 백업
서비스처럼 만들되, `ExecStart=/usr/bin/npm run restore:smoke` 와 [`RESTORE_*`
설정](#복원-스모크-테스트)을 담은 두 번째 `EnvironmentFile=` 을 씁니다. timer에는
`OnCalendar=Sun *-*-* 05:00:00` 을 씁니다.

## 백업 검증

최신 manifest에 대해 검증 도우미를 실행합니다:

```bash
npm run backup:verify
```

최신 manifest가 24시간 미만이고, 그 안의 모든 파일이 `BACKUP_DIR` 에 있으며 checksum이
manifest와 같을 때만 통과합니다. `BACKUP_TARGET_HOST` 를 설정하면 그 호스트의 manifest와
파일도 같아야 합니다. 설정하지 않으면 다른 호스트에 복사본이 없다고 출력합니다.

## 복원 스모크 테스트

`BACKUP_DIR`의 최신 manifest에 대해 일회성 복원 확인을 실행합니다. 실행 중인 서버가
아니라 백업을 확인합니다.

source와 restore container, port, volume, credential, 임시 backup directory를 모두
소유하는 기본 Qdrant 로컬 전체 검증은 저장소 runner로 실행합니다. 사용 중인 port는
거부하며 기존 배포에는 연결하지 않습니다:

```bash
./tests/eval/run-backup-restore.sh
```

HTTP MCP 인증을 위해 `RESTORE_SMOKE_API_TOKEN`에 복원 앱의 `MEMORY_API_TOKENS`에 등록한 토큰을 지정합니다. `RESTORE_SMOKE_EXPECTED_CONTENT`를 지정하면 검색 본문과 팩의 선택된 memory ID 및 본문까지 확인합니다. 일회성 runner는 이를 자동 설정하고 Qdrant point의 ID·payload·vector가 원본과 같은지도 검사합니다.

Qdrant manifest는 `RESTORE_QDRANT_URL` 과
`RESTORE_SMOKE_QDRANT_RESTORE_CMD` 를 요구합니다. pgvector manifest는 Qdrant
restore 단계를 건너뛰고 `VECTOR_BACKEND=pgvector` 로 검증합니다.

암호화한 백업에는 `BACKUP_ENCRYPTION_KEY_FILE` 이 필요합니다. 파일은 `TMPDIR` 아래의 비공개
폴더에 복호화하고, 복원 명령은 그 경로를 받으며, 폴더는 끝날 때 지웁니다. 행 수를
호스트에서 세므로 `RESTORE_POSTGRES_URL` 은 호스트에서 접속할 수 있어야 합니다. 일회용
데이터베이스의 이름과 비밀번호는 같은 `.env` 에서 옵니다.

```bash
set -a; . ./.env; set +a
export RESTORE_POSTGRES_PORT=15432
export RESTORE_QDRANT_PORT=16333
export RESTORE_APP_PORT=18787
export RESTORE_POSTGRES_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${RESTORE_POSTGRES_PORT}/${POSTGRES_DB}"
export RESTORE_QDRANT_URL="http://127.0.0.1:${RESTORE_QDRANT_PORT}"
export RESTORE_SMOKE_API_TOKEN="${MEMORY_API_TOKENS%%[:,]*}"
export RESTORE_SMOKE_PROJECT_KEY="project-alpha"
export RESTORE_SMOKE_ORGANIZATION_ID="default"
export RESTORE_SMOKE_SEARCH_QUERY="continue work"
export RESTORE_SMOKE_PACK_TASK="continue work"
export RESTORE_SMOKE_POSTGRES_RESTORE_CMD='set -eu; sql="$(mktemp)"; trap "rm -f -- \"$sql\"" EXIT; gunzip -c "$RESTORE_SMOKE_POSTGRES_ARTIFACT_PATH" > "$sql"; psql -X -v ON_ERROR_STOP=1 "$RESTORE_POSTGRES_URL" < "$sql"'
export RESTORE_SMOKE_QDRANT_RESTORE_CMD='curl -fsS -H "api-key: $QDRANT_API_KEY" -X POST "$RESTORE_QDRANT_URL/collections/$RESTORE_SMOKE_QDRANT_COLLECTION_NAME/snapshots/upload?priority=snapshot" -F "snapshot=@$RESTORE_SMOKE_QDRANT_ARTIFACT_PATH"'
npm run restore:smoke
```

Qdrant manifest에서 이 도우미는:

- `docker compose -f compose.yaml -f compose.restore-smoke.yaml -p restore-smoke up -d postgres qdrant` 부팅
- `BACKUP_DIR`에서 최신 매니페스트 및 아티팩트 경로 해석
- 최신 Postgres 덤프를 격리된 데이터베이스에 복원
- 최신 Qdrant 스냅샷을 격리된 벡터 스토어에 복원
- 모든 테이블의 행 수, 스키마 번호, 벡터 수를 manifest와 비교하고 백업이 만들어진 지 얼마나 됐는지 출력
- 두 복원이 성공한 후에만 `app` 서비스를 시작하고 `/readyz`를 기다림. 빈 데이터베이스에서 서버가 준비될 때까지 걸린 시간을 출력
- 복원된 앱의 인증된 HTTP MCP로 `search_memory` 쿼리 하나와 `build_context_pack` 호출 하나 실행
  (`RESTORE_SMOKE_ORGANIZATION_ID` 설정 시 이를 사용, 의도적인 legacy org-blind check는 `LEGACY_ANONYMOUS_SEARCH=true`)
- `docker compose -f compose.yaml -f compose.restore-smoke.yaml -p restore-smoke down -v`로 일회성 환경 해체

pgvector manifest에서는 pgvector compose overlay를 함께 사용하고, Postgres dump만
복원하며, Qdrant snapshot command를 건너뛰고 같은 search/context-pack check를
`VECTOR_BACKEND=pgvector` 로 실행합니다.

셸 명령이 중간에 실패해도 수동 해체가 안전합니다:

```bash
docker compose -f compose.yaml -f compose.restore-smoke.yaml -p restore-smoke down -v
```
