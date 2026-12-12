---
type: reference
title: 골든 계약 fixture
description: contracts/ 아래 영역별 계약이 무엇을 고정하는지, Node 원본을 실제 호출해 기대값을 만드는 생성 스크립트의 --check/--write 규칙, provenance 해시, Go·Rust 구현이 같은 결과를 내는지 검사하는 방식을 설명한다.
tags: [contracts, goldens, provenance, go, rust, testing]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-2058180522a086b0dda2c73a
    resource: repo://contracts/context/node-v1/README.md
  - id: openwiki-source-633d04457e20c5818724227c
    resource: repo://contracts/memory/http-node-v1/README.md
  - id: openwiki-source-086d099da6c2ff49ca5cf131
    resource: repo://contracts/memory/mcp-node-v1/README.md
  - id: openwiki-source-55afbf48db35938d247e0895
    resource: repo://contracts/ontology/node-v1/README.md
  - id: openwiki-source-a87cd0b1b9587828da1a18db
    resource: repo://contracts/requirements/node-v1/README.md
  - id: openwiki-source-40cac0875e978e953e5a371f
    resource: repo://core/domain/verification.mjs
  - id: openwiki-source-8d42ccfa12dd07481652ec2d
    resource: repo://runtime/go/internal/core/domain/product/product_test.go
  - id: openwiki-source-b134a1839dddb4348827804c
    resource: repo://runtime/rust/crates/ariadne-compute/tests/contracts.rs
  - id: openwiki-source-043442060df699beff3fc3e4
    resource: repo://scripts/core-verification-node-goldens.mjs
  - id: openwiki-source-f07a7a50c03d90162b37b456
    resource: repo://scripts/memory-mcp-conformance.mjs
  - id: openwiki-source-00a6de1dbd7df51762135eb9
    resource: repo://scripts/product-node-goldens.mjs
  - id: openwiki-source-4f7ae5364c256370a537f59d
    resource: repo://scripts/requirements-node-goldens.mjs
  - id: openwiki-source-365661cf1a0193552253e11a
    resource: repo://tests/product-node-contracts.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 골든 계약 fixture

`contracts/`는 **Node 구현을 기준(oracle)으로 삼아** 선택한 동작을 고정한 fixture 모음이다. 생성 스크립트가 실제 Node 소스를 import하거나 실제 서버를 띄워 결과를 기록하고, 실험용 Go·Rust 구현이 같은 결과를 내는지 이 fixture로 검사한다. fixture는 공개 제품 API나 Go 호환성 보증이 아니며, 기록한 사례 밖의 동작(임의 Unicode, 범용 JS coercion, 성능 등)을 증명하지 않는다.

## 계약 목록

| 계약 | 고정하는 대상 | 생성기 |
| --- | --- | --- |
| `core/product-node-v1` | `commandPlan`, `selectModules`, `lifecycleEnvironment`, `lifecycleSteps`, `runProduct`의 순차 실행·보고 | `scripts/product-node-goldens.mjs` |
| `core/verification-node-v1` | 커밋 명령 검사, `REQ_LINE`, `commitErrors`, `sourceTests` | `scripts/core-verification-node-goldens.mjs` |
| `context/node-v1` | 문맥 팩 순수 domain/application, 스킬 선택, 부분 REQ 필드, 예산 프리셋(272개 사례) | `scripts/context-node-goldens.mjs` |
| `context/files-cli-v1` | 문맥 파일 어댑터와 CLI | `scripts/context-files-node-goldens.mjs` |
| `requirements/node-v1` | 계약 해시, `sourceState`의 포트 호출 순서와 해시 바이트 | `scripts/requirements-node-goldens.mjs` |
| `ontology/node-v1`, `files-cli-v1`, `unicode-17` | 온톨로지 검증·검색, 파일·CLI 동작, Unicode 17 정규화·scrub 데이터 | `scripts/ontology-*-goldens.mjs` |
| `memory/http-node-v1`, `mcp-node-v1`, `auth-node-v1`, `oauth-node-v1` | 메모리 HTTP 인증 gate, MCP 도구 24개 스키마와 JSON-RPC 처리, 토큰·OAuth 검증 | `packages/memory/scripts/*-contract-goldens.ts` |
| `memory/mcp-conformance` | 공식 MCP 적합성 스위트의 검토한 예상 실패 목록 | `scripts/memory-mcp-conformance.mjs` |
| `compute/v1` | co-change 계산 요청·응답과 프로세스 경계 | `packages/code/scripts/generate-compute-fixtures.ts` |
| `extensions/v1` | 확장 report projector의 JSON Schema, `report-projector.wit`, 공통 fixture | — |

Node 기준 계약 디렉터리는 대개 입력(`cases.json`)과 실제 Node 관측(`expected.json`)을 두고, 범위와 알려진 차이는 `README.md`에 적는다(`core/verification-node-v1`처럼 README가 없는 계약도 있다).

## 생성 규칙: --check와 --write

모든 Node 골든 생성기는 같은 규칙을 따른다.

- 인자를 생략하거나 `--check`를 주면 파일을 쓰지 않고, 현재 원본을 실행한 결과를 `expected.json`과 비교한다. 다르면 `golden drift` 오류로 실패한다.
- `--write`는 원본 계약 변경을 검토했을 때만 `expected.json`을 다시 쓴다. Go 결과나 사람이 쓴 값으로 기대값을 바꾸지 않는다.
- 생성기는 고정 Node 버전을 요구한다. 예를 들어 product 생성기는 `process.version`이 `v24.22.2`가 아니면 실패한다. 다른 계약도 Node 24.22.2 / ICU 78.3 / Unicode 17.0을 전제로 한다.
- 생성기는 입력 사례를 변형하지 않았는지도 확인한다.

```sh
node scripts/product-node-goldens.mjs            # 검사
node scripts/product-node-goldens.mjs --write    # 승인된 계약 변경 뒤에만
node scripts/requirements-node-goldens.mjs --check
```

## provenance

`expected.json`에는 결과와 함께 출처 정보가 들어간다.

- 실행 환경: Node·V8·Unicode 버전
- 원본 소스 SHA-256: 해당 동작을 구현한 파일(import closure) 각각의 해시
- 입력 원문 SHA-256과 생성기 자신의 SHA-256

따라서 원본 소스, 입력, 생성기, Node 버전 중 하나만 바뀌어도 검사가 실패한다. 동작이 같아도 소스 파일이 바뀌었다면 검토 후 `--write`해야 한다는 뜻이다. 메모리 계약은 `packages/memory/package-lock.json`의 SHA-256도 출처에 넣으므로 의존성만 바꿔도 실패한다. 이때는 check 출력의 차이가 그 해시 한 줄뿐인지 확인한 뒤 `--write`로 갱신한다.

`tests/product-node-contracts.test.mjs`는 결과 값, 이벤트 순서, 소스 해시, 입력 해시, 생성기 해시, Node 버전을 하나씩 바꾸면 모두 drift로 잡히는지 확인한다.

## 표현 방식

- 손실될 수 있는 문자열은 UTF-16BE hex(코드 단위당 네 자리)로 기록해 짝 없는 surrogate까지 보존한다(context, requirements).
- requirements 골든은 포트에 들어간 실제 호출 순서(`events`), `loadContract`가 해시 포트에 넘긴 정확한 UTF-8 바이트, `sourceState`가 넘긴 header·raw 바이트를 기록한다. 큰 입력은 전체를 저장하지 않고 생성 recipe와 결과 해시로 표현한다.
- 메모리 HTTP·MCP 골든은 실제 `createOperatorServer`를 `127.0.0.1` 임시 포트에 띄워 raw socket으로 요청을 보내고 상태 코드, `Content-Type`, `WWW-Authenticate`, 본문을 기록한다.

## 어디서 검사하는가

| 검사 | 실행 위치 |
| --- | --- |
| Node 골든 `--check` | `tests/*-node-contracts.test.mjs`가 호출. `scripts/verify.mjs`의 소스 테스트에 포함 |
| 메모리 골든 `--check` | `packages/memory`의 vitest `tests/scripts/node-contract-goldens.test.ts`, `npm run verify`와 CI Verify |
| Go 재생 | `runtime/go`의 `go test ./...`가 위 계약 디렉터리를 읽어 같은 결과인지 비교 |
| Rust | `cargo test -p ariadne-compute`가 `compute/v1` fixture를 사용 |
| MCP 적합성 | `node scripts/memory-mcp-conformance.mjs`가 Go 메모리 서버를 빌드해 공식 스위트(`@modelcontextprotocol/conformance@0.1.16`, spec `2025-11-25`)를 실행. 실패가 모두 검토한 baseline에 있고 baseline 항목이 통과하지 않으면 0, 아니면 1, 하네스 오류는 2 |

Go 쪽 대조는 [실험용 Go 런타임](../runtime/go.md), Rust 쪽은 [실험용 Rust 런타임](../runtime/rust.md)에 있다. CI 작업 구성은 [검증 게이트와 CI](verification-and-ci.md)를 본다.

## 관련 페이지

- [REQ 문서와 실행 계약](../harness/requirements.md)
- [실험용 Go 런타임](../runtime/go.md)
- [실험용 Rust 런타임](../runtime/rust.md)
- [검증 게이트와 CI](verification-and-ci.md)
