---
type: guide
title: 운영 가이드
description: 제품 설치, 대상 저장소에서 code·context 명령 실행, 메모리 서비스 준비와 MCP 클라이언트 연결, 규칙 배포·갱신·제거, 비밀 정보 처리, 데이터 보존(.parallax, .akasha, DB 볼륨)과 여러 세션 사용 시 주의점을 운영자 관점에서 정리한다.
tags: [operations, install, mcp, secrets, data-retention]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-ea70eb6c045047448e446296
    resource: repo://.gitignore
  - id: openwiki-source-727b56653fd0103b1858eee2
    resource: repo://.gitleaks.toml
  - id: openwiki-source-5c96afae607750081dacf05f
    resource: repo://core/domain/product.mjs
  - id: openwiki-source-d1a506dbe5374546142e2cfd
    resource: repo://docs/operations.md
  - id: openwiki-source-2dc27299c9a3730b9f2a9761
    resource: repo://packages/memory/compose.yaml
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 운영 가이드

이 페이지는 Ariadne를 설치하고 대상 저장소와 에이전트 도구에 연결해 쓰는 운영 절차를 정리한다. 원문 절차서는 `docs/operations.md`다. 명령의 내부 동작은 각 영역 페이지에 있다.

## 준비물

`.tool-versions`가 도구 버전을 정한다.

| 도구 | 버전 | 필요한 경우 |
| --- | --- | --- |
| Node.js | 24.22.2 | 항상(제품 전체) |
| Go | 1.27.4 | 실험용 Go 런타임을 다룰 때만 |
| Rust | 1.93.0 | 실험용 Rust worker를 다룰 때만 |
| Python | 3.14.5 | native 적합성 실험 도구를 쓸 때만 |

영속 메모리를 쓰려면 PostgreSQL과 벡터 저장소(Qdrant 또는 pgvector)가 더 필요하다. `packages/memory/compose.yaml`이 PostgreSQL 16, Qdrant, 앱 컨테이너를 정의하며, 포트는 모두 `127.0.0.1`에만 연다.

## 제품 설치

```sh
git clone <repository-url> Ariadne
cd Ariadne
npm run setup
npm run verify
node bin/Ariadne.mjs --help
```

`setup`·`verify`에 `--modules core,ontology,memory,code` 중 필요한 이름을 줄 수 있다. 선택은 저장되지 않으므로 매번 같은 옵션을 준다. 선택을 바꿔도 설치한 의존성이나 데이터는 지우지 않는다([루트 CLI와 제품 수명 주기](../architecture/root-cli.md)).

## 대상 저장소에서 실행

분석·문맥·메모리 명령은 작업할 저장소에서 런처의 절대 경로로 실행한다. 런처는 호출한 위치를 작업 디렉터리로 유지한다.

```sh
cd /path/to/project
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
node /path/to/Ariadne/bin/Ariadne.mjs code analyze --changed src/example.ts --fail-on none
node /path/to/Ariadne/bin/Ariadne.mjs context --root . --req my-task
```

코드 명령은 대상 저장소의 `.parallax/`에 데이터와 설정을 둔다([코드 영향 분석](../code/impact-analysis.md)). 문맥 팩은 `.harness/`의 REQ·handoff·결정 기록을 읽는다([문맥 팩](../harness/context-pack.md)).

## 메모리 서비스 준비

1. `packages/memory/.env.example`을 Ariadne 루트의 `.env`로 복사하고 DB·벡터·토큰 값을 채운다. `.env`는 Git에서 제외된다.
2. PostgreSQL과 벡터 저장소를 준비한다.
3. 스키마를 적용하고 서버를 시작한다.

```sh
node --env-file=.env bin/Ariadne.mjs memory migrate
node --env-file=.env bin/Ariadne.mjs memory serve
```

기본 임베딩 `transformers`는 로컬에서 실행하며 첫 사용 때 모델을 내려받는다. `openai`는 유료이고 명시적으로 골라야 한다. setup은 공급자를 고르거나 API 키를 만들지 않는다.

대상 저장소에 메모리 연동 파일을 만들려면 다음을 실행한다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs memory init --project my-project --organization-id personal
```

이 명령은 대상 저장소의 `.akasha/`에 MCP 서버 래퍼와 세션 시작·종료 훅 스크립트를 만든다. 래퍼는 이 Ariadne 설치와 루트 `.env`를 가리키며, 자격 증명 값은 생성 파일에 넣지 않고 실행할 때 읽는다. 인증·조직·설정 변수는 [메모리 인터페이스와 운영](../memory/interfaces-and-operations.md)에 있다.

## 에이전트 클라이언트 연결

MCP 클라이언트에는 같은 설치를 가리키는 서버 두 개를 등록할 수 있다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs code mcp serve
node --env-file=/path/to/Ariadne/.env /path/to/Ariadne/bin/Ariadne.mjs memory mcp
```

코드 MCP의 작업 디렉터리는 대상 저장소로 둔다. `code install-agent`와 `code install-hook`은 MCP 설정과 Git 훅을 만들며, 런처가 `--command`(실행 파일 `bin/code.mjs`)와 `--name ariadne-code`를 기본으로 채운다. 먼저 `--dry-run`으로 확인할 수 있다. 어떤 설치 명령도 전역 에이전트 자격 증명을 바꾸지 않는다. Codex CLI는 프로젝트를 trusted로 승인해야 그 프로젝트의 `.codex/config.toml`을 읽는다.

## 규칙 배포·프로젝트 적용·제거

| 작업 | 명령 | 결과 |
| --- | --- | --- |
| 규칙 설치 | `node bin/Ariadne.mjs install-rules` | `~/.harness`에 코어 규칙·스킬·템플릿 복사. 전역 파일은 그대로 |
| 전역 연결 | `node scripts/install.mjs --global-pointer` | `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`에 마커 블록 추가, 기존 파일 백업 |
| 프로젝트 적용·갱신 | `node /path/to/Ariadne/scripts/adapt-apply.mjs --target /path/to/project --verify-cmd "npm test"` | `AGENTS.md` 마커 블록과 `CLAUDE.md` 브리지 |
| 설치 제거 | `node scripts/uninstall.mjs` | manifest 기록 파일 삭제, 전역 파일 복원 |
| 프로젝트 제거 | `node scripts/adapt-remove.mjs --target /path/to/project` | 생성 파일 삭제와 백업 복원, `.harness/reqs/` 보존 |

모든 명령은 다시 실행해도 결과가 같다. 갱신 절차는 `git pull` → `npm run setup` → `node scripts/verify.mjs` → `node scripts/install.mjs`이고, 각 프로젝트에서 `adapt-apply.mjs`를 다시 실행하면 마커 블록이 새 버전이 된다. 선택형 훅은 `samples/`의 견본을 직접 복사해야 켜진다. 자세한 동작은 [공통 규칙·스킬 미러·훅](../harness/rules-skills-hooks.md)에 있다.

## 비밀 정보

- 비밀 값은 프로젝트의 `.env`에만 둔다. 저장소와 전역 설정에는 두지 않는다.
- `.gitignore`는 `.env`, `.env.*`(예제 파일 제외), `.envrc`, `credentials*.json`, `service-account*.json`, `*.pem`, `*.key`, `.ariadne/private/`, `.harness/handoff/`, `.harness/runtime/`을 제외한다. 이미 커밋된 비밀은 ignore 규칙으로 지워지지 않는다.
- `.harness/reqs/`와 `.harness/decisions.md`는 커밋할 수 있고, handoff 기록은 로컬 전용이다.
- 문맥 팩, handoff, 볼트 승격, 메모리 쓰기는 비밀 패턴을 거르거나(scrub) 거절한다.
- 루트 비밀 스캔은 Gitleaks 기본 규칙을 쓴다. `.gitleaks.toml`의 예외는 정확한 파일 경로와 검토한 합성 값이 둘 다 맞을 때만 적용된다.

## 데이터 보존

| 데이터 | 위치 | 주의 |
| --- | --- | --- |
| 코드 그래프·사실·브랜치 | 대상 저장소 `.parallax/impact.db` | 캐시가 아니다. 사용 중인 DB를 다른 DB로 덮어쓰지 않는다 |
| 메모리 연동 래퍼 | 대상 저장소 `.akasha/` | Git 제외. `memory init`으로 다시 만들 수 있다 |
| 메모리 원본 | PostgreSQL 볼륨(`postgres_data`) | 소스 폴더 밖. Compose 실행 전에 기존 프로젝트·볼륨을 확인하고 `-p`로 이름을 명시한다 |
| 벡터 | Qdrant 볼륨(`qdrant_storage`) 또는 pgvector | PostgreSQL에서 재색인할 수 있는 파생 데이터 |
| 백업 | `backup_data` 볼륨, `BACKUP_DIR` | `memory backup-create`·`backup-verify`·`restore-smoke`로 관리 |

정상 동작하는 빈 DB는 데이터가 옮겨졌다는 근거가 아니다. 모듈 선택이나 제거 명령은 데이터를 지우거나 migration하지 않는다.

## 로컬 UI와 동시성

- 코드 분석 웹 UI는 소스 파일 미리보기를 끄고 `/source`에 HTTP 410을 돌려준다. 인덱싱한 조각·경로·줄 번호만 보여 준다.
- MCP 설치기는 대상 파일 기준으로 잠그고 symlink·권한 비트를 보존하며, 감지한 동시 수정을 원자적 교체 전에 거절한다. 원자적 교체는 inode를 바꾸므로 hardlink 별칭과 ACL은 보존하지 않는다.

## 여러 세션을 함께 쓸 때

- 세션을 끝내기 전에 커밋하고, 되돌리기 어려운 작업 전에는 WIP 커밋을 남긴다.
- 커밋 전에 `git rev-parse --show-toplevel`로 작업 중인 저장소를 확인한다.
- 같은 브랜치의 커밋하지 않은 상태를 서로 다른 에이전트 도구가 공유하지 않게 한다. Codex 세션마다 `CODEX_HOME`을 따로 둘 수 있다.
- worktree에 Git 제외 파일(`.env` 등)이 필요하면 `.worktreeinclude`로 가져온다.
- 동시에 진행하는 REQ 수는 변경을 검토할 수 있는 사람 수 이하로 둔다.

## 관련 페이지

- [빠른 시작](../quickstart.md)
- [코드 영향 분석](../code/impact-analysis.md)
- [공통 규칙·스킬 미러·규칙 설치와 훅](../harness/rules-skills-hooks.md)
- [메모리 서비스 인터페이스·인증·운영](../memory/interfaces-and-operations.md)
