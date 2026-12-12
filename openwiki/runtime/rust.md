---
type: component
title: "실험용 Rust 런타임: 확장 worker와 계산 실행 파일"
description: runtime/rust의 import 없는 WASM component만 받는 확장 worker 프로토콜과 자원 한도, ariadne-compute의 co-change 계산 라이브러리와 프레임 기반 프로세스 계약, Go 어댑터와의 비교 테스트, 실험실 Podman 적합성 도구를 설명한다. 어느 것도 공개 확장 실행이나 제품 기능을 켜지 않는다.
tags: [runtime, rust, wasm, experimental, compute, qualification]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-a6efc1daf179d134c62f0741
    resource: repo://.github/workflows/native.yml
  - id: openwiki-source-c2789d510ec8cdb08081d8e9
    resource: repo://contracts/compute/v1/README.md
  - id: openwiki-source-53881be35a451c5cf9b4baff
    resource: repo://contracts/extensions/v1/README.md
  - id: openwiki-source-1f7a5d1ad0c424d8c8b80984
    resource: repo://runtime/extensions/Containerfile
  - id: openwiki-source-e6d7b3a150d2b69c4e416987
    resource: repo://runtime/rust/Cargo.toml
  - id: openwiki-source-5daf91e3dd1bd13040bc47c8
    resource: repo://runtime/rust/README.md
  - id: openwiki-source-13321d2bc0378a2fd5e108c3
    resource: repo://tools/qualify_extension_runtime.py
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 실험용 Rust 런타임: 확장 worker와 계산 실행 파일

`runtime/rust`는 **실험 단계** 코드다. 두 crate가 있다.

| crate | 위치 | 역할 |
| --- | --- | --- |
| `ariadne-extension-worker` | `runtime/rust`(workspace 기본 member) | import 없는 WASM component 하나를 실행하는 worker |
| `ariadne-compute` | `runtime/rust/crates/ariadne-compute` | 함께 변경된 파일 빈도를 세는 순수 계산 라이브러리와 프레임 기반 실행 파일 |

공개 확장 실행은 지원하지 않는다. 호스트의 고정 rootless 컨테이너 프로필과 수명 주기가 별도 적합성 시험을 통과하기 전까지 worker는 그 기반 작업일 뿐이며, 임의의 게스트 코드를 프로필 밖에서 native 하위 프로세스로 실행하면 안 된다. 계산 실행 파일도 Node 제품의 코드 분석 파이프라인, 공개 CLI, DB 쓰기에 연결되어 있지 않다([코드 영향 분석](../code/impact-analysis.md)).

## 확장 worker 프로토콜

stdin으로 두 프레임을 받는다. 각 프레임은 big-endian u32 길이 접두사를 가진다.

1. JSON 요청: `protocol`(`ariadne.extension-worker/1`), `invocationId`, `packageDigest`, `inputDigest`, `artifactDigest`, `world`(`ariadne:extensions/report-projector@1.0.0`), `profileRevision`(`e0-1`), `input`(UTF-8 JSON 바이트 문자열).
2. raw Component Model WASM 바이트.

- 실제 artifact 바이트와 디코딩한 input 바이트가 각각 SHA-256 digest와 일치해야 한다. package digest는 상관 관계 표시용이며 패키지 검증은 호스트 몫이다.
- 디코딩한 입력·출력은 1 MiB·256 KiB, 원시 WASM은 8 MiB로 제한한다.
- 응답 프레임 하나에 모든 상관 필드를 되돌리고 `status: ok`와 `output`, 또는 `status: error`와 고정 `code`를 담는다. 게스트 오류 문구와 backtrace는 내보내지 않는다. 프레임이나 envelope가 잘못되면 응답 없이 0이 아닌 코드로 끝난다.
- 호스트는 응답을 끝까지 읽고 검증한 뒤 ACK 바이트 `0x01` 하나를 보내고 stdin을 닫는다. ACK 없이 EOF가 오면 즉시 취소하고, 응답 전에 ACK가 오거나 추가 입력 바이트가 오면 0이 아닌 코드로 종료한다.

## worker 자원 한도

Wasmtime은 `std`, `runtime`, `cranelift`, `component-model` 기능만 켜서 고정 버전으로 링크한다. WASI와 native/AOT 역직렬화는 없다. import가 없고 올바른 타입의 `project` export 하나만 가진 component만 받는다.

| 한도 | 값 |
| --- | --- |
| fuel | 10,000,000 |
| 프로세스 watchdog | 30초(외부 deadline과 epoch interruption 보조) |
| 메모리 | 합계 64 MiB |
| 테이블 | 합계 16,384 원소, 메모리·테이블 각 16개, 인스턴스 64개 |
| Wasm stack | 1 MiB |

이 한도는 컴파일러 RSS를 제한하지 않으며 컨테이너의 메모리·CPU·PID 한도를 대신하지 않는다. 컴파일 시작·종료 시 게스트 데이터가 없는 고정 stderr 표지 두 개를 남긴다.

## 확장 계약

`contracts/extensions/v1`은 manifest·input·output JSON Schema와 `report-projector.wit`로 hostcall 없는 첫 projection 계약을 정한다. 입력은 호스트가 고른 비교 요약이며, 출력은 섹션·텍스트·선택적 표·입력 출처 ID만 담는다. 표는 모두 합쳐 1,024칸 이하이고, 출력의 어떤 필드도 승인이나 원본 수정 권한을 주지 않는다. JSON은 중복 키·알 수 없는 필드·명시적 null·잘못된 타입을 거절한다. WIT 계약 테스트는 Wasmtime lockfile의 `wit-parser`로 원본 WIT를 해석해 world와 함수 시그니처를 대조한다.

## ariadne-compute

`contracts/compute/v1`이 계약을 정한다.

- 요청은 `protocol`(`ariadne.compute/1`), `operation`(`cochange-counts/1`), `requestId`, `inputDigest`, `payload`를 모두 가진다. payload는 `fileCount`(0..37,500)와 `commits`(최대 1,500개, 각 commit은 중복 없는 오름차순 파일 ID 최대 25개)만 허용한다.
- 성공 응답은 파일별 빈도와 `[a, b, count, firstSeenOrdinal]` pair 목록이다. 오류 응답은 고정 enum `code`만 담는다.
- JSON Schema 밖의 필수 검사: 요청 16 MiB·응답 32 MiB를 파싱 전에 거절, 유효 UTF-8과 JSON 값 하나, u32 범위의 정수 원문만 허용(음수·소수·지수 거절), 중복 키·알 수 없는 키·null 거절, canonical payload의 SHA-256으로 digest 재계산.
- 순수 라이브러리는 파일·네트워크·환경·프로세스를 쓰지 않는다. `src/main.rs` 진입점만 stdio, thread, 시간, fatal exit를 쓴다.

Go 쪽 `runtime/go/internal/platform/computeprocess.Runner`가 설치 manifest(절대 경로, GOOS·GOARCH, protocol, operation, SHA-256)로 지정한 실행 파일을 확인한 뒤 실행한다. runner 하나는 실행 1개만 허용하며(포화 시 `BUSY`), wall deadline은 부모 잔여 시간과 30초 중 작은 값이다. `packages/code/scripts/generate-compute-fixtures.ts --check`는 실제 TypeScript `computeCoChanges` 결과와 fixture를 비교한다. 이 비교는 Go locale 동등성, DB 반영, 속도 향상을 증명하지 않는다.

## 실험실 적합성 도구

- `runtime/extensions/Containerfile`은 고정 digest의 Rust 이미지로 worker와 `qualification-os-probe`를 오프라인 빌드하고, UID 65532로 실행하는 Debian 이미지를 만든다.
- `tools/qualify_extension_runtime.py`는 명시한 rootless Podman 환경에서만 고정 프로필을 시험한다. 컨테이너가 메모리 256 MiB, PID 32, network 없음, 읽기 전용 root, 모든 capability 제거, `no-new-privileges`, 영구 로그 없음, bind 없음인지 확인한다. 사용자 확장을 설치하거나 허가하지 않는다.
- 고정 실행 인자는 `runtime/go/internal/extensions/adapters/podman`이 만든다. 시험 통과나 metadata가 공개 확장 실행을 켜지 않는다. 부하 fixture를 호스트에서 직접 실행하지 않는다.

## 검증

저장소 루트에서 작업 전용 `CARGO_HOME`·`CARGO_TARGET_DIR`을 지정하고 실행한다.

```sh
cargo fmt --manifest-path runtime/rust/Cargo.toml --all -- --check
cargo test --locked --manifest-path runtime/rust/Cargo.toml
cargo clippy --locked --manifest-path runtime/rust/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute
cargo clippy --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute --all-targets -- -D warnings
python3 -B tools/test_qualify_extension_runtime.py
```

workspace 기본 테스트는 worker만 다루므로 계산 crate는 `-p ariadne-compute`로 따로 검사해야 한다. Go→Rust 실제 통합은 `ARIADNE_COMPUTE_TEST_BINARY`에 빌드한 실행 파일 경로를 줘야 실행되고, 없으면 건너뛴다. `.github/workflows/native.yml`의 `extension-worker`, `compute-process` 작업이 CI에서 이를 실행한다.

## 관련 페이지

- [실험용 Go 런타임](go.md)
- [코드 영향 분석](../code/impact-analysis.md)
- [골든 계약 fixture](../testing/contracts-and-goldens.md)
