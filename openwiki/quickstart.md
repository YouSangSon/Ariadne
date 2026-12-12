---
type: guide
title: 빠른 시작과 작업별 안내
description: 처음 보는 사람이 Ariadne가 무엇이고 무엇이 아닌지, 설치·검증·주요 명령, 그리고 작업 종류별로 어느 위키 페이지를 읽어야 하는지 찾게 한다.
tags: [quickstart, overview, navigation]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-d6962701329196861d6a8f70
    resource: repo://.tool-versions
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-141656cb98e8b84eee866655
    resource: repo://bin/Ariadne.mjs
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 빠른 시작과 작업별 안내

## Ariadne는 무엇인가

Ariadne는 사용자의 목표를 실행과 검증으로 잇는 **통합 에이전트 하네스**다. 저장소 하나에 Node 24 ES 모듈 코어와 두 개의 비공개 패키지(`packages/memory`, `packages/code`)가 들어 있고, 루트 CLI `bin/Ariadne.mjs`가 이들을 묶는다. 실험용 Go·Rust 런타임과 Python 적합성 도구도 함께 있다.

| 구현된 것 | 설명 |
| --- | --- |
| REQ 기반 작업 | 목표·수용 기준·제약·검증 명령을 `.harness/reqs/<slug>.yaml` 하나로 유지 |
| 문맥 팩과 선택형 스킬 | 필수 정보를 먼저 보존하고 예산을 넘으면 실패. 스킬은 `이름@sha256`으로 고름 |
| 영속 메모리 | PostgreSQL 원본, Qdrant 또는 pgvector 검색, 조직별 권한, HTTP·MCP 도구 |
| 코드 영향 분석 | 로컬 SQLite 그래프로 변경 영향·검증 대상·근거 계산, MCP와 웹 UI |
| 온톨로지·위키 승격 | 용어·관계·출처 파일 검색과 검토 상태 확인, Obsidian 볼트 페이지 승격 |
| 공통 규칙과 미러 | 원본 하나에서 Codex·Claude Code용 규칙·스킬 미러 생성과 일치 검사 |
| 기록 기반 평가 | 이미 기록한 실행을 같은 조건끼리 비교 |
| 실행 기반 요소 | 계약 해시, 소스 지문, 제한된 파일 도구, Chat Completions 호환 전송, 수동 인수인계 패킷 |

**구현하지 않은 것:** 작업 DB, dispatcher, 자동 재개, 실행 풀, 완료 봉인, 사용자 확장 실행은 없다. 범용 작업을 자동으로 끝까지 수행하는 실행기도 아직 없다. `runtime/go`와 `runtime/rust`는 실험용이며 Node 제품을 대체하지 않는다.

## 준비

도구 버전은 `.tool-versions`에 고정되어 있다. asdf를 쓰면 `asdf install`로 한 번에 준비한다.

| 도구 | 버전 | 필요한 경우 |
| --- | --- | --- |
| Node.js | 24.22.2 | 항상(`package.json`의 `engines`는 `>=24.22.2`) |
| Go | 1.27.4 | 실험용 Go 런타임 |
| Rust | 1.93.0 | 실험용 Rust worker·계산 실행 파일 |
| Python | 3.14.5 | 적합성 시험 도구 |

파일 기반 코어와 온톨로지는 외부 DB 없이 동작한다. 영속 메모리는 PostgreSQL과 벡터 저장소(Qdrant 또는 pgvector)가 필요하다.

## 설치·검증·실행

```sh
git clone <repository-url>
cd Ariadne
npm run setup                 # 선택 모듈 설치·빌드(기본: 전체)
npm run verify                # 전체 게이트
node scripts/verify.mjs       # 패키지 의존성 없이 코어 소스만
node bin/Ariadne.mjs --help
```

`setup`과 `verify`는 `--modules core,memory,code,ontology` 중 일부를 받는다. `core`는 항상 포함되고, 생략하면 전체를 대상으로 한다. 선택은 저장되지 않으며 이미 설치한 의존성이나 데이터를 지우지 않는다.

| 명령 | 하는 일 |
| --- | --- |
| `setup` / `verify [--modules list]` | 선택 모듈 설치·빌드 / 검증 |
| `context [--root] [--req] [--budget] [--skill slug@sha256]` | 예산 안의 작업 문맥 생성 |
| `skills [--root]` | 로컬 스킬 메타데이터와 선택값 |
| `eval compare` / `eval memory-ablation --file path` | 기록된 실행을 오프라인 비교 |
| `code <command>` | 코드 영향 분석·로컬 사실·MCP·UI |
| `ontology <command>` | 온톨로지 검토와 어휘 검색 |
| `memory ...` | 메모리 연동, 서버(`serve`, `worker`, `mcp`, `migrate`), 백업 |
| `knowledge promote\|index --vault path --project name` | 위키 승격과 관계 인덱스 |
| `install-rules [--prefix path] [--global-pointer]` | 공통 규칙과 스킬 설치 |

CLI는 대상 프로젝트에서 실행하며 호출한 위치(cwd)를 유지한다. 런처는 외부 모델을 고르지 않는다. 메모리 설정은 `node --env-file=<Ariadne 경로>/.env <Ariadne 경로>/bin/Ariadne.mjs memory ...`처럼 넘긴다.

## 작업별로 읽을 페이지

| 하려는 일 | 먼저 읽을 페이지 |
| --- | --- |
| 전체 구조, 모듈 경계, `architecture-map.json` | [아키텍처 개요와 경계 검사](architecture/overview.md) |
| CLI 명령 추가·변경, setup/build/test/verify 단계 | [루트 CLI와 제품 생명주기](architecture/root-cli.md) |
| REQ 문서, 계약 해시, 소스 지문 | [REQ 문서와 실행 계약](harness/requirements.md) |
| 문맥 팩 섹션·예산, 스킬 선택 | [문맥 팩과 선택형 스킬](harness/context-pack.md) |
| API 전송, 파일 도구, 수동 인수인계 | [실행 기반 요소](harness/execution-foundations.md) |
| 공통 규칙·스킬 미러, `install-rules`, 훅 | [공통 규칙·스킬 미러·규칙 설치와 훅](harness/rules-skills-hooks.md) |
| 온톨로지, 위키 승격 | [온톨로지와 위키 승격](knowledge/ontology-and-wiki.md) |
| 메모리 데이터 모델·조직 경계·색인 | [영속 메모리 구조와 데이터 흐름](memory/architecture.md) |
| 메모리 CLI·HTTP·MCP·인증·백업 | [메모리 서비스 인터페이스·인증·운영](memory/interfaces-and-operations.md) |
| 코드 그래프, 영향 분석, `.parallax` | [코드 영향 분석](code/impact-analysis.md) |
| 평가 제어군과 기록 비교 | [오프라인 평가](evaluation/offline-evaluation.md) |
| 로컬 서비스, Compose, 비밀 관리 | [운영 가이드](operations/guide.md) |
| 실험용 Go 코드 | [실험용 Go 런타임](runtime/go.md) |
| 실험용 Rust worker·계산 실행 파일 | [실험용 Rust 런타임](runtime/rust.md) |
| Node 기준 골든 fixture 갱신 | [골든 계약 fixture](testing/contracts-and-goldens.md) |
| 검증 게이트와 CI 작업 | [검증 게이트와 CI](testing/verification-and-ci.md) |

## 작업 규칙 요약

- 모든 커밋 메시지에 `REQ: <slug>` 또는 `REQ: none (<reason>)` 줄이 필요하다. `node scripts/verify.mjs`가 최근 커밋 20개를 검사한다.
- 패키지 테스트는 그 패키지 디렉터리에서 실행하고, 두 내부 lockfile을 모두 유지한다.
- `docs/`의 문서는 한국어 `name.md`와 영어 `name.en.md`를 함께 갱신한다.
- `.ariadne/private`, `.harness/handoff`, `.env`와 런타임 데이터는 비공개로 둔다. `.parallax`에는 사용자 메모리가 있으므로 지워도 되는 캐시로 다루지 않는다.
