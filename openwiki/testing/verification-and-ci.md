---
type: guide
title: 검증 게이트와 CI
description: 코어 소스 검증(scripts/verify.mjs)의 단계, 전체 npm run verify가 더하는 패키지 검사, 루트 테스트 구성, 그리고 루트 .github/workflows의 각 작업(Verify, Memory integrations, Native contracts, Security, CodeQL)이 무엇을 검증하는지와 근거를 구분하는 원칙을 설명한다.
tags: [verification, ci, testing, github-actions]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-c711018384fa6940abb97659
    resource: repo://.github/workflows/codeql.yml
  - id: openwiki-source-11460ebad7dd08775784be14
    resource: repo://.github/workflows/memory.yml
  - id: openwiki-source-a6efc1daf179d134c62f0741
    resource: repo://.github/workflows/native.yml
  - id: openwiki-source-f511aae758ec5d25a9f8719a
    resource: repo://.github/workflows/security.yml
  - id: openwiki-source-4320a40cc58d6de85374b359
    resource: repo://.github/workflows/verify.yml
  - id: openwiki-source-2c9c34cd55d9dc4ca80357f4
    resource: repo://core/application/verification.mjs
  - id: openwiki-source-5c96afae607750081dacf05f
    resource: repo://core/domain/product.mjs
  - id: openwiki-source-40cac0875e978e953e5a371f
    resource: repo://core/domain/verification.mjs
  - id: openwiki-source-115b2dad781e2a2c5b5a980d
    resource: repo://docs/architecture.md
  - id: openwiki-source-2e0d0446bfac7989155ea9f2
    resource: repo://lib/module-selection.mjs
  - id: openwiki-source-1ec642e53e39154991a0846c
    resource: repo://packages/code/package.json
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-2d8f0cd0ba6772044de554d0
    resource: repo://scripts/verify.mjs
  - id: openwiki-source-c9070d1602b095983fc6a656
    resource: repo://tests/verify.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 검증 게이트와 CI

검증은 세 층으로 나뉜다.

| 명령 | 범위 |
| --- | --- |
| `node scripts/verify.mjs` | 패키지 의존성 없이 코어 소스만 검사 |
| `npm run verify` | 코어 검사 + 선택한 메모리·코드 패키지 검사 |
| 루트 `.github/workflows` | 위 게이트를 CI에서 실행하고 DB 통합, 실험용 런타임, 보안 검사를 더함 |

로컬 소스 테스트, DB 통합 테스트, CI, 배포, 실제 모델 품질은 서로 다른 근거다. 한쪽 통과를 다른 쪽 통과로 보지 않는다. API 프로토콜 검사도 모델 품질이나 비용 절감의 근거가 아니다.

## 코어 소스 검증: scripts/verify.mjs

`scripts/verify.mjs`는 기본으로 `core`, `ontology` 모듈을 선택하고 `--modules`로 바꿀 수 있다. `core/application/verification.mjs`의 `verifySources`가 세 단계를 차례로 실행하며, 첫 실패에서 멈추고 1을 반환한다. 모두 통과하면 `verify: green`을 출력한다.

1. **source tests**: `tests/`의 `*.test.mjs`를 `node --test`로 실행한다. `product-mcp.test.mjs`는 빼고, `product-code.test.mjs`는 `code` 모듈을 골랐을 때만 넣는다. `code`를 골랐는데 이 파일이 없으면 실패한다.
2. **check-mirror**: `scripts/check-mirror.mjs`가 스킬 미러 일치를 검사한다([규칙·스킬·훅](../harness/rules-skills-hooks.md)).
3. **commit-req-invariant**: 최근 커밋 20개의 메시지에 `REQ:` 줄이 있는지 확인한다. Dependabot의 고정 서명은 예외다. `git log`가 실패하면 그것도 실패로 본다.

하위 명령이 0이 아닌 코드로 끝나거나, signal로 끝나거나, 실행 자체가 실패하면 모두 실패다. 실패 출력은 stdout·stderr를 함께 보여 주되 비밀 값은 `scrub`으로 가린다. `tests/verify.test.mjs`가 이 동작과, 패키지 내부 테스트를 코어 검증이 실행하지 않는다는 점을 확인한다.

## 전체 게이트: npm run verify

`npm run verify`는 `scripts/product.mjs verify`를 거쳐 `core/domain/product.mjs`의 `lifecycleSteps`가 만든 단계를 순서대로 실행한다.

| 선택 모듈 | 추가 단계 |
| --- | --- |
| 항상 | `node scripts/verify.mjs --modules <선택>` |
| `memory` | `packages/memory`에서 `npm run typecheck`, `npm test -- --maxWorkers=1`, `npm run audit:dependencies` |
| `code` | `packages/code`에서 `npm run verify`(lint, 설치 smoke, test, dogfood, bench, 의존성 감사) |

`npm test`도 같은 경로를 쓰지만 감사 단계를 빼고 `code`는 `npm test`만 실행한다. test·verify에서는 `POSTGRES_HOST`, `PGVECTOR_TEST_URL`, `DATABASE_URL`, `OPENAI_API_KEY` 같은 9개 환경 변수를 지워 로컬 DB나 유료 API에 닿지 않게 한다. 모듈을 생략하면 전체가 선택되고, `--modules`를 주면 `core`가 항상 포함된다.

```sh
npm run verify                          # 전체 제품
npm run verify -- --modules core        # 모듈 선택
node scripts/verify.mjs                 # 코어 소스만
```

## CI 작업

| 워크플로 | 작업 | 검증 내용 |
| --- | --- | --- |
| `verify.yml` (Verify) | `verify` | `.tool-versions`의 Node 버전과 실제 버전이 같은지 확인한 뒤 `npm run setup`, `npm run verify` |
| `memory.yml` (Memory integrations) | `pg-integration` | Postgres 16 서비스로 메모리 저장소·쓰기 동시성·ingest job·migration 테스트 |
| | `pgvector-integration` | pgvector 서비스로 pgvector 인덱스·쓰기 동시성 테스트. 이어서 제품 Node로 통합 빌드 후 `tests/product-mcp.test.mjs`로 실제 CLI와 생성된 MCP wrapper 검사 |
| | `default-retrieval-eval` | Postgres와 Qdrant로 `default`, `experimental-multilingual` 임베딩 프로필의 검색 평가 |
| `native.yml` (Native contracts) | `native-contracts` | Go·Node·Python 버전 확인, `gofmt`, `go run ./cmd/check-architecture --root ../..`, `go test -race`, `go vet`, 네이티브 Context 파일 적합성 검사, MCP 적합성 스위트 |
| | `extension-worker` | Rust fmt, `ariadne-compute`와 worker의 test·clippy, `qualification-os-probe` 테스트, Python 적합성 도구 테스트 |
| | `compute-process` | Rust 계산 실행 파일을 빌드해 실제 Go 어댑터와 비교 |
| `security.yml` (Security) | `secret-scan`, `dependency-audit` | gitleaks 전체 이력 검사, `packages/code` 의존성 감사 |
| `codeql.yml` (CodeQL) | `analyze` | JavaScript/TypeScript `security-extended` 쿼리 분석 |

- Verify, Native contracts는 `main` push와 모든 pull request에서, Memory integrations, Security, CodeQL은 `main` push와 `main` 대상 pull request에서 돈다. Security와 CodeQL은 주 1회 schedule도 있다.
- 메모리 패키지 테스트 작업은 Node 22.23.4로 실행하고, `product-mcp` 검사 직전에만 `.tool-versions`의 제품 Node로 바꾼다.
- 네이티브 작업은 Go·Cargo 캐시와 임시 경로를 `runner.temp` 아래 작업 전용 경로로 두고 끝나면 지운다. 정리 근거를 확인하지 못하면 캐시를 남기고 실패한다.
- 모든 workflow는 기본 권한을 `contents: read`로 두며 action은 commit SHA로 고정한다. CodeQL만 `security-events: write`를 받는다.

실험용 Go·Rust 검사는 [실험용 Go 런타임](../runtime/go.md)과 [실험용 Rust 런타임](../runtime/rust.md), 계약 fixture는 [골든 계약 fixture](contracts-and-goldens.md)를 본다.

## 관련 페이지

- [아키텍처 개요](../architecture/overview.md)
- [루트 CLI](../architecture/root-cli.md)
- [오프라인 평가](../evaluation/offline-evaluation.md)
- [골든 계약 fixture](contracts-and-goldens.md)
