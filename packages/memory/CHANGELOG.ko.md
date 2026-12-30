> [English](CHANGELOG.md) | **한국어**

# 변경 내역

Ariadne memory 패키지의 주요 변경 사항을 기록합니다. 형식은
[Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를, 버전은
[Semantic Versioning](https://semver.org/lang/ko/spec/v2.0.0.html)을 따릅니다.

## [Unreleased]

### 추가

- 잘못 고친 기억을 되돌릴 수 있습니다. `update_memory`가 이전 글을 남기고
  `previousArchiveId`로 답하며, `unarchive_memory`가 그 글을 같은 기억에 되돌립니다.
  기억마다 최근 수정 20번의 이전 글이 `retention`이나 `erase`가 지울 때까지 남습니다.
  업그레이드하면 마이그레이션 `018`이 적용됩니다.
- `list_memory`와 기억 관리 화면이 모델에 내리는 지시처럼 읽히는 기억을 표시하므로, 누가
  심은 기억을 찾을 수 있습니다.
- `reindex --all` 이 모든 조직, 프로젝트, 사용자의 벡터를 다시 만듭니다.
- `index-check` 가 Qdrant나 pgvector의 벡터를 데이터베이스와
  비교합니다. 차이가 있으면 1로 끝나고, `--repair` 로 고칩니다.
- `queue` 가 시도 횟수를 다 쓴 색인 작업을 보여 주고,
  `queue --requeue` 가 시도 횟수를 초기화해 다시 실행할 차례로 바꿉니다.
- `retention --older-than <N>d` 가 오래된 감사 행, context
  pack, 정리된 보관 행, 끝난 goal run을 세고, `--apply` 로 지웁니다. `--only` 로 이 중
  하나만 고릅니다.
- `export --organization-id <id> [--user <id>]` 가
  저장된 데이터를 JSON Lines로 씁니다.
- `list_audit_log` 를 `outcome` 과 시각(`since`, `until`)으로 거를 수 있습니다.
  감사 기록을 다른 시스템으로 복사하는 방법은 `docs/operations.ko.md` 에 있습니다.
- `--help` 가 memory CLI의 모든 명령을 보여 줍니다.
- 테이블을 바꾸거나 감사 기록을 고칠 수 없는 데이터베이스 사용자로 서비스를 돌릴 수
  있습니다. SQL은 `docs/security.ko.md`에 있습니다. 이런 사용자를 쓰면
  업그레이드 전마다 `MIGRATION_DATABASE_URL`에 테이블 소유자를 넣고
  migrate 명령을 실행하세요.
- 다른 컴퓨터의 PostgreSQL이나 Qdrant에 암호화 없이 접속하면 서버와
  migrate 명령이 시작할 때 경고합니다.
- `/readyz` 에 `schema` 검사가 생겼습니다. 더 새로운 빌드가 데이터베이스를
  마이그레이션했거나 마이그레이션이 끝나지 않았으면 503으로 답합니다.
- 오류 body에 프로그램이 믿고 쓸 수 있는 고정된 `error.code` 가 있습니다.
- `MAX_TOOL_CALLS_IN_PROGRESS` (기본 200)로 동시에 실행할 도구 호출 수를
  제한합니다. 넘으면 바쁘다고 거절합니다. 현재 수는
  `akasha_tool_calls_in_progress` 에서 봅니다.
- `COMPOSE_DATABASE_URL` 로 app 컨테이너가 다른 데이터베이스 사용자나 서버를 쓸 수 있습니다.
- `akasha_dependency_call_duration_seconds` 가 PostgreSQL, 벡터 저장소, 임베딩 제공자를
  부른 시간을 보여 줍니다.
- `akasha_http_request_duration_seconds` 가
  histogram이 되어 백분위수를 계산할 수 있습니다. `_count` 와 `_sum`
  은 그대로입니다.
- Non-loopback 호스트에서 static token에 조직이 없거나 32자보다 짧으면
  시작할 때 `auth.weak_tokens` 경고를 남깁니다.
- 백업 manifest에 테이블별 행 수, 벡터 수, 스키마 번호, 백업을 만든 버전과
  커밋을 기록합니다.
- 문서: 복구 목표, 서비스와 벡터 저장소를 업그레이드하고 되돌리는 방법, 모든 로그
  이벤트, Prometheus 알림 규칙 예시.
- MCP 도구가 읽기만 하는지, 추가하는지, 바꾸거나 지우는지 알려 줍니다. 클라이언트가
  `delete_memory` 앞에서는 확인을 받고 검색 앞에서는 받지 않을 수 있습니다.
  서버는 기억이 지시가 아니라 저장된 데이터라는 점도 클라이언트에 알립니다.
- `akasha_background_queue_oldest_due_seconds` 가 큐마다
  실행할 차례가 된 가장 오래된 작업이 기다린 시간을 보여 줍니다.
- `POSTGRES_IMAGE` 와 `QDRANT_IMAGE` 로 Compose 데이터베이스의 이미지를 고릅니다. 복원
  훈련도 같은 이미지를 씁니다.
- 거절한 요청의 지표가 바빠서 거절한 도구 호출도 셉니다.
- 문서: 토큰 바꾸기와 인터넷 없이 설치하기.

### 수정

- `compose.pgvector.yaml`처럼 `postgres:16-alpine` 볼륨을 pgvector 이미지로 바꿔 띄우면
  아무 알림 없이 글자 색인이 틀어져, 있는 행을 찾지 못하고 중복이 저장됐습니다. 이제 서버가
  그런 볼륨을 거부합니다. [데이터를 옮기는 방법](docs/troubleshooting.ko.md#another-c-library)을
  보세요.
- `compact_memory` 를 `dryRun: false` 로 실행하면 방금 추가한 것까지 프로젝트의 모든
  기억을 archive하던 문제. importance가 없는 기억의 점수가 0이었기 때문입니다. 이제
  importance가 있는 기억만 decay되고 `durable` 은 decay되지 않습니다. archive된
  기억을 되돌리려면 [Unarchive](docs/operations.ko.md#unarchive)를 보세요.
- NUL 문자나 surrogate 반쪽이 든 글에 500으로 답하던 문제. 이제 400으로 답합니다.
- 여러 에이전트가 같은 파일에 대한 메모를 동시에 저장하면 500을 받고 메모가
  사라지던 문제. PostgreSQL이 deadlock 때문에 저장 하나를 끝냈습니다.
- 데이터베이스 장애나 신호 없는 네트워크 단절 뒤에 재시작할 때까지 모든 호출이
  실패하던 문제. 그동안에도 `/readyz` 는 200을 답했고 worker는 아무 메시지 없이
  멈췄습니다. 이제 Postgres 연결에
  [시간 제한](docs/configuration.ko.md#시간-제한)이 있습니다.
- Qdrant나 embedding 서비스가 멈추면 기다리는 저장 열 개가 데이터베이스 연결을 모두
  차지해, 아무도 기억 목록조차 볼 수 없던 문제. 이제 연결의 절반은 읽기를 위해
  비워 둡니다.
- Qdrant나 embedding 서비스가 멈춘 동안 기억을 저장·수정·검색할 수 없고 모든 replica의
  `/readyz` 가 503을 답하던 문제. 이제 저장하고(`indexPending: true`) 글자로
  검색하며(`vectorSearchUnavailable: true`), Qdrant 없이도 서버가 시작되고, `/readyz` 는
  200과 `degraded` 를 답합니다. 그 기억을 나중에 색인하려면 `INGEST_SWEEP_ENABLED` 를 켜세요.
- sweeper가 5번 만에 포기해 약 1분의 장애로도 색인이 끝나지 않던 문제. 이제 약 하루 동안
  다시 시도합니다.
- `npm run db:migrate -- --dry-run` 이 옵션을 무시하고 스키마를 바꾸던 문제.
  이제 `db:migrate` 와 `backup:create` 는 인자를 거절합니다.
- memory CLI가 사용법 오류에 stack trace 대신 한 줄과 종료 코드 2로 답합니다.
- User 기억을 쓸 수 있는 호출마다 `git` 프로세스를 띄워 그동안 서버가 멈추던 문제.
  이제 Git 이메일을 한 번만 읽습니다.
- `/mcp` 가 `x-organization-id` 헤더를 보지 않아, 같은 호출이 `/v1` 과 다른 조직에서
  실행될 수 있었습니다. 또 `/mcp` batch는 호출 100개를 `RATE_LIMIT_PER_MINUTE` 요청
  1건으로 셌습니다. 이제 메시지마다 셉니다.
- OAuth authorization server가 멈춘 동안 유효한 토큰에도 401로 답해 클라이언트가
  로그아웃됐습니다. 이제 503으로 답합니다. 응답 없는 metadata 요청에 매달리지 않고,
  다른 issuer를 적은 metadata는 쓰지 않습니다.
- 만료 시각이나 주체가 없는 OAuth 토큰을 받아들였습니다.
- `add_memory` 가 문자열로 돌려준 ID를 `update_memory`, `tag_memory`,
  `delete_memory` 가 400으로 거절했습니다. 이제 ID를 문자열로도 숫자로도 받습니다.
- 없거나 이미 닫힌 goal run에 작업하면 500이 아니라 404로 답합니다. 도구가 직접
  확인해야 아는 입력 오류에는 400과 고칠 점으로 답합니다.
- `pg_dump` 가 실패해도 `backup:create` 가 정상 checksum을 가진 빈 dump를 쓰고
  exit 0으로 끝나던 문제. 이제 실패로 끝나며 아무것도 쓰지 않습니다. 이전
  dump는 `gunzip -t FILE` 이 통과하고 `gunzip -c FILE | tail -n 20` 에
  `PostgreSQL database dump complete` 가 나오는지 하나씩 확인하세요.
- 백업 파일을 소유자만 읽을 수 있습니다.
- Postgres 연결이 끊겨도 서버가 종료되지 않습니다.
- embedding 모델 다운로드에 실패하면 다음 호출에서 다시 시도합니다.
- 예시 `.env` 를 쓰면 compose의 `app` 컨테이너가 Qdrant 대신 자기 자신에게
  연결하던 문제. `.env` 에 `QDRANT_URL=http://localhost:6333` 이 있으면
  `COMPOSE_QDRANT_URL=http://qdrant:6333` 을 추가하세요. 외부 `QDRANT_URL` 은
  그대로 동작합니다.
- OAuth와 `PG_*` 설정이 컨테이너에 전달됩니다. `.env` 의 빈 `MCP_OAUTH_*` 줄은
  전에는 무시됐지만 이제 시작을 막습니다.
- 종료할 때 열린 MCP 이벤트 스트림을 바로 닫고, 다른 요청에는 20초를 줍니다.
  이전에는 스트림이 열려 있으면 종료가 끝나지 않았습니다.
- 시작할 때 Postgres나 Qdrant가 준비되지 않으면 background sweeper가 꺼진 채로
  남지 않고 준비될 때까지 다시 시도합니다.
- 바뀌지 않은 스키마를 시작할 때마다 다시 적용하지 않아, 재시작이 실행 중인
  백업을 기다리지 않습니다. `npm run db:migrate` 는 항상 적용합니다.
- production 복원 절차가 첫 오류에서 멈춥니다. 새 DB에 복원한 뒤 이름을 바꾸므로,
  dump에 문제가 있어도 현재 데이터가 남습니다.
- `http://localhost:4873/@acme/ui` 같은 URL이 든 메모를 데이터베이스
  자격증명으로 오인해 거부하던 문제.
- `current` 같은 심볼릭 링크를 거쳐 시작하면 서버, worker, MCP 서버와 CLI,
  migrate, 백업 명령이 아무 일도 하지 않고 성공으로 끝나던 문제.
- CLI 명령이 실패하면 stack 대신 한 줄만 출력합니다.
- `title` 이나 `importance` 같은 값만 바꾼 `update_memory` 는 벡터 색인에 옛 값을
  남겼습니다. 이제 고칠 때마다 기억을 다시 색인합니다.
- 색인을 포기한 기억을 다시 저장하면 그 색인을 다시 시작합니다.
- 1 MB가 넘는 body를 아직 보내고 있던 클라이언트는 413 답 대신 끊긴 연결을 볼 수
  있었습니다.
- 실패한 색인 작업을 되돌리는 runbook 절차가 시도 횟수를 남겨 두어 다음 sweep이
  시도하지 않고 포기했습니다. 이제 `queue --requeue` 를 씁니다.
- `add_memory_interactive`는 새 기억이 아직 벡터 인덱스에 없다는 사실을
  알려 주지 않았습니다. 이제 `add_memory`처럼 `indexPending`을 돌려줍니다.
- 백업 중에 스키마를 올리면 백업이 끝날 때까지 모든 쿼리가 기다렸습니다. 이제 5초씩
  기다리며 다른 쿼리를 먼저 보내고, 5번 시도한 뒤 분명한 메시지로 끝납니다. 백업이
  끝나면 다시 시작하세요.
- sweep 중에 서버를 멈추면 작업을 최대 100개까지 기다렸습니다. 이제 실행 중인
  작업만 기다리고 나머지는 나중에 처리합니다.
- OpenAI readiness 프로브가 `OPENAI_BASE_URL` 을 씁니다.
- 모든 401에 `WWW-Authenticate` 헤더가 있고, 토큰을 보냈으면
  `error="invalid_token"` 이 들어갑니다. OAuth metadata는
  issuer를 설정한 그대로 싣습니다.
- 데이터베이스 연결을 제때 얻지 못한 호출에 500 대신 503 `busy` 로 답합니다.
- Qdrant 백업이 실패해도 Qdrant 서버에 collection 사본을 남기지
  않습니다. 이전 백업이 남긴 사본은 한 번 지우세요. 방법은
  `docs/operations.ko.md`에 있습니다.
- Qdrant 스냅샷을 서버의 checksum과 비교하고, 백업의 모든 요청에 시간 제한을
  둡니다.
- `restore:smoke` 가 암호화한 백업을 복원합니다.
  `BACKUP_ENCRYPTION_KEY_FILE` 이 필요합니다.
- 문서: 복원 명령이 공개된 Qdrant key를 기본값으로 쓰지 않고, 재해 복구가 복원한
  서버 자체를 확인합니다.
- 같은 분에 `backup:create` 를 두 번 실행하면 두 백업의 파일이 섞일 수 있었습니다. 이제
  거절합니다.
- `BACKUP_TARGET_HOST` 를 설정하면 `backup:verify` 가 끝나지 않아, 다른 호스트의 복사본을
  확인한 적이 없었습니다. 문서의 systemd unit에서는 그 뒤로 야간 백업이 알림 없이
  멈췄습니다.
- `backup:decrypt` 가 2 GiB가 넘는 파일을 읽지 못했습니다.
- `restore:smoke` 는 복원한 서버가 벡터를 검색하지 못해도 통과했고, 업그레이드 뒤에도 옛
  빌드를 시험했습니다. 이제 실패로 처리하고 이미지를 먼저 빌드합니다.

### 변경

- `backup:create` 는 PostgreSQL dump에 데이터베이스 권한을 넣지 않습니다. 새 서버에 없는
  사용자의 권한 한 줄이 복원 전체를 멈추게 했습니다. 다른 사용자에게 권한을 주었다면
  복원한 뒤 [다시 주세요](docs/security.ko.md#데이터베이스-사용자).
- 스키마가 바뀌기 전 버전의 서버, worker, CLI는 더 새로운 데이터베이스에서 시작을
  거부합니다. 전에는 자기 SQL을 다시 적용하고 옛 버전으로 표시했습니다. 이번 버전부터
  적용되며 그 전 버전은 막지 못합니다.
- Postgres가 서버의 문장은 30초 뒤에, lock 대기는 10초 뒤에 끝냅니다. 같은 기억을
  바꾸는 다른 쓰기를 더 오래 기다린 쓰기는 503을 받고 다시 시도하면 됩니다.
  PgBouncer 뒤에서는 [새 제한을 허용](docs/configuration.ko.md#pgbouncer)하기
  전에는 서버가 연결하지 못합니다.
- Qdrant나 OpenAI embeddings API 호출은 10초 뒤에 끝나고, OpenAI 호출은 두 번이
  아니라 한 번만 다시 합니다. 더 느린 환경이면
  [`REMOTE_CALL_TIMEOUT_MS`](docs/configuration.ko.md#qdrant와-openai-호출)를 늘리세요.
- 보안 정책을 저장소 루트로 옮겼다. 72시간·7일·30일 응답 약속은 더 이상 적용하지
  않는다. 출시한 적이 없는 1.0.x를 지원 버전에서 뺐다.
- 검색의 단어 비교는 검색어의 앞 10,000자와 단어 128개까지만 봅니다. 뜻으로 찾는
  검색에는 긴 검색어도 전부 쓰입니다.
- 답을 받지 못해 같은 기억을 다시 저장하면 항목이 두 개 생겼습니다. 이제 처음 항목의
  id를 돌려줍니다. 하나라도 다른 기억은 따로 남습니다.
- `/mcp` 의 `tools/call` 에 필요한 scope나 역할이 없으면 200과 도구
  오류 대신 HTTP 403과 `insufficient_scope` challenge로
  답합니다. 그런 호출이 든 batch는 전체를 거부합니다.
- 1 MB가 넘는 `/v1` 요청 body에 400 대신 413으로 답합니다.
- `/healthz` 는 호스트와 포트 대신 패키지 버전을 알려 줍니다. MCP
  `serverInfo` 도 같은 버전을 씁니다.
- 각 readiness 프로브는 Kubernetes 기본 제한인 1초보다 짧은 800 ms
  뒤에 포기합니다.
- `restore:smoke` 는 복원한 데이터가 manifest와 다르면 실패하고, 백업이
  만들어진 지 얼마나 됐는지와 복원 시간을 출력합니다. 이제
  `RESTORE_POSTGRES_URL` 은 호스트에서 올바른 비밀번호로 접속할 수 있어야
  합니다.
- `backup:verify` 가 `BACKUP_TARGET_HOST` 없이도 동작합니다.
  이때 로컬 파일을 확인하고 다른 호스트에 복사본이 없다고 알립니다.
- Compose가 ingest sweeper를 기본으로 켭니다. 끄려면
  `INGEST_SWEEP_ENABLED=false` 를 설정하세요.
- Compose 서비스마다 메모리 2 GB와 CPU 2개까지 사용합니다. `APP_`,
  `POSTGRES_`, `QDRANT_` 뒤에 `MEMORY_LIMIT` 이나
  `CPU_LIMIT` 을 붙인 변수로 바꿉니다. CPU가 하나인 기계에서는 CPU 한도를
  1로 설정하세요.

### 보안

- 기억의 글을 고치거나 지워도 요약에는 옛 글이 남아 에이전트에게 계속 전달됐습니다. 이제
  요약을 보내지 않으면 새 글로 요약을 바꿉니다. 전에 고친 기억은 글을 다시 바꿀 때까지 옛
  요약이 남습니다.
- 세션 종료 hook이 세션 요약을 임시 폴더에 평문 파일로 남겼습니다. `init --force`를 다시
  실행해 hook을 바꾸고 남아 있는 `akasha-session-end.*` 파일을 지우세요.
- Compose가 이 저장소에 공개된 비밀번호로 Postgres와 Qdrant를 띄웠고, `.env.example`에는
  공개된 토큰이 있었습니다. 이제 `.env`에 `POSTGRES_PASSWORD`와 `QDRANT_API_KEY`가 없으면
  Compose가 멈추고, `./install.sh`는 무작위 값으로 `.env`를 만들며, 서버는 loopback이 아닌
  host에서 `local-dev-token`을 거부합니다. `.env` 없이 쓰던 데이터베이스는
  `POSTGRES_PASSWORD=memory`로 접속한 뒤 [비밀번호를 바꾸세요](docs/configuration.ko.md#postgres).
- 컨테이너는 권한을 높일 수 없고, `app` 컨테이너에는 Linux capability가 없으며, 컨테이너
  로그는 디스크를 채우지 않고 각각 50 MB에서 멈춥니다.
- 기억의 글을 지울 방법이 없던 문제. `delete_memory` 는 보관만 합니다. 새 `erase`
  명령으로 [영구 삭제](docs/operations.ko.md#영구-삭제)할 수 있습니다.
- Static token이면 언제나 기억을 지우고 감사 기록을 읽을 수 있던 문제.
  `token:org:write` 처럼 역할을 붙여 [부를 수 있는 도구](docs/configuration.ko.md#토큰-역할)를
  줄이세요. 역할이 없는 토큰은 전처럼 모두 부를 수 있습니다.
- 태그, project key, 검색어가 비밀값 필터를 거치지 않아, 그 안의 자격증명이 저장되거나
  로그에 남거나 임베딩 서비스로 나가던 문제.
- 하이픈으로 이은 100 KB 글을 한 번 검색하면 서버가 40초 동안 멈추던 문제.
- 감사 기록으로 누가 기억을 바꿨는지 알 수 없던 문제. HTTP 호출자가 모두
  `http-api` 였습니다. 이제 토큰이나 OAuth 사용자, 대상 기억, 바뀐 필드, 주소를
  남기고 403으로 거부한 호출도 기록합니다. `list_audit_log` 는 도구, actor, 기억으로
  거를 수 있습니다. 응답의 `x-request-id` 는 기록에도 있습니다.
- 여러 사람이 쓰는 서버에서 각자의 `scope: "user"` 기억이 scope 하나에 섞여, 조직의
  누구나 읽고 바꿀 수 있던 문제. 이제 OAuth 사용자는 자기 scope를 쓰고, 다른 사람의
  scope에는 `akasha:admin` 이 필요합니다. Static token을 쓴다면 `userScopeId` 를 적거나
  `DEVELOPER_MEMORY_USER_ID` 를 설정하세요. 둘 다 없는 user scope 호출은 이제 400으로
  실패합니다. 전에 저장한 user 기억을 계속 쓰려면
  [User scope](docs/configuration.ko.md#user-scope)를 보세요.
- `/v1/*` 에는 `/mcp` 에 있던 Host·Origin 확인이 없어, 웹 페이지가 내 컴퓨터에서 도는
  서버의 기억을 읽고 쓸 수 있던 문제. 이제 loopback bind에서 `/v1/*` 는 `Host` 로
  loopback 이름만 받고, 토큰과 OAuth가 모두 없으면 외부 `Origin` 도 거절합니다. 같은
  컴퓨터의 proxy가 공개 이름을 그대로 넘긴다면
  [Reverse proxy 뒤에서](docs/deployment.ko.md#reverse-proxy-뒤에서)처럼 `Host` 를
  바꾸세요.
- 비밀값 필터가 지금 쓰이는 토큰 형식을 놓치던 문제. 2026년 10월부터 쓰는
  GitHub Actions 토큰, GitLab·PyPI·npm·Hugging Face·Vault·Azure 토큰, AWS 임시
  키, Basic 자격증명, base64로 담긴 private key, 사용자 이름에 `@`가 있는 URL의
  비밀번호 등이며 이제 거부합니다.
  [전체 목록](docs/security.ko.md#secret-스크럽)을 보세요. 전에 저장한 기억은
  다시 검사하지 않습니다.
- 같은 표식을 반복한 1 MB 요청 하나가 비밀값 필터에서 서버를 몇 분 동안 멈출
  수 있던 문제.
- HTTP로 부른 MCP 도구와 토큰이 필요 없는 `/readyz` 가 데이터베이스 계정과 내부 주소가
  든 드라이버 메시지를 보여 주던 문제. 이제 이유는 서버 로그에만 남습니다.
- 저장하는 기억이나 검색어에 긴 웹 주소가 하나 있으면 서버가 몇 분 동안 멈출 수
  있었습니다. 이제 걸리는 시간이 글 길이에 비례합니다.
- 모델의 답에 공백이 길게 이어지면 `classify_memory_candidate`가 몇 분
  동안 멈출 수 있었습니다. 이제 바로 읽습니다.
- 눈에 보이지 않는 문자로 지시나 비밀값을 숨길 수 있었습니다. 이제 도구가 저장하고
  돌려주는 글에서 tag 문자, 글 방향 제어 문자, U+200B, U+2060을 지웁니다.
  잉글랜드, 스코틀랜드, 웨일스 깃발은 검은 깃발로 바뀝니다. 비밀값 필터는 보이지 않는
  문자를 모두 빼고 봅니다.
- 기본 임베딩 모델은 그날 페이지에 올라온 버전을 그대로 받았습니다. 이제 고정된 버전
  하나를 받습니다. 이미 모델이 있는 설치는 저장된 파일을 그대로 씁니다.
- 다른 사이트가 `/admin/memory` 를 끼워 넣을 수 없고 브라우저가 페이지를
  저장하지 않습니다.
- 앱 컨테이너의 파일 시스템은 volume과 `/tmp` 를 빼고 읽기 전용이며, 앱
  사용자는 프로그램 파일을 바꿀 수 없습니다.
- `install.sh` 가 만든 토큰을 조직 하나(`default` 또는
  `AKASHA_ORGANIZATION_ID`)에 묶고, 잠금 파일에 적힌 패키지만
  설치합니다.
- 암호화가 끝나기 전에 실패한 백업이 데이터베이스를 평문으로 남겼습니다. 이제 실패한
  백업의 파일을 지우고, 잘못된 키는 백업을 시작하기 전에 찾습니다.
- `backup:decrypt` 가 컴퓨터의 모든 사용자가 읽을 수 있는 파일을 만들었습니다. 이제 소유자만
  읽습니다.
- 백업 스크립트가 데이터베이스 비밀번호와 Qdrant 키를 프로그램 인자로 넘겨 프로세스 목록에
  보였습니다.
- 숨기거나 나눠 쓴 비밀값을 저장하기 전에 더 많은 형태로 찾습니다.

## [1.0.0]

[Ariadne](https://github.com/YouSangSon/Ariadne)에 포함된 memory 패키지의 첫
릴리스입니다.

- 원본 레코드는 Postgres에 저장합니다. 검색 인덱스는 Qdrant나
  pgvector(`VECTOR_BACKEND`)에 두며 원본에서 다시 만들 수 있습니다. 데이터베이스
  마이그레이션은 `001-016`입니다.
- 서비스 도구 21개를 MCP stdio, `/mcp`의 MCP Streamable HTTP, `/v1/*`의 JSON
  HTTP로 제공합니다. MCP 리소스, 프롬프트, 구조화된 도구 출력도 제공합니다.
- 임베딩은 기본적으로 로컬 `transformers`를 씁니다. `openai`와 결정론적
  `local` 제공자는 선택해서 켭니다.
- 조직 단위로 읽기와 쓰기를 제한합니다. 정적 bearer 토큰이나 OAuth/OIDC JWT
  검증, 저장 시 비밀값 거부, 감사 로그, 토큰별 요청 제한을 지원합니다.
- dry run을 지원하는 압축, 보관과 복원, write-ahead 수집 재시도를 제공합니다.
  백그라운드 sweeper는 전용 `npm run start:worker` 프로세스로 실행할 수 있습니다.
- 목표 실행(goal run), 바이트 예산을 지정할 수 있는 컨텍스트 팩, 엔티티 그래프와
  정정 영향 조회, `/admin/memory` 관리 화면을 제공합니다.
- 두 벡터 백엔드용 백업 스크립트(AES-256-GCM 암호화 선택 가능)와 복원 스모크
  테스트를 제공합니다.
- Node ≥22가 필요합니다.
