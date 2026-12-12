---
type: component
title: 코드 영향 분석 (packages/code)
description: packages/code가 대상 저장소의 .parallax/impact.db에 코드 그래프를 인덱싱하고, 변경 파일에서 영향 대상을 신뢰도와 함께 계산하며, 로컬 사실·브랜치 기록과 MCP·UI 표면을 제공하는 방식을 설명한다.
tags: [code-analysis, impact-graph, sqlite, mcp, adapters]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-40cac0875e978e953e5a371f
    resource: repo://core/domain/verification.mjs
  - id: openwiki-source-d2e19f9c913496d5c9edeecc
    resource: repo://packages/code/docs/architecture.ko.md
  - id: openwiki-source-1ec642e53e39154991a0846c
    resource: repo://packages/code/package.json
  - id: openwiki-source-d3d60f52ba53ad0f749a42b7
    resource: repo://packages/code/src/application/impact/analyze.ts
  - id: openwiki-source-b17a2f5cbab89a152092085a
    resource: repo://packages/code/src/composition/extractors.ts
  - id: openwiki-source-6cf931cdb5ba7d6ab9f78d5e
    resource: repo://packages/code/src/composition/indexing.ts
  - id: openwiki-source-4fb932a5ddac372084901521
    resource: repo://packages/code/src/domain/impact/analysis.ts
  - id: openwiki-source-3d41aa1acb0fe8696ef7e5f9
    resource: repo://packages/code/src/domain/impact/confidence.ts
  - id: openwiki-source-ba956476743bd64b48c90877
    resource: repo://packages/code/src/domain/indexing/adapter-registry.ts
  - id: openwiki-source-6f80cf355945136e5f38e5cf
    resource: repo://packages/code/src/interfaces/cli.ts
  - id: openwiki-source-8938c57abe109f61697a0a1b
    resource: repo://packages/code/src/interfaces/mcp/server.ts
  - id: openwiki-source-e27f064d6ca6c03c6e82b761
    resource: repo://tests/product-code.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 코드 영향 분석 (packages/code)

`packages/code`는 로컬 SQLite 하나로 동작하는 코드 영향 그래프다. 사용자는 분석할 저장소에서 `node <Ariadne>/bin/Ariadne.mjs code <command>`를 실행한다. 루트 런처는 이 명령을 빌드된 `packages/code/dist/src/cli.js`로 넘기며, 빌드가 없으면 `Ariadne setup --modules code`를 안내하고 실패한다([루트 CLI](../architecture/root-cli.md)). 패키지 이름(`parallax`)과 데이터 디렉터리 `.parallax/`, 환경 변수 접두사 `PARALLAX_*`는 기존 데이터와 연결을 유지하려고 그대로 둔다.

## 데이터와 보존

모든 상태는 대상 저장소의 `.parallax/impact.db`와 `.parallax/config.json`에 있다. DB는 다섯 표면을 함께 저장한다.

| 표면 | 대표 테이블 | 목적 |
| --- | --- | --- |
| 코드 그래프 | `files`, `entities`, `relations`, `relation_evidence`, `symbols`, `edges`, `evidence` | 무엇이 무엇에 의존하는지와 근거 |
| 인덱스 상태 | `index_runs`, `adapter_runs`, `index_coverage` | 최신성, 건너뛴 경로, adapter 신뢰도와 한계 |
| 에이전트 메모리 | `facts`, `transactions`, `branches`, `transaction_parents`, `fact_provenance`, `fact_embeddings` | 결정·관찰, 시점 조회, 브랜치 병합 이력, 의미 검색 |
| 문맥 표면 | `context_tool_runs`, `context_resource_accesses`, `context_packs` | MCP 문맥 팩 재사용과 telemetry |
| 검색 | FTS5 projection | entity·evidence·fact 키워드 검색 |

사실(fact)과 브랜치 기록이 같은 DB에 있으므로 `.parallax/`는 지워도 되는 캐시가 아니다. migration은 모두 추가(additive) 방식이며 `src/infrastructure/sqlite/store.ts`의 allowlist 스타일을 따른다.

## 인덱싱 경로

`code init`은 설정을 만들고 `code index`가 `indexProject()`를 실행한다. `src/composition/indexing.ts`는 기본 adapter registry와 포트(루트 정규화, SQLite 인덱싱 세션, Git 스냅샷, 커밋 이력, 파일 스캔)를 `indexProjectInternal`에 연결한다.

1. 저장소 루트를 정규화하고 `.parallax/impact.db`를 연다.
2. scanner가 `.git`, `.parallax`, `node_modules`, `dist`와 일반 build cache를 건너뛰며 파일을 모은다.
3. `AdapterRegistry`가 파일마다 adapter 하나를 고른다. 등록 순서대로 처음 `supports(file)`가 참인 adapter가 이긴다.
4. 각 adapter는 `entity`, `relation`, `diagnostic` 이벤트를 내고, indexer가 entity·relation·근거·coverage를 저장한다.
5. adapter가 실패하면 그 run은 failed가 되고 직전 completed 상태가 복구된다.

### adapter 확장 계약

adapter는 `src/domain/indexing/adapter.ts`의 `SemanticAdapter`를 구현한다. 필수 요소는 `id`, `version`, `capabilities`, `supports(file)`, `start(ctx, files)`이고, `confidence`와 `knownGaps`는 보고서와 UI에 표시된다. 기본 registry(`src/composition/extractors.ts`)는 빌드 시스템 패키지 → 설정·인프라 → TypeScript/JavaScript → JVM/Spring → Python → Go → Rust → 다중 언어 정규식 순으로 등록한다.

`AdapterRegistry.register`는 두 규칙을 강제한다. 같은 `id`를 두 번 등록할 수 없고, catch-all adapter 뒤에는 어떤 adapter도 등록할 수 없다. 새 정밀 adapter는 catch-all 앞에 넣고, 그 adapter가 실제로 선택된다는 fixture 테스트를 더해야 한다.

## 영향 분석

`code analyze --changed <file[,file]>` 또는 `--base <ref> [--head <ref>]`가 `analyzeDiff()`를 호출한다.

- 최신 completed 인덱스를 읽고, 변경 파일의 entity에서 들어오는(inbound) 관계를 따라간다.
- 탐색 깊이 기본값은 2(1~8), fanout 기본값은 200(1~2000)이다. fanout을 넘으면 그 노드에서 탐색을 자르고 경고를 남긴다. 순환은 경로에 이미 있는 노드를 건너뛰어 피한다.
- 변경 파일이 마지막 인덱스와 다르면 `stale index`, 인덱스에 없으면 `coverage gap` 경고를 낸다.
- 보고서에는 `changed`, `affected`/`affectedFiles`(신뢰도·관계 경로·깊이), `actions`(제안 검증 명령), `evidence`, `adapterInsights`, `warnings`가 들어간다.

신뢰도는 `proven > inferred > heuristic > unknown` 순으로 비교한다. `--fail-on`이 없거나 `any`면 영향 파일이 하나라도 있으면 종료 코드 1, `none`이면 항상 0, 등급을 주면 그 등급 이상인 영향 파일이 있을 때만 1이다. 그래서 CI에서 넓은 heuristic 결과 때문에 실패하지 않도록 `--fail-on proven`처럼 조절할 수 있다. `--json`은 보고서를 출력만 하고 저장하지 않으며 `--sarif-output`과 함께 쓸 수 없다.

## 로컬 사실과 브랜치

`remember`/`retract`/`recall`/`branch`/`merge`/`gc-branches`/`reflect`/`trace` 같은 명령은 같은 DB의 사실 저장소를 다룬다. 로컬 메모리 저장소는 사실·트랜잭션 부모·출처·원본 임베딩·벡터 검색 사본·브랜치 head를 한 트랜잭션으로 커밋하고, 임베딩·요약 같은 모델 작업은 쓰기 전에 끝낸다. 임베딩 모델은 `PARALLAX_EMBEDDING_MODEL`(테스트용 `stub-sha256` 포함), `reflect` 요약 모델은 `PARALLAX_REFLECTION_MODEL`로 고른다. 유료 공급자는 자동으로 설정되지 않는다.

## MCP와 UI

`code mcp serve`는 stdio MCP 서버를 띄운다. 도구 이름은 `parallax_analyze_diff`, `parallax_context_for_change`, `parallax_search_context`, `parallax_repo_map`, `parallax_remember`, `parallax_recall`, `parallax_branch`, `parallax_merge`, `parallax_co_change`, `parallax_doctor` 등 `parallax_` 접두사를 유지한다. `code ui`는 사람이 보는 로컬 보고서 화면이다. 두 표면 모두 소스 파일을 수정하지 않지만, 일부 MCP 호출은 문맥 팩이나 telemetry 행을 DB에 저장한다. 여기서 "read-only"는 소스 트리 기준이다.

`code install-agent`는 MCP 클라이언트 설정을 만든다. 루트 런처를 거치면 서버 이름은 `ariadne-code`, 명령은 `bin/code.mjs`, 인자는 `mcp serve`가 기본값이다.

## 검증

패키지 디렉터리에서 실행한다.

| 명령 | 범위 |
| --- | --- |
| `npm run check` | TypeScript 타입 검사 |
| `npm test` | 단위·fixture 테스트(아키텍처 경계 테스트 포함) |
| `npm run test:architecture` | 소유권 맵·의존 방향·순환·공개 export 집합 |
| `npm run verify` | lint(타입·문서·스키마·compute fixture) → 설치 스모크 → 테스트 → dogfood → 벤치마크 → 의존성 감사 |

루트에서는 `tests/product-code.test.mjs`가 임시 저장소에 TS 파일 두 개를 만들고 `code init`, `code index`, `code analyze --changed src/value.ts --json`을 실행해 소비자 파일이 영향 대상으로 나오는지와, `install-agent --dry-run`이 `ariadne-code` 설정을 내는지 확인한다. 이 테스트는 `--modules`에 `code`가 있을 때만 코어 검증에 포함된다.

Rust의 co-change 계산 실행 파일과 Go 어댑터는 이 TypeScript 파이프라인에 연결되어 있지 않다([실험용 Rust 런타임](../runtime/rust.md)).

## 관련 페이지

- [아키텍처 개요와 경계 검사](../architecture/overview.md)
- [운영 가이드](../operations/guide.md)
- [검증 게이트와 CI](../testing/verification-and-ci.md)
- [실험용 Rust 런타임](../runtime/rust.md)
