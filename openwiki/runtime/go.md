---
type: component
title: 실험용 Go 런타임
description: runtime/go 모듈의 영역별 domain/application/adapters 구조, 실험용 Go CLI(context, skills, ontology, extensions)와 실행하지 않는 확장 레지스트리, 체크아웃용 Go 런처, Go 아키텍처 검사, Node 골든 계약과의 관계를 설명한다. 이 코드는 Node 제품을 대체하지 않는다.
tags: [runtime, go, experimental, extensions, architecture-check]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-633d04457e20c5818724227c
    resource: repo://contracts/memory/http-node-v1/README.md
  - id: openwiki-source-7b61d448e628a050ac7f58a9
    resource: repo://docs/native-runtimes.md
  - id: openwiki-source-2a3e0b71e6c6514f0b902cf5
    resource: repo://runtime/go/cmd/Ariadne/checkout.go
  - id: openwiki-source-a30cd48491a1d930dda8b01b
    resource: repo://runtime/go/cmd/Ariadne/main.go
  - id: openwiki-source-356c3103d47fc713a72474a3
    resource: repo://runtime/go/cmd/check-architecture/main.go
  - id: openwiki-source-6100ed77e8db18c24168d497
    resource: repo://runtime/go/go.mod
  - id: openwiki-source-4ff9043fec397986f8ebdcd3
    resource: repo://runtime/go/internal/architecture/check.go
  - id: openwiki-source-992f6a551c3788c50ebe2f0e
    resource: repo://runtime/go/internal/composition/cli.go
  - id: openwiki-source-ef64e165ce951a5ce1f5a72c
    resource: repo://scripts/build-go-checkout.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 실험용 Go 런타임

`runtime/go`는 **실험 단계**의 Go module `ariadne/runtime`이다. Ariadne 제품의 기본 진입점은 Node 런처 `bin/Ariadne.mjs`이며, Go 코드는 이를 대체하지 않는다. Go 구현은 Node 구현에서 만든 골든 fixture(`contracts/`)와 같은 결과를 내는지 검사받는 이식 실험이다. 사용자 확장 실행, sandbox 지원, 설치 패키지, 배포 대상은 제공하지 않는다.

## 구성

| 위치 | 내용 |
| --- | --- |
| `internal/<영역>/{domain,application,adapters}` | Node와 같은 업무 영역: `code`, `context`, `core`, `evaluation`, `extensions`, `memory`, `ontology`, `requirements`, 공용 `platform` |
| `internal/composition` | 실험용 CLI 조립 지점. 다른 영역의 어댑터는 여기서만 묶는다 |
| `internal/architecture` | Go 소스 경계 검사 |
| `cmd/Ariadne` | 실험용 CLI와 체크아웃용 Go 런처 |
| `cmd/check-architecture` | 경계 검사 실행 파일 |
| `cmd/qualification-profile` | 고정 Podman 실행 인자를 JSON으로 출력(컨테이너를 실행하지 않음) |
| `cmd/memory-conformance` | Go 메모리 서버를 MCP 적합성 검사에 띄우는 개발 도구. 도구 호출은 stub |

외부 의존성은 `github.com/mattn/go-sqlite3`(CGO와 C 컴파일러 필요), `golang.org/x/sys`, `golang.org/x/text` 세 가지다. `go.mod`의 `go 1.27.4`는 최소 버전이므로 검증할 때는 `GOTOOLCHAIN=local`로 실제 버전을 확인한다.

## 실험용 Go CLI

`runtime/go`에서 `go run ./cmd/Ariadne <command>`로 실행한다. Node 제품의 `Ariadne` 명령은 바뀌지 않는다.

| 명령 | 동작 |
| --- | --- |
| `context`, `skills` | Node 문맥 팩·스킬 카탈로그와 같은 계약의 읽기 전용 구현 |
| `ontology inspect\|search` | 읽기 전용 온톨로지 조회. Darwin·Linux에서 descriptor 기반으로 읽고 다른 플랫폼에서는 실패한다 |
| `extensions project\|inspect\|environment\|install\|activate\|disable\|remove` | 실행하지 않는 확장 패키지 관리 |

읽기 명령은 호출한 디렉터리를 기준으로 동작한다. 온톨로지 어댑터는 상대 symlink, 일반 파일이 아닌 대상, 보호 경로, 잘못된 UTF-8, NUL, 1 MiB 초과 파일을 거절한다. 신뢰할 수 있는 안정된 작업 공간을 전제로 하며 OS sandbox가 아니다.

## 확장 레지스트리 (실행하지 않음)

- `project`는 신뢰된 내장 Go 함수로 보고서 입력을 파생 JSON으로 바꾼다.
- `inspect --package`는 고정 파일명, 크기, 일반 파일 여부, component header, 실제 artifact SHA-256을 검사한다. WASM import/export나 코드 안전성은 검사하지 않으므로 `runtimeQualified: false`를 보고한다.
- `environment`는 사용자가 준 Podman info JSON의 일부 metadata만 본다. 조건을 충족해 보여도 실행 허가가 아니다.
- `install`·`activate`·`disable`·`remove`는 작업 공간의 `.ariadne/private/extensions/registry.sqlite`와 `artifacts/<digest>`를 관리한다. digest와 `--expected-revision`으로 동시 변경을 막는다. 디렉터리는 0700, 파일은 0600이어야 하며 기존 경로의 권한은 바꾸지 않는다.
- 종료 코드는 성공 0, 작업 실패 1, 명령·인자 오류 2다.
- 활성화는 정확한 digest를 고르는 것일 뿐 실행·자료 접근·자동 실행 권한이 아니다. **`run` 명령은 없다.**

## 체크아웃용 Go 런처

`scripts/build-go-checkout.mjs`는 macOS·Linux에서만 동작하며, 이 체크아웃과 실행 중인 Node의 절대 경로를 hex로 인코딩해 `-ldflags -X`로 바이너리에 기록한다. 호스트 아키텍처로 `./cmd/Ariadne`를 빌드한다.

```sh
build_dir="$(mktemp -d)"
node scripts/build-go-checkout.mjs "$build_dir/Ariadne"
"$build_dir/Ariadne" verify --modules core,ontology
```

- 이렇게 만든 바이너리만 `setup`, `verify`, `eval compare`, `eval memory-ablation` 네 명령을 처리한다. Go 쪽 `CommandPlan`이 대상이 `scripts/product.mjs` 또는 평가 CLI인지 확인한 뒤 기록된 Node로 실행한다. 일반 `go build` 바이너리는 이 명령을 지원하지 않는다.
- 인자·환경·표준 입출력을 그대로 넘기고, SIGINT·SIGTERM을 직계 자식에게 전달한다. 자식이 시그널로 끝나면 128+번호, Node를 시작할 수 없으면 2를 반환한다.
- 체크아웃이나 Node를 옮기면 다시 빌드해야 한다.

## Go 아키텍처 검사

`go run ./cmd/check-architecture --root ../..`는 루트 `architecture-map.json`(`schema_version: 1`)을 읽어 Go 파일을 검사한다.

- 모든 Go 파일에 유효한 계층·컨텍스트 소유 기록이 있어야 하고, 같은 패키지 파일의 소유가 일치해야 한다. 없는 파일 기록은 `stale ownership`이다.
- 안쪽 계층은 순수 표준 라이브러리만 import할 수 있다(`context`·`time`·`sync`는 application만). 일부 Unicode·경로 정책 예외는 파일 단위로 명시되어 있다.
- 다른 컨텍스트의 내부 패키지는 공개 application 패키지가 아니면 import할 수 없다(composition·tooling 제외, 명시된 예외 몇 개).
- domain은 domain만, application은 domain·application만 의존한다.
- 패키지 import 순환과 컨텍스트 간 순환을 금지한다.

Node 쪽 `core/tooling/architecture.mjs`와 같은 지도 파일을 공유한다([아키텍처 개요와 경계 검사](../architecture/overview.md)).

## 검증

`runtime/go`에서 실행한다.

```sh
export GOTOOLCHAIN=local GOFLAGS=-mod=readonly
test -z "$(gofmt -l .)"
go run ./cmd/check-architecture --root ../..
go test -count=1 -race ./...
go vet ./...
```

`.github/workflows/native.yml`의 `native-contracts` 작업이 같은 검사에 Context 파일 적합성 검사와 메모리 MCP 적합성 검사를 더해 실행한다. Go 테스트는 `contracts/`의 Node 골든(context, core, ontology, requirements, memory HTTP·MCP·OAuth 등)을 재생해 같은 결과인지 확인한다([골든 계약 fixture](../testing/contracts-and-goldens.md)). Rust 계산 실행 파일과의 비교 테스트는 `ARIADNE_COMPUTE_TEST_BINARY`가 있을 때만 실제로 실행된다([실험용 Rust 런타임](rust.md)).

## 구현하지 않은 것

- Node 제품의 Go 전환과 Go 기본 진입점
- 선택 모듈 바이너리 패키지, 설치기, 배포 대상과 지원 플랫폼 목록
- 사용자 확장의 실행(`run`), 실행 승인, 격리 runner, sandbox 지원 선언
- Go 메모리 서버의 도구 실행기, `HOST`·`PORT` 읽기, 서버 실행 명령
- Go·Rust 경로의 성능 우위 근거

## 관련 페이지

- [아키텍처 개요와 경계 검사](../architecture/overview.md)
- [문맥 팩과 선택형 스킬](../harness/context-pack.md)
- [실험용 Rust 런타임](rust.md)
- [골든 계약 fixture](../testing/contracts-and-goldens.md)
