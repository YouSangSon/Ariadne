<div align="center">

<img src="docs/assets/ariadne-mark.svg" width="96" height="96" alt="Ariadne의 실" />

# Ariadne

**원하는 일을 끝낼 때까지, 작업의 실을 잇습니다.**

An integrated agent harness for goals, context, tools, and verified outcomes.

[![Verify](https://github.com/YouSangSon/Ariadne/actions/workflows/verify.yml/badge.svg)](https://github.com/YouSangSon/Ariadne/actions/workflows/verify.yml)
![Node.js 24.22+](https://img.shields.io/badge/Node.js-24.22%2B-43853d?logo=nodedotjs&logoColor=white)

[한국어](README.md) · [English](README.en.md)

[주요 기능](#features) · [시작하기](#getting-started) · [문서](#docs) · [제품 방향](docs/product-direction.md)

</div>

---

Ariadne는 **사용자의 목표를 실행과 검증으로 잇는 통합 에이전트 하네스**입니다. 원하는 일과 완료 조건을 유지하고, 필요한 문맥·도구·실행기를 연결해 결과를 확인하는 것을 목표로 합니다. 코딩뿐 아니라 조사·문서 작성·분석·반복 업무를 같은 작업 흐름으로 다루려고 합니다.

같은 목표를 매번 다시 설명하거나, 같은 자료를 다시 찾거나, 실패 원인을 모른 채 호출을 반복하는 낭비를 줄이는 데 초점을 둡니다. 필요한 정보와 검증은 지키면서 **원하는 결과를 얻기까지 드는 전체 모델 사용량**을 줄이는 것이 기준입니다.

지금은 요구사항·문맥·기억·코드 분석·도구 연결의 기반을 제공합니다. 자료로 보고서를 쓰거나 저장소 사본에서 코드를 고치는 두 가지 작업(`task`)은 모델을 불러 실행합니다. 범용 작업을 자동으로 끝까지 수행하는 실행기는 아직 없습니다. 앞으로의 방향은 [제품 방향](docs/product-direction.md)에 정리했습니다.

<a id="features"></a>

## 주요 기능

| 기능 | 실제 동작 |
| --- | --- |
| **REQ 기반 작업** | 목표·수용 기준·제약·검증 명령을 하나의 요구사항 문서(`.harness/reqs/<slug>.yaml`)로 유지합니다 |
| **필수 문맥 보존** | 확정 사실과 검증 조건을 먼저 보존하고, 필수 정보가 예산을 넘으면 출력하지 않고 실패합니다 |
| **모델 작업 (`task`)** | 자료 파일로 근거 번호가 붙은 보고서를 쓰거나, 저장소 사본에서 코드를 고쳐 검사를 통과한 patch만 넘깁니다. 진행을 로컬 SQLite에 기록하므로 멈춘 작업을 `task resume`으로 이어 갑니다 |
| **선택형 스킬** | 스킬을 `이름@sha256`으로 골라 그 본문만 문맥에 넣고, 내용이 바뀌면 거절합니다 |
| **영속 메모리** | PostgreSQL 원본과 Qdrant 또는 pgvector 검색, 조직별 권한, HTTP·MCP 도구를 제공합니다 |
| **코드 영향 분석** | 로컬 SQLite 그래프로 변경 영향·검증 대상·근거를 계산하고 MCP와 웹 UI로 보여 줍니다 |
| **온톨로지** | 사용자가 작성한 용어·관계·출처 파일을 읽어 제한된 어휘 검색과 검토 상태 확인을 합니다 |
| **위키 승격** | 작업 기록을 Obsidian 볼트 페이지로 승격하고 링크 관계 인덱스를 만듭니다 |
| **공통 규칙과 미러** | 원본 하나에서 Codex·Claude Code용 규칙과 스킬 미러를 만들고 일치 여부를 검사합니다 |
| **기록 기반 평가** | 이미 기록한 실행을 같은 조건끼리 짝지어 결과·실패·재시도 비용을 비교합니다 |
| **실행 기반 요소** | 계약 해시, 소스 지문, 제한된 파일 도구, Chat Completions 호환 전송, 수동 인수인계 패킷을 제공합니다 |

> **구현하지 않은 것:** 여러 작업을 관리하는 공용 작업 DB, dispatcher, 자동 재개(`task`는 사람이 `resume`을 실행해야 이어집니다), 실행 풀, 완료 봉인, 사용자 확장 실행은 제공하지 않습니다. API 전송 모듈이 있다고 해서 범용 작업의 자동 완주나 네이티브 CLI의 무인 실행을 뜻하지 않습니다.

## 기술 스택과 구조

| 영역 | 기술 |
| --- | --- |
| 코어·온톨로지·위키·평가 | Node.js 24 ES 모듈. npm 의존성 없음 |
| 영속 메모리 (`packages/memory`) | TypeScript, PostgreSQL(`pg`), Qdrant 또는 pgvector, `@huggingface/transformers` 로컬 임베딩, MCP SDK, `jose` |
| 코드 영향 분석 (`packages/code`) | TypeScript, `node:sqlite`와 `sqlite-vec`, TypeScript 컴파일러 API, MCP SDK |
| 실험용 런타임 | Go(`runtime/go`), Rust와 Wasmtime(`runtime/rust`) |
| 적합성 시험 도구 | Python(`tools/`) |

각 업무 영역(요구사항·문맥·규칙 설치·위키·실행 기반·온톨로지·메모리·코드)은 자기 규칙과 데이터를 소유합니다. 도메인과 애플리케이션 코드는 포트에만 의존하고, 파일·DB·HTTP·프로세스 어댑터는 바깥에서 연결합니다. `architecture-map.json`과 경계 검사가 이 의존 방향을 지킵니다. 자세한 내용은 [아키텍처](docs/architecture.md)를 보세요.

<a id="repository-guide"></a>

## 디렉터리 구조

```text
bin/Ariadne.mjs        단일 설치·실행 진입점
core/                  공통 규칙 원본(AGENTS.core.md)과 제품 조율 도메인
lib/                   공유 순수 모듈과 문맥·스킬 CLI
modules/               requirements, context, integration, llm-wiki, loop, ontology
packages/memory/       영속 메모리 서비스 (내부 패키지)
packages/code/         코드 영향 분석 (내부 패키지)
skills/                adapt, req-capture, route, context, handoff 스킬 원본
.agents/, .claude/     스킬의 도구별 생성 미러
hooks/, samples/       선택형 에이전트 훅과 등록 견본
templates/             REQ 템플릿
evaluation/            모델 호출 없는 평가 제어군과 기록 비교
runtime/               실험용 Go·Rust 런타임과 실험실 이미지
contracts/             Node 구현에서 만든 골든 계약 fixture
scripts/, tests/       설치·검증 스크립트와 회귀 테스트
tools/                 Python 적합성 시험 도구
docs/                  참조 문서
```

<a id="getting-started"></a>

## 시작하기

### 준비

개발·검증 도구 버전은 `.tool-versions`에 고정되어 있습니다.

| 도구 | 버전 | 필요한 경우 |
| --- | --- | --- |
| Node.js | 24.22.2 이상 | 항상 |
| Go | 1.27.4 (CGO와 C 컴파일러) | 실험용 Go 런타임을 빌드·검사할 때 |
| Rust | 1.93.0 | 실험용 Rust worker·계산 실행 파일을 검사할 때 |
| Python | 3.14.5 | native 적합성 시험 도구를 실행할 때 |

asdf를 쓰면 `asdf install`로 한 번에 준비합니다. 파일 기반 코어와 온톨로지는 외부 DB 없이 동작합니다. 영속 메모리는 PostgreSQL과 벡터 저장소(Qdrant 또는 pgvector)가 필요합니다.

### 설치와 실행

```sh
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne
npm run setup
npm run verify
node bin/Ariadne.mjs --help
```

주요 하위 명령은 다음과 같습니다.

| 명령 | 하는 일 |
| --- | --- |
| `setup [--modules list]` / `verify [--modules list]` | 선택한 모듈을 설치·빌드하거나 검증합니다(기본값: 전체) |
| `context [--root path] [--req slug] [--budget brief\|standard\|deep] [--skill slug@sha256 ...]` | 예산 안의 작업 문맥을 만듭니다 |
| `skills [--root path]` | 로컬 스킬 메타데이터와 선택값을 보여 줍니다 |
| `task run\|status\|stop\|resume --workspace dir` | 자료 파일로 출처가 있는 보고서를 만들거나, 저장소 사본에서 코드를 고쳐 검사를 통과한 patch를 만듭니다. 유료 모델을 호출합니다 |
| `eval compare --file path` / `eval memory-ablation --file path` | 기록된 실행을 오프라인으로 비교합니다 |
| `code <command>` | 코드 영향 분석·로컬 사실·MCP·UI (`code --help`) |
| `ontology inspect\|search` | 온톨로지 검토 상태 확인과 어휘 검색 |
| `memory init\|pack\|remember\|reindex`, `memory serve\|worker\|mcp\|migrate`, `memory backup-create\|backup-verify\|restore-smoke` | 영속 메모리 연동·서버·백업 |
| `knowledge promote\|index --vault path --project name` | 위키 승격과 관계 인덱스 |
| `install-rules [--prefix path] [--global-pointer]` | 공통 규칙과 스킬을 설치 경로(기본 `~/.harness`)에 복사합니다 |

<a id="module-selection"></a>

### 모듈 선택

소스 저장소에는 모든 모듈이 들어 있습니다. `setup`과 `verify`의 `--modules`에 아래 이름을 쉼표로 구분해 지정합니다. `core`는 항상 포함되고, 옵션을 생략하면 전체를 설치·검증합니다.

| 모듈 | 역할과 필요한 환경 |
| --- | --- |
| `core` | 공통 하네스. 외부 DB와 npm 의존성 없음 |
| `ontology` | JSON 용어·관계·출처의 검색과 검토. 외부 DB와 npm 의존성 없음 |
| `memory` | 영속 메모리. PostgreSQL과 벡터 저장소 필요 |
| `code` | 코드 영향 분석. 대상 저장소의 로컬 SQLite 사용 |

```sh
npm run setup -- --modules core
npm run setup -- --modules memory,ontology
npm run verify -- --modules memory,ontology
```

선택한 패키지의 의존성만 설치합니다. 선택은 저장되지 않으므로 다음 실행에도 같은 옵션을 줍니다. 이미 설치한 의존성이나 저장된 데이터는 지우지 않습니다.

### 사용 예

온톨로지 예제:

```sh
node bin/Ariadne.mjs ontology inspect --file modules/ontology/example.json
node bin/Ariadne.mjs ontology search --file modules/ontology/example.json --query memory --limit 5
```

코드 분석과 문맥 명령은 작업할 저장소에서 실행합니다.

```sh
cd /path/to/project
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
node /path/to/Ariadne/bin/Ariadne.mjs code analyze --changed src/example.ts --fail-on none
node /path/to/Ariadne/bin/Ariadne.mjs context --root . --req my-task
```

영속 메모리는 `packages/memory/.env.example`을 Ariadne 루트의 `.env`로 복사해 값을 채운 뒤 실행합니다.

```sh
node --env-file=.env bin/Ariadne.mjs memory migrate
node --env-file=.env bin/Ariadne.mjs memory serve
node --env-file=.env bin/Ariadne.mjs memory mcp
```

공통 규칙과 스킬을 설치하고 프로젝트에 적용하는 절차, MCP 클라이언트 연결, 훅, 갱신과 제거는 [운영 가이드](docs/operations.md)에 있습니다.

<a id="environment"></a>

## 환경 변수

메모리 서비스는 루트 `.env`에서 설정을 읽습니다. 아래는 자리표시 값입니다. 실제 값은 Git에 올리지 마세요. 전체 목록과 기본값은 `packages/memory/.env.example`과 [메모리 설정](packages/memory/docs/configuration.ko.md)에 있습니다.

```sh
# HTTP API 인증 토큰. 쉼표로 여러 개, "token:org"로 조직에 묶을 수 있음
MEMORY_API_TOKENS=<api-token>

# PostgreSQL. DATABASE_URL을 주면 POSTGRES_* 값보다 우선
POSTGRES_USER=<db-user>
POSTGRES_PASSWORD=<db-password>
POSTGRES_DB=<db-name>
POSTGRES_PORT=5432
# DATABASE_URL=postgres://<user>:<password>@<host>:5432/<db>

# 벡터 저장소: qdrant(기본) 또는 pgvector
VECTOR_BACKEND=qdrant
QDRANT_URL=http://localhost:6333
QDRANT_API_KEY=<qdrant-api-key>
QDRANT_COLLECTION_NAME=<collection-name>

# 서버 바인드
HOST=127.0.0.1
PORT=8787

# 임베딩: transformers(기본, 로컬) | local(테스트용) | openai(유료)
EMBEDDING_PROVIDER=transformers
# OPENAI_API_KEY=<openai-api-key>   # EMBEDDING_PROVIDER=openai일 때만

# OAuth/OIDC JWT 검증 (선택)
# MCP_OAUTH_AUTHORIZATION_SERVERS=https://<auth-server>
# MCP_OAUTH_RESOURCE_URL=https://<memory-host>/mcp

# 백업
BACKUP_DIR=<backup-directory>
```

코드 분석 패키지는 다음 선택 변수를 읽습니다.

| 변수 | 의미 |
| --- | --- |
| `PARALLAX_EMBEDDING_MODEL` | 코드 의미 검색 임베딩 모델. 예: `stub-sha256`(결정론적 테스트용) |
| `PARALLAX_REFLECTION_MODEL` | `reflect` 요약 모델. `stub`, `ollama:<model>`, `anthropic:<model>`, `openai:<model>` |

Ariadne는 유료 공급자나 API 키를 자동으로 설정하지 않습니다. 기본 transformer 모델은 로컬에서 실행하며 첫 실행 때 가중치를 내려받습니다.

## 검증

```sh
npm run verify                          # 전체 제품
npm run verify -- --modules core        # 모듈 선택
node scripts/verify.mjs                 # 패키지 의존성 없이 코어 소스만
```

`node scripts/verify.mjs`는 코어·온톨로지 소스 테스트, 스킬 미러 일치, 최근 커밋 20개의 `REQ:` 줄을 검사합니다. 전체 `npm run verify`는 여기에 메모리 typecheck·테스트·의존성 감사와 코드 패키지 검증을 더합니다. 검사는 실제 파일·임시 프로젝트·테스트가 띄운 HTTP 서버를 쓰며 모델을 호출하지 않습니다. PostgreSQL·pgvector·transformer 검색 검증과 Go·Rust native 검사는 별도 CI 작업입니다([실험용 Go·Rust 런타임](docs/native-runtimes.md)).

로컬 검사·원격 CI·실서비스 운영 결과는 서로 다른 근거입니다. API 프로토콜 검사는 모델 품질이나 비용 절감의 근거가 아닙니다.

<a id="docs"></a>

## 문서

| 문서 | 내용 |
| --- | --- |
| [아키텍처](docs/architecture.md) | 영역별 소유, 의존 방향, 내부 패키지와 데이터 디렉터리, 경계 검사 |
| [운영 가이드](docs/operations.md) | 설치, 대상 저장소 연결, 메모리 서비스, MCP 클라이언트, 규칙 배포, 훅, 갱신과 제거 |
| [모듈과 온톨로지](docs/modular-ontology.md) | 모듈 선택과 온톨로지 형식·검토 흐름·검색 규칙 |
| [기억 재확인과 정정 영향](docs/memory-reuse.md) | 재확인 메타데이터, 정정 영향 조회, 기억 하나의 효용 비교 |
| [스킬 선택과 실행 비교](docs/harness-engineering-adoption.md) | 선택형 스킬 로딩, 기록 기반 비교, 참고한 외부 저장소 |
| [실험용 Go·Rust 런타임](docs/native-runtimes.md) | native 검사 명령, 실험용 Go CLI, 체크아웃용 Go 런처 |
| [엔터프라이즈 준비 상태](docs/enterprise-readiness.md) | 도입 전에 확인할 기준, 공개 출처, 지금 상태와 남은 것 |
| [제품 방향](docs/product-direction.md) | 목표·책임·다음 구현 순서 |
| [평가 도구](evaluation/README.md) | 제어군 검사와 기록 비교 입력 형식 |

<a id="license"></a>

## 라이선스

Copyright 2026 YouSangSon. Apache License 2.0으로 배포합니다. [LICENSE](LICENSE)의 조건을 지키면 자유롭게 사용·수정·재배포할 수 있습니다. 제3자 자료에는 각자의 라이선스가 적용됩니다.

## OpenWiki

`openwiki/`에는 코드와 테스트를 근거로 만든 저장소 위키가 있습니다. 시작점은 [openwiki/quickstart.md](openwiki/quickstart.md)입니다.

위키는 자동으로 갱신되지 않습니다. CI workflow, Git hook, 스케줄러를 두지 않았으니 코드를 바꾼 뒤 필요할 때 직접 갱신하세요. 처음 한 번 CLI를 설치합니다.

```bash
npm install -g openwiki
```

**코딩 에이전트로 갱신 (권장)**: Claude Code 또는 Codex에 OpenWiki 통합을 설치한 뒤, 저장소에서 아래 문장으로 요청합니다. 에이전트가 쓰는 모델로 처리하므로 별도 API 키가 필요 없습니다.

```bash
openwiki integrations install claude
```

```text
Update this repository's OpenWiki for changes since its last successful run.
```

**CLI로 직접 갱신**: 처음 실행할 때 모델 공급자와 API 키를 고릅니다. 공급자 API 요금이 듭니다.

```bash
OPENWIKI_TELEMETRY_DISABLED=1 openwiki --update
```

갱신이 끝나면 `openwiki/`와 `AGENTS.md`의 OpenWiki 블록 변경을 검토하고 커밋합니다.

- 마지막 실행 뒤 바뀐 것이 없으면 갱신은 모델을 호출하지 않고 끝납니다.
- `openwiki --init`은 위키를 처음부터 다시 만들고 `.github/workflows/openwiki-update.yml`(매일 실행되는 자동 갱신 workflow)을 새로 만듭니다. 다시 초기화했다면 그 파일을 지우세요. 남아 있으면 `npm run verify`의 아키텍처 검사가 실패합니다.
- 위키가 읽지 않을 경로는 `.openwikiignore`에 적습니다.
- 커밋 대상은 `openwiki/`의 Markdown, `openwiki/.claims/`, `openwiki/.page-manifest.json`, `openwiki/.last-update.json`입니다. 실행 중 상태인 `openwiki/.run.json`과 로컬 설정은 `.gitignore`로 제외합니다.
