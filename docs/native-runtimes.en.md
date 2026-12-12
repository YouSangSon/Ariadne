# Experimental Go and Rust runtimes

[한국어](native-runtimes.md)

`runtime/go` and `runtime/rust` hold experimental native code. The Node product (`bin/Ariadne.mjs`) is the default entrypoint, and this code does not replace it. User-extension execution, sandbox support, installable packages and release targets are not provided. This document lists what exists and how to check it.

## Layout

| Location | Contents |
| --- | --- |
| `runtime/go` | Go module `ariadne/runtime`, with `internal/<context>/{domain,application,adapters}` per context and `internal/composition`. External dependencies: `github.com/mattn/go-sqlite3` (needs CGO), `golang.org/x/sys`, `golang.org/x/text` |
| `runtime/go/cmd/Ariadne` | The experimental CLI and the checkout Go launcher |
| `runtime/go/cmd/check-architecture` | Ownership, import direction and cycle checks for Go sources |
| `runtime/go/cmd/qualification-profile` | Prints the fixed Podman arguments as JSON. Never starts a container |
| `runtime/go/cmd/memory-conformance` | Dev tool that serves the Go memory server for the MCP conformance suite. Not a product entrypoint; tool calls reach a stub |
| `runtime/rust` | Extension worker crate `ariadne-extension-worker` (Wasmtime; accepts only import-free components) |
| `runtime/rust/crates/ariadne-compute` | Pure library that counts files changed together, plus a framed executable |
| `runtime/extensions/Containerfile` | Image for laboratory qualification tests |
| `contracts/` | Golden fixtures generated from the Node implementation. The Go and Rust code must produce the same results |

The Go code follows the same contexts and layers as the Node code. It imports only each context's public application packages and binds adapters across contexts only at composition points. The Rust compute library has no OS I/O and no worker dependency.

## Prerequisites

`.tool-versions` at the repository root sets the versions (Go 1.27.4, Rust 1.93.0, Node 24.22.2, Python 3.14.5); run `asdf install`. The Go SQLite adapter needs CGO and a C compiler. `go 1.27.4` in `go.mod` is a minimum, so set `GOTOOLCHAIN=local` and confirm the actual version when verifying.

Point caches and temporary paths at task-owned directories and remove them after the checks. Files in a dedicated `GOMODCACHE` are read-only, so run `go clean -modcache` before deleting the directory. Never delete global Go or Cargo caches or other work's data.

## Go native gate

Run from `runtime/go`:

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

The `native-contracts` job in `.github/workflows/native.yml` runs the same checks plus the Context file qualification (`tools/qualify_context_files.py`) and the memory MCP conformance check (`scripts/memory-mcp-conformance.mjs`). CI creates dedicated cache and temporary paths and cleans them on exit. CI results and local results are separate evidence.

When running FIFO tests in a rootless Podman Linux VM, put both `GOTMPDIR` and `TMPDIR` inside the container's own `/tmp`, because Go's `testing.TempDir` uses `GOTMPDIR`. Do not use a macOS bind mount as the test temporary directory.

## Rust gate

Run from the repository root. Point `CARGO_HOME` and `CARGO_TARGET_DIR` at task-owned paths, and limit parallelism with `CARGO_BUILD_JOBS=2` if needed.

```sh
cargo fmt --manifest-path runtime/rust/Cargo.toml --all -- --check
cargo test --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute
cargo clippy --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute --all-targets -- -D warnings
cargo test --locked --manifest-path runtime/rust/Cargo.toml
cargo test --locked --manifest-path runtime/rust/Cargo.toml --example qualification-os-probe
cargo clippy --locked --manifest-path runtime/rust/Cargo.toml --all-targets -- -D warnings
python3 -B tools/test_qualify_extension_runtime.py
```

The workspace's default member is the extension worker, so check the compute library separately with `-p ariadne-compute`. Worker protocol, resource limits and AST checks are described in the [Rust README](../runtime/rust/README.md).

## Go and Rust compute process comparison

The Go adapter calls the real Rust compute executable and compares results. Run from the repository root:

```sh
cargo build --locked --manifest-path runtime/rust/Cargo.toml -p ariadne-compute --bin ariadne-compute
export ARIADNE_COMPUTE_TEST_BINARY="$CARGO_TARGET_DIR/debug/ariadne-compute"
cd runtime/go
go test -count=1 -race -v ./internal/code/adapters/computeprocess
```

Without `ARIADNE_COMPUTE_TEST_BINARY` the actual integration test is skipped, and a pass then proves nothing about integration. The `compute-process` CI job builds both languages and runs it. The wire contract and process termination rules are in the [compute contract](../contracts/compute/v1/README.md). This path is not connected to the Node product's code analysis pipeline, public CLI or database writes, and no speedup is claimed.

## Experimental Go CLI

Run from `runtime/go`. The Node product's `Ariadne` command does not change.

```sh
go run ./cmd/Ariadne --help
go run ./cmd/Ariadne context --root /path/to/project --req my-task
go run ./cmd/Ariadne skills --root /path/to/project
go run ./cmd/Ariadne ontology --help
```

`context`, `skills` and `ontology inspect|search` are read-only and work relative to the caller's directory. On Darwin and Linux the ontology adapter reads through descriptors and rejects relative symlinks, non-regular files, protected paths, invalid UTF-8, NUL and files over 1 MiB. Other platforms fail. It assumes a trusted, stable workspace and is not an OS sandbox.

### Extension packages (never executed)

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

- `project` turns report input into derived JSON with a trusted built-in Go function.
- `inspect --package` checks fixed file names, sizes, regular-file status, the component header and the actual artifact SHA-256. It does not check WASM imports and exports or code safety, so it reports `runtimeQualified: false`.
- `environment` looks only at some metadata in a Podman info JSON you supply. Metadata that looks suitable is still not permission to run.
- `install`, `activate`, `disable` and `remove` manage a SQLite registry (`registry.sqlite`) and `artifacts/<digest>` under `.ariadne/private/extensions/`. Pass the digest and revision from one command's output to the next. `--workspace` defaults to the current directory.
- Exit codes: 0 for success, 1 for a failed operation, 2 for command or argument errors.
- Directories must be 0700 and the database and files owner-only 0600; existing paths are never chmod-ed. This is a POSIX owner and mode boundary; ACLs, hostile mounts, root and malicious writers under the same UID are out of scope.
- Activation selects an exact digest only. It grants no execution, data access or automatic execution permission. There is no `run` command.

To back up, stop every writer and copy the whole private directory together. No live backup command copies only the database file.

## Checkout Go launcher

On macOS and Linux you can build a Go executable that runs `setup`, `verify`, `eval compare` and `eval memory-ablation`. Prepare the project's Go and Node versions and a C compiler for CGO, then run from the checkout root:

```sh
build_dir="$(mktemp -d)"
asdf exec node scripts/build-go-checkout.mjs "$build_dir/Ariadne"
"$build_dir/Ariadne" setup --modules core,ontology
"$build_dir/Ariadne" verify --modules core,ontology
"$build_dir/Ariadne" eval compare --file evaluation/comparison-example.json
"$build_dir/Ariadne" eval memory-ablation --file evaluation/memory-ablation-example.json
```

- The build targets the host architecture of the running Go tool. It records the absolute paths of this checkout and of the running Node in the binary. Rebuild if either moves.
- `setup` and `verify` run `scripts/product.mjs` with the recorded checkout as the working directory. Module selection and the environment filtering of `verify` stay in the Node code.
- The two `eval` commands run the checkout's Node evaluators from the caller's directory. `--file` resolves from the caller's directory or from the project chosen with `--root`.
- Arguments, environment and standard streams pass through to Node unchanged. SIGINT and SIGTERM are forwarded to the direct Node child, and the launcher waits for it to exit. It returns the child's exit code on a normal exit, 128 plus the signal number when the child dies from a signal, and 2 when Node cannot start.
- A binary built with a plain `go build` has no checkout binding and does not support these four commands.

## Rust worker and laboratory tooling

The extension worker reads a JSON request frame and a raw WASM component frame on stdin and returns one response frame. WASI and native/AOT loading are not linked; only an import-free component with a single `project` export is accepted. Fuel, memory, table and stack limits apply, but they do not replace container memory, CPU and PID limits.

`runtime/go/internal/extensions/adapters/podman` builds a rootless Podman profile from fixed, unmodifiable arguments (no network, read-only root, all capabilities dropped, 256 MiB memory, 1 CPU, 32 PIDs, no logging and so on). `tools/qualify_extension_runtime.py` is laboratory tooling that tests this profile only in an explicitly named rootless Podman environment. It is not a public CLI, registry or execution-approval system, and neither a passing test nor metadata enables public extension execution. Never run the load test fixture directly on the host.

## Not implemented

- Moving the Node product to Go, or a Go default entrypoint
- Module binary packages, installers, release targets and a supported-platform list
- Running user extensions (`run`), execution approval, an isolated runner, or any sandbox support claim
- Evidence of a speed advantage for the Go or Rust paths
