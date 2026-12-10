# G4 외부 의존성 사전 조사

[Go + Rust 전환 설계](go-rust-runtime-design.ko.md#9-전환-순서와-되돌리기)의 G4는 Code 패키지의 조율과 저장을 Go로 옮기고, 대체할 수 없는 기능은 기존 경로에 남긴다. 이 문서는 G4 착수 전에 TypeScript 파싱과 SQLite 벡터 검색을 Go에서 대체할 경로가 있는지 판단한다. 코드 기준은 `9cedb13`이고 외부 자료는 2026-12-10~11에 열람했다. [요구사항](../.harness/reqs/g4-dependency-spike.yaml)

## 결론

두 의존성 모두 Go만으로 바로 바꿀 경로는 아직 없다. TypeScript는 Node 경계를 유지하는 경로만 검증되어 있다. sqlite-vec는 CGO를 유지하면 기존 파일을 그대로 쓰는 경로가 있지만, Go에서 실제로 열어 보지는 않았다.

| 의존성 | 권장 | 권장을 바꿀 조건 | 그때까지 G4가 Node에 남길 것 |
| --- | --- | --- | --- |
| TypeScript 구문 파싱 | 현재 `typescript` 5.9.3 추출기를 Node 프로세스로 두고 Go가 결과를 받는다 | TypeScript 7.x 정식 release가 JS 밖 client용 프로토콜과 이진 AST 형식을 문서화하거나 Go client를 낸다. 또는 Go 파서가 현재 추출기의 골든을 차이 0건으로 통과한다 | `multi-language-regex.ts`의 TS/JS 심볼, import, 관계 추출 |
| SQLite 벡터 검색 | runtime/go가 이미 쓰는 `mattn/go-sqlite3` v1.14.53에 Node와 같은 sqlite-vec 0.1.9 loadable 확장을 적재한다 | CGO 없는 배포가 필수가 된다. sqlite-vec 안정 release가 저장 형식을 바꾼다. Go 바인딩이 0.1.9 이상을 정식 release로 낸다 | 아래 호환 검사가 통과하기 전의 `vec_facts_*` 쓰기, ANN 조회, `reindex-vec` |

## TypeScript 파서

### 제품 코드는 구문 API만 쓴다

설계 문서는 이 차단 요소를 "TS semantic parser"라고 부르지만 제품 코드는 type checker를 쓰지 않는다. `typescript`를 import하는 제품 파일은 `packages/code/src/infrastructure/extractors/multi-language-regex.ts` 하나다.

| API | 사용 위치와 횟수 | 용도 |
| --- | --- | --- |
| `ts.createSourceFile` | 12곳. 1725, 1824, 2032, 2053, 2107, 2179, 2591, 2630, 2892, 3021, 3160, 3214행. 모두 `ScriptTarget.Latest`, `setParentNodes` true | 파일 하나를 AST로 파싱 |
| `ts.ScriptKind.TS`, `TSX`, `JS`, `JSX` | `scriptKindFor` 1곳 | 확장자별 파싱 모드 |
| `ts.forEachChild` | 24회 | AST 순회 |
| `ts.is*` 타입 가드 | 59종, 217회 | 노드 종류 판별 |
| `ts.SyntaxKind` | 키워드와 토큰 13종 | modifier와 heritage 판별 |
| `ts.NodeFlags.Const`, `Let` | 3회 | 변수 선언 종류 |
| `node.getStart(sourceFile)`, `node.getEnd()` | 각 3회 | 근거 위치 범위 |
| 노드 속성 `.text`, `.kind`, `.flags`, `.modifiers` | 여러 곳 | 이름과 종류 읽기 |
| `createProgram`, `getTypeChecker`, language service, `transpileModule` | 0회 | 사용하지 않음 |

`packages/code/tests/architecture-boundaries.test.ts`는 `createProgram`, `readConfigFile`, `parseJsonConfigFileContent`를 쓴다. 패키지 자체 테스트이므로 G4 이식 대상이 아니다. 개수는 `packages/code`에서 다음 명령으로 다시 센다.

```sh
f=src/infrastructure/extractors/multi-language-regex.ts
grep -n 'ts\.createSourceFile' "$f"
grep -oE '\bts\.[A-Za-z_]+(\.[A-Za-z_]+)?' "$f" | sort | uniq -c | sort -rn
grep -nE 'createProgram|getTypeChecker|createLanguageService|transpileModule' "$f"
```

### TypeScript 7.x로 대체할 수 있는가

| 필요한 기능 | 5.9.3 현재, 6.0 `@typescript/typescript6` 6.0.2 | 7.0 `typescript` 7.0.2 | 7.1 RC `7.1.1-rc` | Go 프로세스의 호출 경로 |
| --- | --- | --- | --- | --- |
| 소스 텍스트 하나를 AST로 파싱 | `ts.createSourceFile` | API 없음 | API 서버 메서드 `createSourceFile`. project가 필요 없고 결과는 base64 이진 AST | 5.9와 6.0은 Node 프로세스를 거친다. 7.1은 Go가 `tsc --api`를 실행하고 MessagePack 프로토콜과 이진 AST 해독을 직접 구현해야 한다 |
| AST 순회 | `ts.forEachChild` | 없음 | JS client의 `visitEachChild` 등. `forEachChild` export는 미확인 | JS client 기능이므로 Go는 해독한 AST 위에 다시 만든다 |
| 노드 판별과 열거형 | `ts.is*`, `ts.SyntaxKind` | 없음 | `typescript/ast/is`, `typescript/ast` | 위와 같다 |
| 노드 위치 | `getStart`, `getEnd` | 없음 | 미확인 | 미확인 |
| Program과 TypeChecker | 있음, 사용 안 함 | 없음 | 메서드별 호출. `getTypeAtLocation` 등 | 사용하지 않으므로 판단에서 뺀다 |
| 컴파일러 Go 패키지 import | 해당 없음 | 불가 | 불가 | 컴파일러 Go 코드는 `internal/` 아래에 있고 Go는 다른 저장소의 `internal` import를 막는다 |

7.0 발표(2026-07-08)는 7.0에 API가 없고 7.1이 "new (and different)" API를 낸다고 밝힌다. 6.0 API가 필요한 도구에는 `@typescript/typescript6`를 안내한다. 7.1 RC 발표(2026-12-04)는 JS와 TS client인 `typescript/sync`, `typescript/async`만 보여 주고 다른 언어용 프로토콜은 다루지 않는다.

`microsoft/TypeScript` main의 client 구현을 보면 JS client가 native 실행 파일을 `--api` 인자로 실행한다. POSIX에서는 stdin과 stdout으로 `[MessageType, method, payload]` MessagePack 튜플을 주고받는다. 메서드 정의는 "DO NOT EDIT" 생성 파일인 `proto.generated.ts`에 있다. 이 구조는 RC 태그가 아니라 main에서 읽었다.

npm의 `typescript` latest는 API가 없는 7.0.2다. 현재 범위 `^5.9.3`을 7로 올리면 추출기가 동작하지 않는다.

| 선택지 | 판단 |
| --- | --- |
| A. 현재 추출기를 Node 프로세스로 두고 Go가 호출 | 권장. 같은 코드라 결과가 같다. Node 런타임은 남는다 |
| B. Go가 7.1 API 서버를 직접 호출 | 보류. RC이고, 프로토콜과 이진 AST 형식은 문서 없는 생성 코드다. 7.x AST가 5.9와 같은 노드를 내는지도 검증하지 않았다 |
| C. 컴파일러 Go 패키지 import | 불가 |
| D. `@typescript/typescript6` 6.0.2로 교체 | Node 안의 버전 선택이라 Go 문제를 풀지 않는다. 5.9와의 차이는 미검증 |

## SQLite 벡터 검색

### 현재 사용 방식과 파일 형식

Code는 `node:sqlite`의 `DatabaseSync`를 `allowExtension: true`로 열고 npm `sqlite-vec` 0.1.9의 `load()`로 확장을 적재한다(`packages/code/src/infrastructure/sqlite/store.ts`). 로컬 Node 24.22.2에 내장된 SQLite는 3.53.4다.

정본 vector는 일반 테이블 `fact_embeddings(fact_id, model, vector BLOB, dim, created_at)`에 int8로 들어 있다. 모델별 `vec_facts_<model>`은 `vec0(fact_id TEXT PRIMARY KEY, embedding int8[dim])` 가상 테이블이다. 처음 쓸 때 만들고 `fact_embeddings`와 함께 쓴다(D-018). 조회는 `embedding MATCH vec_int8(?) AND k = ?`다. 확장을 적재하지 못하면 쓰기는 vec0을 건너뛰고 조회는 JS int8 전수 비교로 돌아간다. `reindex-vec`는 `fact_embeddings`에서 vec0 테이블을 다시 채운다.

따라서 기존 `.parallax/impact.db`의 정본 데이터는 확장 없이 읽힌다. vec0 테이블은 `vec0` 모듈이 등록된 연결에서만 조회되고, 그 형식은 sqlite-vec 버전이 정한다.

### Go 선택지

| 선택지 | 최신 버전과 날짜 | CGO | 기존 vec0 테이블 |
| --- | --- | --- | --- |
| 1. `mattn/go-sqlite3` + sqlite-vec loadable 확장 | mattn v1.14.53, 2026-11-05, runtime/go와 같음. sqlite-vec v0.1.9, 2026-03-31, 최신 안정 | 필요. runtime/go는 이미 CGO를 쓴다 | Node와 같은 0.1.9 확장이므로 그대로 읽힐 것으로 추론. 실행 미확인 |
| 2. `mattn` + `sqlite-vec-go-bindings/cgo` | v0.1.6, 2024-11-20, 내장 sqlite-vec v0.1.6. 그 뒤로는 v0.1.7-alpha.2(2025-01-10)뿐 | 필요 | 0.1.9가 만든 테이블을 0.1.6이 읽는지 미확인. sqlite-vec는 pre-v1 breaking change를 경고한다 |
| 3. `ncruces/go-sqlite3` + 자체 `vec1` | v0.39.0, 2026-12-09 | 불필요, wasm2go | 못 읽는다. `vec1`은 다른 모듈이라 `USING vec0` 테이블을 열지 못한다(추론). vec1 재색인과 D-018 변경이 필요 |
| 4. `ncruces` + `sqlite-vec-go-bindings/ncruces` | 바인딩 v0.1.6이 ncruces v0.17.1을 고정. 현재 ncruces의 `embed`는 "no longer needed" 빈 패키지 | 불필요 | 현재 ncruces와 동작하지 않을 것으로 추론. 미확인 |
| 5. 확장 없이 아무 드라이버 + Go int8 전수 비교 | 해당 없음 | 드라이버에 따라 | `fact_embeddings`를 그대로 읽는다. ANN이 없고 Node의 현재 fallback과 같은 방식이다. 순위 동등성은 미검증 |

mattn은 `SQLiteDriver.Extensions`나 `(*SQLiteConn).LoadExtension`으로 확장을 적재한다. `sqlite_omit_load_extension` build tag를 쓰면 이 기능이 빠지는데, 저장소 빌드 스크립트와 workflow는 이 tag를 쓰지 않는다. mattn에 내장된 SQLite는 3.54.1이다.

### 권장과 채택 조건

1번을 권장한다. 새 Go 의존성이 없고 D-018 스키마와 기존 파일을 바꾸지 않는 유일한 경로다. 대가는 플랫폼별 vec0 바이너리를 배포물에 넣는 일이다. 현재 lockfile은 darwin-arm64, darwin-x64, linux-arm64, linux-x64, windows-x64 다섯 플랫폼 패키지를 고정한다.

채택 전에 두 방향을 비교한다. Node 0.1.9가 만든 vec0 DB를 Go가 열어 같은 질의에 같은 `fact_id`와 거리를 내는지 확인하고, Go가 쓴 vec0 테이블을 Node가 같은 결과로 읽는지 확인한다. SQLite 3.53.4와 3.54.1의 차이도 이 검사에서 함께 본다.

Go가 `fact_embeddings`에 쓰면서 vec0을 갱신하지 않으면 `vec_facts_*`가 낡는다. Go writer는 확장을 적재해 두 테이블을 함께 쓰고, 적재에 실패하면 `reindex-vec`를 요구해야 한다. 이 검사가 통과하기 전까지 vec0 쓰기와 ANN 조회는 Node owner에 둔다.

CGO 없는 배포가 필수가 되면 3번이나 5번으로 바꾼다. 정본 `fact_embeddings`가 있어 재색인으로 데이터를 잃지는 않는다. 다만 저장 형식이 바뀌므로 설계 §9의 rollback 조건을 따른다.

## 미확인 사항

- Go에서 vec0 DB를 실제로 연 실행은 없다. 이 worktree에는 `packages/code/node_modules`가 없고 Go 바인딩도 module cache에 없다. 다운로드가 필요한 실험은 이번 범위에서 뺐다.
- sqlite.org의 vec1 문서는 열리지 않았다. vec1의 요소 타입과 거리 함수는 확인하지 못했다.
- 7.1 RC 태그의 API가 main과 같은지, 이진 AST 형식, 노드 위치 API, 7.x와 5.9 AST의 차이를 확인하지 못했다.
- 실험 단계인 `typescript/wasm`의 `tsc.wasm`을 Go 안에서 실행할 수 있는지 확인하지 않았다.
- sqlite-vec README가 안내하는 `github.com/asg017/sqlite-vec/bindings/go`는 Go proxy에서 404였다.
- sqlite-vec 0.1.10 alpha의 저장 형식 변화와 각 선택지의 라이선스는 검토하지 않았다.

## 출처

TypeScript

- [Announcing TypeScript 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/), 2026-07-08
- [Announcing TypeScript 7.1 RC](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-rc/), 2026-12-04
- [npm `typescript` dist-tags](https://registry.npmjs.org/-/package/typescript/dist-tags), latest 7.0.2, rc 7.1.1-rc
- [npm `@typescript/typescript6` dist-tags](https://registry.npmjs.org/-/package/@typescript/typescript6/dist-tags), latest 6.0.2
- [microsoft/typescript-go](https://github.com/microsoft/typescript-go), 2026-09-01 archive, API "not ready"
- [microsoft/TypeScript `tsc/`](https://github.com/microsoft/TypeScript/tree/main/tsc), `internal/`과 `cmd/tsc`
- [API client 소스 `packages/typescript/src/api`](https://github.com/microsoft/TypeScript/tree/main/packages/typescript/src/api): [`options.ts`](https://raw.githubusercontent.com/microsoft/TypeScript/main/packages/typescript/src/api/options.ts), [`syncChannel.ts`](https://raw.githubusercontent.com/microsoft/TypeScript/main/packages/typescript/src/api/syncChannel.ts), [`proto.generated.ts`](https://raw.githubusercontent.com/microsoft/TypeScript/main/packages/typescript/src/api/proto.generated.ts)
- [AST 순회 `visitor.ts`](https://raw.githubusercontent.com/microsoft/TypeScript/main/packages/typescript/src/ast/visitor.ts)
- [Go 1.4 internal packages](https://go.dev/doc/go1.4#internalpackages)

SQLite

- [sqlite-vec releases](https://github.com/asg017/sqlite-vec/releases), v0.1.9 Latest
- [sqlite-vec README](https://github.com/asg017/sqlite-vec)
- [sqlite-vec-go-bindings](https://github.com/asg017/sqlite-vec-go-bindings), [Go proxy latest](https://proxy.golang.org/github.com/asg017/sqlite-vec-go-bindings/@latest) v0.1.6, [v0.1.6 `cgo/sqlite-vec.h`](https://raw.githubusercontent.com/asg017/sqlite-vec-go-bindings/v0.1.6/cgo/sqlite-vec.h), [v0.1.6 `go.mod`](https://raw.githubusercontent.com/asg017/sqlite-vec-go-bindings/v0.1.6/go.mod)
- [ncruces/go-sqlite3](https://github.com/ncruces/go-sqlite3), [Go proxy latest](https://proxy.golang.org/github.com/ncruces/go-sqlite3/@latest) v0.39.0, [`ext/README.md`](https://github.com/ncruces/go-sqlite3/blob/main/ext/README.md), [`ext/vec1/vec1.go`](https://raw.githubusercontent.com/ncruces/go-sqlite3/main/ext/vec1/vec1.go), [`embed/embed.go`](https://raw.githubusercontent.com/ncruces/go-sqlite3/main/embed/embed.go)
- [mattn/go-sqlite3 Go proxy latest](https://proxy.golang.org/github.com/mattn/go-sqlite3/@latest) v1.14.53. 확장 적재 API는 로컬 module cache의 v1.14.53 소스에서 확인했다
