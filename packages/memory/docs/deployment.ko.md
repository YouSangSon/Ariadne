> [English](deployment.md) | **한국어**

# 배포

이 문서는 Akasha의 production 배포를 다룹니다. 로컬 개발 셋업은
[README.ko.md](../README.ko.md), 운영 절차 (백업, 복원, compaction) 는
[operations.ko.md](operations.ko.md) 참고.

## 토폴로지

가장 작은 production 배포는 한 호스트에서 컨테이너 3개 (Postgres, Qdrant,
앱) 를 실행하는 형태입니다. 번들된 `compose.yaml` 이 정확히 이 구성입니다.

```
┌─────────── host ────────────┐
│  reverse-proxy (nginx/caddy)│ ← TLS, optional
│            │                │
│   port 8787│                │
│            ▼                │
│         ┌─app─┐             │
│         │     │             │
│  ┌──────┼─────┼──────┐      │
│  │      │     │      │      │
│  ▼      ▼     ▼      ▼      │
│ pg    qdrant ⌷⌷⌷ disk       │
└─────────────────────────────┘
```

멀티-replica 배포는 외부 Postgres + Qdrant (managed 또는 self-hosted) 와
load balancer 뒤의 다중 `app` 인스턴스 사용.

## 배포 전 체크리스트

- [ ] **강한 secret** — `POSTGRES_PASSWORD`, `QDRANT_API_KEY`,
      `MEMORY_API_TOKENS` 를 생성한 값(`openssl rand -hex 32`)으로 설정. 앞의 두
      값이 없으면 Compose가 멈춤. 서버는 loopback이 아닌 host에서 옛 예시 토큰
      `local-dev-token` 을 거부.
- [ ] **바인드 / TLS** — Compose는 포트를 `127.0.0.1` 에만 공개. Compose 없이
      실행하면 `HOST=0.0.0.0` 은 TLS 종단하는 reverse proxy 뒤에서만.
      proxy 없이 `0.0.0.0` 으로 인터넷 직접 노출은 지원하지 않음.
- [ ] **토큰-org 바인딩** — production `MEMORY_API_TOKENS` 는 토큰을 org에
      바인딩 (`token:org` 문법) 해서 멀티-테넌트 격리 강제. 에이전트에는 `write` 나
      `read` [역할](configuration.ko.md#토큰-역할)을 줍니다. 고정 토큰은 기계용이며,
      사람은 OAuth로 로그인하게 하세요.
- [ ] **Rate limit** — `RATE_LIMIT_PER_MINUTE` 을 production 적합한 값
      (예: 300) 으로 설정. unset = 무제한, 권장 안 함.
- [ ] **Background sweeper** — Compose는 ingest sweeper를 켬. 그 밖에는 지속 실행 HTTP replica 하나에서 compaction/ingest
      sweeper를 켜거나, sweeper env flag를 설정한 전용
      `npm run start:worker` 프로세스 하나를 실행.
- [ ] **백업** — `npm run backup:create` 를 cron / systemd timer로 스케줄,
      `npm run restore:smoke` 로 정기 검증.
- [ ] **자원 한도** — Compose 서비스마다 메모리 2 GB와 CPU 2개까지 사용.
      `APP_MEMORY_LIMIT`, `APP_CPU_LIMIT` 과 `POSTGRES_`, `QDRANT_` 로 시작하는 같은
      이름으로 바꿈. CPU가 하나인 기계에서는 CPU 한도를 `1` 로 설정하세요. 그러지
      않으면 Docker가 컨테이너를 시작하지 않습니다.
- [ ] **모니터링** — `/readyz` 를 오케스트레이터 readiness probe에 연결,
      pino 로그 (stderr) 를 로그 aggregator에 연결. `/readyz` 는 Postgres를 항상
      프로브하고, `VECTOR_BACKEND=qdrant` 일 때만 Qdrant, `EMBEDDING_PROVIDER=openai`
      일 때만 OpenAI를 프로브합니다. Postgres에 연결할 수 없으면 503을
      반환해 오케스트레이터가 트래픽을 자동으로 drain합니다. Qdrant나 OpenAI만 실패하면
      200과 `degraded` 를 반환합니다.

## 단일 호스트 compose 배포

번들된 `compose.yaml` 은 단일 호스트 배포 production-grade:

```bash
# 1. Clone
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne/packages/memory

# 2. production .env (dev 값 재사용 금지!)
(umask 077 && cp .env.example .env)
${EDITOR:-vim} .env
#   - MEMORY_API_TOKENS 에 token:org 바인딩
#   - 강한 POSTGRES_PASSWORD, QDRANT_API_KEY
#   - RATE_LIMIT_PER_MINUTE=300
#   - COMPACTION_SWEEP_ENABLED=true (또는 전용 worker에만 설정)
#   - NODE_ENV=production
#   HOST는 여기서 효과가 없음: Compose가 포트를 127.0.0.1에만 공개함.

# 3. 빌드 + 실행
docker compose up -d
docker compose exec app npm run db:migrate
docker compose logs -f app

# 4. 검증
curl http://localhost:8787/readyz | jq
```

Postgres 단독 배포에서는 `VECTOR_BACKEND=pgvector` 를 설정하고, DB admin으로
`vector` 확장을 한 번 활성화한 뒤 Qdrant 자격증명을 생략할 수 있습니다. 함께 제공하는
`compose.yaml` 은 Qdrant도 띄우므로 `QDRANT_API_KEY` 가 여전히 필요합니다.
이 모드에서 `/readyz` 는 Qdrant를 프로브하지 않습니다.

## 인터넷 없이 설치하기

프로세서 종류(`uname -m`)가 같고 인터넷이 되는 컴퓨터에서 파일을 준비합니다. 위의 2단계처럼
`.env` 를 만들고 `packages/memory` 에서 실행하세요:

```bash
docker compose pull postgres qdrant
docker compose build app
docker compose up -d --wait postgres qdrant
docker compose run --rm app npm run db:migrate
docker compose run --rm app node dist/src/cli.js pack --organization-id default --project warm-up --task "load the model"
docker compose run --rm --no-deps app ls node_modules/@huggingface/transformers/.cache/Xenova
docker save -o akasha-images.tar $(docker compose config --images)
docker compose run --rm --no-deps -T app tar -C node_modules/@huggingface/transformers/.cache -c . > akasha-model.tar
```

`ls` 가 `all-MiniLM-L6-v2` 를 출력해야 합니다. 비어 있으면 모델을 내려받지 못한 것이고, 이유는 바로
앞 명령의 출력에 있습니다.

`Ariadne` 폴더(`.env` 제외), `akasha-images.tar`, `akasha-model.tar` 를 다른 컴퓨터로 복사합니다.
서비스 이미지의 이름이 폴더 이름에서 나오므로 폴더 이름을 그대로 둡니다. 그 컴퓨터에서 `.env` 를 새로
만들고 `packages/memory` 에서 실행하세요:

```bash
docker load -i akasha-images.tar
docker compose run --rm --no-deps -T app tar -C node_modules/@huggingface/transformers/.cache -x < akasha-model.tar
docker compose up -d --no-build
docker compose exec app npm run db:migrate
curl http://localhost:8787/readyz
```

업그레이드할 때는 모든 단계를 다시 합니다. `EMBEDDING_PROVIDER=openai` 는 네트워크가 필요하니 기본값을
그대로 두세요. 백업 작업처럼 컨테이너 밖에서 실행하는 명령에는 `node_modules` 도 필요하므로,
`npm ci && npm run build` 를 마친 폴더를 복사하세요.

## Reverse proxy 뒤에서

### nginx

```nginx
server {
  listen 443 ssl http2;
  server_name memory.example.com;

  ssl_certificate     /etc/letsencrypt/live/memory.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/memory.example.com/privkey.pem;

  location / {
    proxy_pass         http://127.0.0.1:8787;
    proxy_set_header   Host              127.0.0.1;
    proxy_set_header   X-Real-IP         $remote_addr;
    proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header   X-Forwarded-Proto $scheme;

    # health probe는 proxy 레이어 rate limit 불필요.
    # MCP/HTTP API는 자체 토큰별 bucket 보유.
  }
}
```

proxy가 외부 트래픽을 loopback 포트로 전달합니다. Compose는 포트를 그곳에만
공개합니다. Compose 없이 실행하면 `.env` 에 `HOST=127.0.0.1` 을 설정하세요.

loopback에 바인드된 앱은 `/mcp` 와 `/v1/*` 의 `Host` 로 loopback 이름만 받습니다.
그래서 proxy가 이 헤더를 바꿔 보내야 하며, 공개 이름을 그대로 보내면 403이
반환됩니다.

proxy를 붙이기 전에 `MEMORY_API_TOKENS` 나 OAuth를 설정하세요. 앱은 loopback에서
인증 설정 없이도 시작하므로, 그대로 두면 proxy가 로그인 없이 공개하게 됩니다.

### Caddy

```caddy
memory.example.com {
  reverse_proxy 127.0.0.1:8787 {
    header_up Host 127.0.0.1
  }
}
```

Caddy가 TLS 자동 처리.

## 기존 데이터 마이그레이션

기존 메모리 store를 Akasha로 이전하는 경우:

1. **레코드를 `add_memory` 호출로 포맷** (CSV → 스크립트 → API).
2. **Bulk insert** — HTTP API 또는 직접 Postgres COPY (이후 `reindex_memory`
   로 Qdrant 채움).
3. **dry-run 먼저 적용** — 무엇이 archive 될지 확인 후 만족하면
   `dryRun=false`.

## 업그레이드

새 버전은 시작할 때 스키마를 바꿀 수 있고, 그러면 옛 버전이 그 데이터베이스를
거부합니다. 먼저 백업하고 검증한 뒤 [operations.ko.md §메모리 서비스
업그레이드](operations.ko.md#메모리-서비스-업그레이드)를 따르세요. 되돌아가는 방법도
있습니다. Qdrant, pgvector, PostgreSQL은 [§벡터 저장소
업그레이드](operations.ko.md#벡터-저장소-업그레이드)를 보세요.

## 스케일링 노트

앱 프로세스는 토큰별 프로세스-local in-memory rate limiter 외에는
stateless. round-robin load balancer 뒤의 다중 replica 가능. 단, 각 replica가
자체 bucket을 가지므로 application rate limit의 유효 한도는 replica 수만큼
커질 수 있습니다. 배포 전체의 엄격한 quota가 필요하면 공유 reverse proxy
또는 edge 계층에서 제한하세요.

**Sweeper 조정**: 기본값으로는 `COMPACTION_SWEEP_ENABLED=true` 및/또는
`INGEST_SWEEP_ENABLED=true` 를 지속 실행 HTTP replica **하나**에서만 켜거나,
HTTP replica에서는 끄고 해당 env flag를 설정한 전용 `npm run start:worker`
프로세스 하나를 실행합니다. 각 sweep tick은 atomic 한
`UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING`
문 하나로 pending row를 claim하고 `qdrant_next_retry_at` 을 짧은
visibility window 로 밀어 worker 크래시 후에도 자동 재처리되게 합니다.
더 높은 cleanup throughput 이 필요하면 worker를 늘릴 수 있지만, 불필요한 중복
Qdrant 트래픽을 피하려면 기본 권장값은 여전히 단일 worker 입니다.

**Postgres 스케일링**: read replica 미지원 (`searchMemory`, `listMemory` 는
항상 primary 읽음). 높은 read 볼륨은 vertical scale.

**Qdrant 스케일링**: Qdrant cluster 지원. 현재 단일 인스턴스 클라이언트는
cluster fan-out 안 하지만, `QDRANT_URL` 은 Qdrant-호환 endpoint 모두 수용.

## 오프-호스트 백업

같은 기계에 있는 복사본은 그 기계와 함께 사라지고, 기계를 장악한 사람이 지울 수
있습니다. 다른 복사본을 두는 방법은 두 가지입니다.

**백업 호스트가 가져가기(권장).** 서비스 호스트는 복사본에 접근할 수 없습니다.
`BACKUP_TARGET_HOST` 를 비워 두세요. 백업은 만든 계정만 읽을 수 있으므로, 백업 호스트의
공개 key를 그 계정의 `~/.ssh/authorized_keys` 에 넣고 이 폴더 읽기만 허용합니다.
`rrsync` 는 rsync에 들어 있습니다:

```text
command="rrsync -ro /var/lib/developer-memory-os/backups",restrict ssh-ed25519 AAAA... backup-host
```

그다음 야간 백업 뒤에 백업 호스트에서 다음을 실행합니다. `/` 는 백업 폴더를 뜻합니다:

```bash
rsync -a --ignore-existing <계정>@memory.example.com:/ /srv/akasha-backups/
```

정해진 기간 동안 모든 버전을 보관하는 저장소(object lock, write-once)도 좋습니다.

**서비스 호스트가 보내기.** `BACKUP_TARGET_HOST` 는 로컬 스냅샷이 끝난 뒤 scp 복사를 켜고,
`backup:verify` 가 두 복사본을 모두 확인합니다. passphrase 없는 SSH key가 필요하므로,
서비스 호스트를 장악한 사람은 이 복사본도 지울 수 있습니다:

```bash
BACKUP_DIR=/var/lib/developer-memory-os/backups
BACKUP_TARGET_HOST=backup@backup.example.com
BACKUP_ENCRYPTION_KEY_FILE=/run/secrets/akasha-backup-data-key
```

두 방법 모두:

- `BACKUP_ENCRYPTION_KEY_FILE` 을 설정합니다. 그러면 artifact가 암호화되고, 암호화하지
  않은 복사본이 호스트를 떠나지 않습니다.
- key와 `.env` 사본은 비밀번호 관리자나 secret 저장소에 둡니다. 백업 옆이나 서비스
  호스트에만 두지 마세요. key와 백업을 함께 가진 사람은 모든 것을 읽을 수 있습니다. key가
  없으면 아무도 복원할 수 없습니다.
- 침입을 늦게 알아차릴 수 있는 기간보다 오래 보관합니다. 예: 90일.

스케줄과 보관은 [docs/operations.ko.md](operations.ko.md)를 보세요.

## 재해 복구

**주의:** `/readyz` 는 Postgres, 활성 벡터 백엔드 (`VECTOR_BACKEND=qdrant` 일 때만
Qdrant; pgvector는 Postgres 사용), `EMBEDDING_PROVIDER=openai` 일 때 OpenAI를
능동적으로 프로브합니다. Postgres에 연결할 수 없으면 503, 다른 것만 실패하면 200과 `degraded` 를 반환합니다.
Transient 실패 복구 시 다음 요청이 canonical-services singleton을 다시
부트스트랩합니다 (앱 재시작 불필요).

호스트가 완전히 사라지면 최신 백업에서 복원합니다. 백업 파일과, 따로 보관한 `.env` 와
백업 key가 필요합니다.

1. 새 호스트에 저장소를 clone하고 백업을 만든 커밋(manifest의 `productCommit`)을
   checkout합니다. `.env` 를 놓고 `docker compose up -d --wait postgres qdrant` 를
   실행합니다.
2. 파일을 checksum과 비교합니다. `npm ci && npm run build` 뒤에, `BACKUP_DIR` 를 복사한
   파일로 설정하고 `BACKUP_TARGET_HOST` 를 비운 채 `npm run backup:verify` 를 실행합니다.
   24시간이 지난 백업은 그 이유를 알리며 거절합니다. 그때는 각 파일의 `sha256sum` 을
   manifest와 비교하세요.
3. `.enc` 파일을 [복호화](self-hosted-operations.ko.md#야간-백업)합니다.
4. [Production 복원](operations.ko.md#production-복원)을 합니다. PostgreSQL을 넣고 행 수를
   manifest와 비교한 뒤 Qdrant를 넣고 앱을 시작합니다.
5. 복원한 서버 자체를 확인합니다. `restore:smoke` 는 별도의 일회용 스택에 복원하므로 이
   확인을 대신하지 않습니다.

   ```bash
   curl -fsS http://127.0.0.1:8787/readyz | jq          # 모든 check가 "ok"
   node dist/src/cli.js index-check --all               # 벡터가 PostgreSQL과 일치
   curl -fsS -X POST http://127.0.0.1:8787/v1/memory/search \
     -H "Authorization: Bearer ${MEMORY_API_TOKENS%%[:,]*}" -H "Content-Type: application/json" \
     -d '{"projectKey":"my-project","organizationId":"default","query":"text of a memory you know"}' | jq
   ```

6. 새 호스트에 백업 스케줄을 설정한 뒤 트래픽을 옮깁니다.

데이터와 시간이 얼마나 드는지는 [operations.ko.md §복구 목표](operations.ko.md#복구-목표)에
있습니다.
