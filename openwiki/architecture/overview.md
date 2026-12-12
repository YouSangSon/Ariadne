---
type: architecture
title: 아키텍처 개요와 경계 검사
description: Ariadne가 한 체크아웃 안에서 업무 영역을 어떻게 나눠 소유하는지, 계층 의존 방향과 architecture-map.json 소유권 기록, 루트 경계 스캐너가 실제로 거절하는 의존을 설명한다.
tags: [architecture, bounded-context, ownership, boundary-check]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-969235ec6be5be73620db046
    resource: repo://core/tooling/architecture.mjs
  - id: openwiki-source-115b2dad781e2a2c5b5a980d
    resource: repo://docs/architecture.md
  - id: openwiki-source-e7f248c264e41b8d66858ebd
    resource: repo://tests/module-boundaries.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 아키텍처 개요와 경계 검사

Ariadne는 하나의 Node.js 제품이다. 설치·검증·실행 진입점은 각각 `npm run setup`, `npm run verify`, `node bin/Ariadne.mjs` 하나로 모인다. 그 안에서 요구사항·문맥·규칙 설치·위키·실행 기반·온톨로지·평가·메모리·코드 분석이 서로 다른 업무 영역(bounded context)으로 나뉜다. 각 영역은 자기 규칙과 데이터를 소유하고, 다른 영역의 내부 구현을 import하거나 그 저장소에 쓰지 않는다.

## 계층과 의존 방향

모든 영역은 같은 계층 규칙을 따른다.

| 계층 | 맡는 일 | 의존할 수 있는 대상 |
| --- | --- | --- |
| domain | 모델·정책·검증 규칙 | domain만 |
| application | 유스케이스와 포트 조율 | domain과 application |
| infrastructure / 어댑터 | 파일·DB·HTTP·프로세스 같은 실제 I/O | 안쪽 포트를 구현 |
| interfaces / composition | CLI·HTTP·MCP·훅 진입점과 어댑터 조립 | 바깥에서 모두 연결 |
| tooling | 검증·생성 스크립트, CI 설정 | 경계 예외로 취급 |

예를 들어 Context 영역은 `modules/context/domain.mjs`(필수 필드 렌더링·예산), `application.mjs`(활성 REQ 선택), `files.mjs`(scrub한 기록 읽기)로 나뉘고, `lib/context-pack.mjs`가 진입점을 유지한다. 영역별 파일 배치는 `docs/architecture.md`의 소유 표에 정리되어 있다.

여러 영역이 함께 쓰는 순수 모듈은 `lib/scrub.mjs`, `lib/budget.mjs`, `lib/caps.mjs`, `lib/module-selection.mjs`, `core/domain/requirement-fields.mjs` 다섯 개로 고정되어 있다. 보호된 파일 I/O(`core/infrastructure/project-files.mjs`), 훅 입출력(`hooks/hook-io.mjs`), 미러 라이브러리(`scripts/mirror-lib.mjs`)는 바깥 계층에서만 영역을 넘어 쓸 수 있는 공개 진입점이다.

## 한 제품, 두 내부 패키지

| 영역 | 위치 | 데이터 |
| --- | --- | --- |
| 영속 메모리 | `packages/memory` | PostgreSQL 원본과 Qdrant 또는 pgvector 검색 |
| 코드 영향 분석 | `packages/code` | 대상 저장소의 `.parallax/impact.db` |
| 온톨로지 | `modules/ontology` | 사용자가 작성한 JSON과 출처 파일 |
| 위키 승격 | `modules/llm-wiki` | 지정한 Obsidian 볼트 |
| 요구사항·문맥·규칙 설치 | `core`, `lib`, `modules/*` | 대상 저장소의 `.harness/`, 설치 경로 `~/.harness` |

`packages/memory`와 `packages/code`는 독립 배포하지 않는 내부 패키지(`private: true`)이며, 각자 lockfile로 의존성과 TypeScript·테스트 도구를 따로 고정한다. 두 패키지는 독립 프로젝트에서 왔기 때문에 `.akasha/`, `.parallax/`, `PARALLAX_*`, `akasha:*` scope 같은 기존 데이터 이름을 그대로 쓴다. `.parallax/impact.db`에는 사실·트랜잭션·브랜치 기록이 함께 들어 있으므로 지워도 되는 캐시가 아니다. 각 패키지의 내부 구조는 [영속 메모리 구조](../memory/architecture.md)와 [코드 영향 분석](../code/impact-analysis.md)에서 다룬다.

## 소유권 맵

루트 `architecture-map.json`은 `schema_version`과 `files` 객체 하나로 이루어진다. `files`의 각 항목은 저장소 상대 경로를 키로, `layer`와 `context`를 값으로 기록한다. 호환 façade 항목은 정식 대상(`target`)도 기록한다. `packages/memory/architecture-map.json`과 `packages/code/architecture-map.json`은 각 패키지의 `src`, `scripts`, `bench` 운영 소스를 같은 형식으로 분류한다.

`core/tooling/architecture.mjs`의 `readInventory`는 세 맵을 합치고, 실제 디스크에서 소유권 기록이 필요한 파일 목록을 만든다.

- 루트 전체의 JavaScript·TypeScript·shell·SQL·Go·Rust·WIT·Python 소스. 단 `packages`, `.harness`, `.ariadne`는 루트 스캔에서 제외한다.
- 고정된 루트 설정 파일(`package.json`, `.tool-versions`, `.gitignore`, `.gitleaks.toml`, REQ 템플릿, 평가 suite 등).
- `contracts/` 아래의 JSON·텍스트 fixture, `runtime/go/go.mod`, Cargo manifest와 lock, `runtime/extensions/Containerfile`.
- `.github/workflows`와 `samples`의 YAML·JSON·TOML 파일.

## 경계 스캐너가 거절하는 것

`boundaryErrors`는 다음 조건을 오류로 모은다. 오류가 하나라도 있으면 `tests/module-boundaries.test.mjs`의 첫 테스트가 실패하고, 이 테스트는 코어 소스 검증과 `npm run verify`에 포함된다.

| 오류 | 의미 |
| --- | --- |
| `unowned source` | 디스크에 있지만 맵에 기록이 없는 파일 |
| `stale ownership` | 맵에는 있지만 디스크에 없는 파일 |
| `incorrect layer classification` | 경로의 `domain`/`application` 등 계층 이름과 기록한 layer가 다름 |
| `cross-context internal dependency` | 공유·공개 예외가 아닌 다른 영역의 파일을 import |
| `domain/application depends outward` | 안쪽 계층이 바깥 계층을 import |
| `inward layer imports platform/package` | 안쪽 계층이 Node 내장·npm 패키지를 import(패키지의 `node:crypto`·`node:path`·`node:util`만 허용) |
| `inward layer accesses runtime I/O` | 안쪽 계층이 `process`, `globalThis`, `fetch` 같은 전역을 직접 참조 |
| `optional package dependency` | 루트 소스가 npm 패키지를 import(루트는 의존성 없는 Node 코드만 허용) |

이 스캐너는 literal import, re-export, dynamic import, CommonJS 로드를 토큰 단위로 읽는다. 검토하지 않은 계산식 import는 `COMPUTED` 허용 목록에 있는 것만 통과한다. AST 파서나 런타임 sandbox는 아니며, 패키지는 각자 AST 기반 규칙을 패키지 검증에서 따로 실행한다. Go 소스는 `runtime/go/cmd/check-architecture`, Rust 소스는 `syn` 기반 테스트가 같은 원칙을 검사한다([실험용 Go 런타임](../runtime/go.md)).

새 파일을 추가하면 반드시 해당 맵에 소유 기록을 넣어야 한다. 새 CI workflow나 루트 도구 디렉터리도 예외가 아니다. 기록이 없으면 `unowned source`로 루트 검증이 실패한다.

```sh
node --test tests/module-boundaries.test.mjs   # 루트 경계 검사와 음성 대조군
node scripts/verify.mjs                        # 코어 소스 검증 전체
```

테스트 파일은 정상 경로 외에도 역방향 계층, 영역 간 내부 import, 미분류 소스, 오래된 기록, 잘못된 layer, 지원하지 않는 CommonJS 로더를 일부러 넣어 실패하는지 확인하는 음성 대조군을 포함한다.

## 저장 트랜잭션 경계

메모리 쓰기는 잠금·저장소 작업·pgvector 쓰기 동안 PostgreSQL 세션 하나를 예약해 유지한다. 코드 분석은 그래프·사실·head·벡터 쓰기를 동기 SQLite 트랜잭션과 savepoint로 묶는다. 두 경우 모두 외부 모델 호출은 트랜잭션 밖에서 한다.

## 구현하지 않은 것

작업 DB, dispatcher, 자동 재개, 실행 풀, 완료 봉인, 사용자 확장 실행은 없다. 실험용 Go·Rust 코드는 Node 제품을 대체하지 않는다. 제품 방향 문서(`docs/product-direction.md`)는 다음 순서로 공통 목표·완료 조건 계약, 실행기 하나의 끝까지 흐름, 근거 재사용과 사용량 관측, 비교 평가 후 확장을 제시하지만, 이는 계획이지 현재 기능이 아니다.

## 관련 페이지

- [루트 CLI와 제품 생명주기](root-cli.md)
- [검증 게이트와 CI](../testing/verification-and-ci.md)
- [영속 메모리 구조와 데이터 흐름](../memory/architecture.md)
- [코드 영향 분석](../code/impact-analysis.md)
- [실험용 Go 런타임](../runtime/go.md)
