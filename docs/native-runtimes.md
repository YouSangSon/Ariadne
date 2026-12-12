# 실험용 Go·Rust 런타임

[English](native-runtimes.en.md)

`runtime/go`와 `runtime/rust`는 실험 단계의 native 코드다. Node 제품(`bin/Ariadne.mjs`)이 기본 진입점이며, 이 코드는 Node 제품을 대체하지 않는다. 사용자 확장 실행, sandbox 지원, 설치 패키지와 배포 대상은 제공하지 않는다. 이 문서는 무엇이 있는지와 검사 명령을 정리한다.

## 구성

| 위치 | 내용 |
| --- | --- |
| `runtime/go` | Go module `ariadne/runtime`. 영역별 `internal/<영역>/{domain,application,adapters}`와 `internal/composition`. 외부 의존성은 `github.com/mattn/go-sqlite3`(CGO 필요), `golang.org/x/sys`, `golang.org/x/text` |
| `runtime/go/cmd/Ariadne` | 실험용 CLI와 체크아웃용 Go 런처 |
| `runtime/go/cmd/check-architecture` | Go 소스의 소유권·import 방향·순환 검사 |
| `runtime/go/cmd/qualification-profile` | 고정 Podman 실행 인자를 JSON으로 출력. 컨테이너를 실행하지 않는다 |
| `runtime/go/cmd/memory-conformance` | Go 메모리 서버를 MCP 적합성 검사에 띄우는 개발 도구. 제품 진입점이 아니며 도구 호출은 stub으로 간다 |
| `runtime/rust` | 확장 worker crate `ariadne-extension-worker`(Wasmtime, import 없는 component만 허용) |
| `runtime/rust/crates/ariadne-compute` | 함께 변경된 파일 빈도를 세는 순수 계산 라이브러리와 프레임 기반 실행 파일 |
| `runtime/extensions/Containerfile` | 실험실 적합성 시험용 이미지 |
| `contracts/` | Node 구현에서 만든 골든 fixture. Go·Rust 구현이 같은 결과를 내는지 검사한다 |

Go 구현은 Node와 같은 업무 영역과 계층을 따른다. Go 코드는 각 영역의 공개 애플리케이션 패키지만 import하고, 조립 지점에서만 다른 영역의 어댑터를 묶는다. Rust 계산 라이브러리는 OS 입출력과 worker 의존성이 없다.

## 준비

버전은 저장소 루트의 `.tool-versions`가 정한다(Go 1.27.4, Rust 1.93.0, Node 24.22.2, Python 3.14.5). `asdf install`로 준비한다. Go SQLite 어댑터에는 CGO와 C 컴파일러가 필요하다. `go.mod`의 `go 1.27.4`는 최소 버전이므로 검증할 때는 `GOTOOLCHAIN=local`로 실제 버전을 확인한다.

캐시와 임시 경로는 작업 전용 디렉터리를 지정하고 검사 뒤 지운다. 전용 `GOMODCACHE`는 파일이 읽기 전용이므로 `go clean -modcache`를 먼저 실행한 뒤 디렉터리를 지운다. 전역 Go·Cargo 캐시와 다른 작업의 데이터는 지우지 않는다.

## Go native 검사

`runtime/go`에서 실행한다.

```sh
asdf install
asdf current
export GOTOOLCHAIN=local GOFLAGS=-mod=readonly
test "$(go env GOVERSION)" = go1.27.4
go env GOVERSION GOOS GOARCH CGO_ENABLED
test -z "$(gofmt -l .)"
go run ./cmd/check-architecture --root ../..
go test -count=1 -race ./...
go vet ./...
```

`.github/workflows/native.yml`의 `native-contracts` 작업이 같은 검사에 더해 Context 파일 적합성 검사(`tools/qualify_context_files.py`)와 메모리 MCP 적합성 검사(`scripts/memory-mcp-conformance.mjs`)를 실행한다. CI는 전용 캐시와 임시 경로를 만들고 종료할 때 정리한다. CI 결과와 로컬 결과는 별개의 근거다.

rootless Podman Linux VM에서 FIFO를 쓰는 테스트를 실행할 때는 `GOTMPDIR`와 `TMPDIR`를 모두 컨테이너 내부의 `/tmp`에 둔다. Go의 `testing.TempDir`가 `GOTMPDIR`를 쓰기 때문이다. macOS bind mount를 테스트 임시 디렉터리로 쓰지 않는다.

## Rust 검사

저장소 루트에서 실행한다. `CARGO_HOME`과 `CARGO_TARGET_DIR`는 작업 전용 경로로 지정하고, 필요하면 `CARGO_BUILD_JOBS=2`로 병렬도를 제한한다.

```sh
cargo fmt --manifest-path runtime/rust/Cargo.toml --all -- --check
cargo test --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute
cargo clippy --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute --all-targets -- -D warnings
cargo test --locked --manifest-path runtime/rust/Cargo.toml
cargo test --locked --manifest-path runtime/rust/Cargo.toml --example qualification-os-probe
cargo clippy --locked --manifest-path runtime/rust/Cargo.toml --all-targets -- -D warnings
python3 -B tools/test_qualify_extension_runtime.py
```

workspace의 기본 member는 확장 worker다. 계산 라이브러리는 `-p ariadne-compute`로 따로 검사해야 한다. worker 프로토콜·자원 한도·AST 검사의 세부 내용은 [Rust README](../runtime/rust/README.md)에 있다.

## Go와 Rust 계산 프로세스 비교

Go 어댑터가 실제 Rust 계산 실행 파일을 호출해 결과를 비교한다. 저장소 루트에서 실행한다.

```sh
cargo build --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute --bin ariadne-compute
export ARIADNE_COMPUTE_TEST_BINARY="$CARGO_TARGET_DIR/debug/ariadne-compute"
cd runtime/go
go test -count=1 -race -v ./internal/code/adapters/computeprocess
```

`ARIADNE_COMPUTE_TEST_BINARY`가 없으면 실제 통합 테스트는 건너뛴다. 이때 통과는 통합 검증이 아니다. CI의 `compute-process` 작업이 두 언어를 함께 빌드해 실행한다. 입출력 계약과 프로세스 종료 규칙은 [계산 계약](../contracts/compute/v1/README.md)에 있다. 이 경로는 Node 제품의 코드 분석 파이프라인·공개 CLI·DB 쓰기에 연결되어 있지 않으며, 성능 우위를 주장하지 않는다.

## 실험용 Go CLI

`runtime/go`에서 실행한다. Node 제품의 `Ariadne` 명령은 바뀌지 않는다.

```sh
go run ./cmd/Ariadne --help
go run ./cmd/Ariadne context --root /path/to/project --req my-task
go run ./cmd/Ariadne skills --root /path/to/project
go run ./cmd/Ariadne ontology --help
```

`context`, `skills`, `ontology inspect|search`는 읽기 전용이며 호출한 디렉터리를 기준으로 동작한다. 온톨로지 어댑터는 Darwin·Linux에서 descriptor 기반으로 읽고, 상대 symlink·일반 파일이 아닌 대상·보호 경로·잘못된 UTF-8·NUL·1 MiB 초과 파일을 거절한다. 다른 플랫폼에서는 실패한다. 신뢰할 수 있는 안정된 작업 공간을 전제로 하며 OS sandbox가 아니다.

### 확장 패키지 (실행하지 않음)

```sh
go run ./cmd/Ariadne extensions project --input ../../contracts/extensions/v1/fixtures/input-unknown.json
go run ./cmd/Ariadne extensions inspect --package /path/to/package
go run ./cmd/Ariadne extensions environment --info /path/to/podman-info.json
go run ./cmd/Ariadne extensions install --package /path/to/package --workspace /path/to/checkout
go run ./cmd/Ariadne extensions inspect example/team-report --workspace /path/to/checkout
go run ./cmd/Ariadne extensions activate example/team-report --digest SHA256 --expected-revision 1 --workspace /path/to/checkout
go run ./cmd/Ariadne extensions disable example/team-report --expected-revision 2 --workspace /path/to/checkout
go run ./cmd/Ariadne extensions remove example/team-report --digest SHA256 --expected-revision 3 --workspace /path/to/checkout
```

- `project`는 신뢰된 내장 Go 함수로 보고서 입력을 파생 JSON으로 바꾼다.
- `inspect --package`는 고정 파일명·크기·일반 파일 여부·component header·실제 artifact SHA-256을 검사한다. WASM import/export나 코드 안전성은 검사하지 않으므로 `runtimeQualified: false`를 보고한다.
- `environment`는 사용자가 준 Podman info JSON의 일부 metadata만 본다. 조건을 충족해 보여도 실행 허가가 아니다.
- `install`·`activate`·`disable`·`remove`는 `.ariadne/private/extensions/` 아래 SQLite 레지스트리(`registry.sqlite`)와 `artifacts/<digest>`를 관리한다. 출력의 digest와 revision을 다음 명령에 넘긴다. `--workspace`를 생략하면 현재 디렉터리다.
- 종료 코드는 성공 0, 작업 실패 1, 명령·인자 오류 2다.
- 디렉터리는 0700, DB와 파일은 소유자 전용 0600이어야 한다. 기존 경로의 권한을 바꾸지 않는다. 이 검사는 POSIX 소유자·mode 경계이며 ACL, 악의적 mount, root나 같은 UID의 악성 writer는 막지 않는다.
- 활성화는 정확한 digest를 고르는 것일 뿐 실행·자료 접근·자동 실행 권한이 아니다. `run` 명령은 없다.

백업이 필요하면 모든 writer를 멈추고 private 디렉터리 전체를 함께 복사한다. DB 파일만 복사하는 live 백업 명령은 제공하지 않는다.

## 체크아웃용 Go 런처

macOS와 Linux에서 `setup`, `verify`, `eval compare`, `eval memory-ablation`을 실행하는 Go 실행 파일을 만들 수 있다. 프로젝트의 Go·Node 버전과 CGO용 C 컴파일러를 준비한 뒤 체크아웃 루트에서 실행한다.

```sh
build_dir="$(mktemp -d)"
asdf exec node scripts/build-go-checkout.mjs "$build_dir/Ariadne"
"$build_dir/Ariadne" setup --modules core,ontology
"$build_dir/Ariadne" verify --modules core,ontology
"$build_dir/Ariadne" eval compare --file evaluation/comparison-example.json
"$build_dir/Ariadne" eval memory-ablation --file evaluation/memory-ablation-example.json
```

- 빌드는 실행 중인 Go 도구의 호스트 아키텍처를 대상으로 한다. 이 스크립트가 있는 체크아웃과 실행 중인 Node의 절대 경로를 바이너리에 기록한다. 둘 중 하나를 옮기면 다시 빌드한다.
- `setup`과 `verify`는 기록한 체크아웃을 작업 디렉터리로 삼아 `scripts/product.mjs`를 실행한다. 모듈 선택과 `verify`의 환경 변수 필터링은 Node 코드가 맡는다.
- 두 `eval` 명령은 체크아웃의 Node 평가기를 호출한 디렉터리에서 실행한다. `--file`은 호출한 디렉터리 또는 `--root`로 고른 프로젝트를 기준으로 해석한다.
- 인자·환경·표준 입출력을 Node에 그대로 넘긴다. SIGINT와 SIGTERM은 직계 Node 자식에게 전달하고 종료를 기다린다. 자식이 정상 종료하면 그 종료 코드를, 시그널로 종료하면 128에 시그널 번호를 더한 값을 반환한다. Node를 시작할 수 없으면 2를 반환한다.
- 일반 `go build`로 만든 바이너리에는 체크아웃 정보가 없으므로 위 네 명령을 지원하지 않는다.

## Rust worker와 실험실 도구

확장 worker는 표준 입력으로 JSON 요청 프레임과 raw WASM component 프레임을 받아 응답 프레임 하나를 돌려준다. WASI와 native/AOT 로드는 링크하지 않고, import 없는 component의 `project` export 하나만 받는다. fuel·메모리·테이블·스택 한도가 있지만 컨테이너의 메모리·CPU·PID 한도를 대신하지 않는다.

`runtime/go/internal/extensions/adapters/podman`은 바꿀 수 없는 고정 인자로 rootless Podman 실행 프로필을 만든다(network 없음, 읽기 전용 root, 모든 capability 제거, 메모리 256 MiB, CPU 1, PID 32, 로그 없음 등). `tools/qualify_extension_runtime.py`는 명시한 rootless Podman 환경에서만 이 프로필을 시험하는 실험실 도구다. 공개 CLI·레지스트리·실행 승인 시스템이 아니며, 시험 통과나 metadata가 공개 확장 실행을 켜지 않는다. 호스트에서 시험용 부하 fixture를 직접 실행하지 않는다.

## 구현하지 않은 것

- Node 제품의 Go 전환과 Go 기본 진입점
- 선택 모듈 바이너리 패키지, 설치기, 배포 대상과 지원 플랫폼 목록
- 사용자 확장의 실행(`run`), 실행 승인, 격리 runner, sandbox 지원 선언
- Go·Rust 경로의 성능 우위 근거
