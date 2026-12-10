# Go 심볼·import 추출의 tree-sitter 파일럿

Code 패키지의 정규식 추출을 tree-sitter tag query로 바꿀 가치가 있는지 Go 한 언어로 측정했다. [개선 백로그](../packages/code/IMPROVEMENT_OPPORTUNITIES.md#1-accuracy--language-adapters)는 새 파서를 오프라인 WASM이나 순수 JS로 번들하라고 정한다. 이 측정은 그 첫 후보의 정확도와 비용을 확인한다. 제품 코드와 의존성은 바꾸지 않았다. [요구사항](../.harness/reqs/tree-sitter-pilot.yaml)

## 결론: 지금은 채택하지 않고 나중에 다시 판단한다

저장소의 실제 Go 파일 166개(773,110바이트)에서 tree-sitter는 정규식보다 정의 45개와 import 60개를 더 찾았다. 정의 45개 중 26개는 정규식이 원래 다루지 않는 struct·interface 밖의 named type이다. 정규식이 잘못 만든 import는 1개였다. 대신 추출 단계의 CPU 시간이 24.7배 늘었다. 지금 Go adapter 전체 CPU의 약 4배를 더하는 비용이다.

정규식 오류 124건(누락 79, 오탐 1, 줄 번호 44) 중 123건은 별칭 import, 그룹 `type (...)`, 제네릭, `^\s*` 같은 패턴 단위의 문제다. 정규식을 고치는 쪽이 훨씬 싸게 같은 결과에 다가갈 수 있다(추정, 미측정). 문자열 안의 오탐 1건만 어휘 분석 없이 막기 어렵다.

후속으로 PR #57이 정규식 lane을 고쳤다. 별칭과 `_` import, 그룹 `type (...)`, 제네릭, 근거 줄 번호를 바로잡았고, import를 package 절과 첫 선언 사이에서만 읽게 해서 문자열 오탐도 막았다. 같은 166개 파일에서 import는 967개에서 1,026개로, 심볼은 1,130개에서 1,149개로 늘었다. 범위 밖 named type 26건은 그대로 두었다.

비교 모드 채택도 권하지 않는다. 이 파일럿이 이미 차이를 전수 분류했으므로 제품 안의 이중 실행이 새로 알려 줄 정보가 적다. 다음 중 하나가 생기면 다시 판단한다.

- 같은 parse tree를 쓰는 두 번째 소비자가 생길 때. 예를 들어 Python 이식(백로그 A2)이나 심볼 단위 테스트 연결(A4)이다. 그때는 parse 비용이 심볼·import 이상을 산다.
- [Go·Rust 전환 설계](go-rust-runtime-design.ko.md#12-미확인-사항과-다음-작업)가 Code 파서 경로를 정할 때. 지금 Node 전용 파서 의존성을 더하면 G4가 맞춰야 할 동등성 범위가 넓어진다.

## 측정 결과

| 항목 | 정규식 (`go-semantic-v0`@42) | tree-sitter tags | 차이 |
| --- | ---: | ---: | --- |
| 심볼 정의 (제품 식별자 `kind:name` 기준) | 1,121 | 1,166 (원본 tag 1,195) | +45, 오탐 0 |
| import | 963 | 1,022 | +60, −1 |
| import 근거 줄 번호 불일치 | | | 44 |
| parse 오류 파일 | | 0 / 166 | |

| 비용 (166개 파일, 측정 16회) | 값 |
| --- | --- |
| 추출 CPU 중앙값 [범위] | 정규식 9.8 ms [8.8, 11.4], tree-sitter 253.5 ms [241.6, 273.8], 정의 패턴만 켠 tree-sitter 239.0 ms [226.6, 245.8] |
| 같은 회차 CPU 비율 | 24.7배 [19.9, 27.3] (정의 패턴만), 26.9배 [22.5, 28.6] (tags.scm 전체) |
| 현재 Go adapter 전체 `process()` CPU | 59.2 ms [54.0, 67.5]. 추출을 바꾸면 약 288 ms로 4.9배(추정, 합산) |
| 파일별 wall 중앙값 / p95 | 정규식 26.8 / 222 µs, tree-sitter 986 / 3,923 µs |
| 첫 사용 비용 (새 프로세스 7회) | CPU 56.3 ms [48.9, 74.1], wall 161 ms [114, 249], RSS +29.9 MiB [23.3, 39.2] |
| 실행에 필요한 파일 | 584,372바이트 (`web-tree-sitter.js` 155,405, `web-tree-sitter.wasm` 210,688, `tree-sitter-go.wasm` 217,182, `tags.scm` 1,097) |
| npm 설치 크기 | `web-tree-sitter` 4,685,681바이트, `tree-sitter-go` 3,842,053바이트 |

tree-sitter 시간의 약 70%는 WASM parse다(정의 패턴만 켠 경우 wall 중앙값 parse 362.9 ms, query 155.8 ms). reference 패턴을 끈 query 조정은 CPU를 5.7%만 줄였다. 따라서 query를 더 다듬어도 비율은 크게 바뀌지 않는다. 1MB당 CPU는 tree-sitter 약 309 ms, 정규식 약 13 ms다(이 저장소 파일에서 선형 환산한 추정).

측정 호스트는 Apple M1 Max 10코어, macOS, Node 24.22.2다. 다른 세션의 Go 테스트 때문에 1분 load average가 151.0에서 176.7이었다. 그래서 프로세스 CPU 시간을 주 지표로 삼았고 wall 값은 참고로만 둔다. 매 회차 네 경로(정규식, tree-sitter, 정의 패턴만 켠 tree-sitter, adapter 전체)의 순서를 바꿨고 앞의 2회는 예열로 버렸다. 16회 모두 각 추출 경로의 출력 개수가 기준값과 같았다.

## 차이 분류

실제 파일 166개의 차이 150건을 모두 분류했다. 미분류는 0건이다.

| 분류 | 건수 | 예 |
| --- | ---: | --- |
| 정규식 누락: 별칭 import (`coreapp "…"`) | 58 | `runtime/go/cmd/Ariadne/checkout.go:16` |
| 정규식 누락: `_` import | 2 | `runtime/go/internal/memory/adapters/oauth/jose.go:10` |
| 정규식 누락: 그룹 `type (...)` 안의 struct·interface | 16 | `runtime/go/internal/memory/domain/toolschema/schema.go:24` |
| 정규식 누락: 제네릭 함수 `func must[T any](…)` | 3 | `runtime/go/internal/memory/adapters/httpapi/mcp_contracts_test.go:296` |
| 정규식 오탐: 문자열 이어 붙이기의 한 줄을 import로 읽음 | 1 | `runtime/go/internal/requirements/adapters/files/source_content_unix_test.go:138` |
| 정규식 줄 번호 오류: `^\s*`가 앞 빈 줄까지 먹어 import 근거가 빈 줄을 가리킴 | 44 | `runtime/go/cmd/check-architecture/main.go:7` (실제 8행) |
| 범위 차이: tags.scm은 struct·interface 밖의 named type도 정의로 냄 (`type Error string` 18, 함수형 5, map 2, slice 1) | 26 | `runtime/go/internal/code/adapters/computewire/protocol.go:24` |

정규식 오탐 1건은 제품 그래프에 `/bin/dd …` 이름의 외부 entity와 DEPENDS_ON 관계를 만든다. 실제 파일에서 주석·문자열 안의 `func`·`type` 정의 오탐은 없었다. 합성 입력에서는 주석과 raw string 안의 정의 4건을 정규식이 잡았다.

식별자만 겹치는 경우도 있다. tag 1,195개 중 44개는 같은 파일의 같은 `kind:name`을 공유한다(15개 키). 주로 테스트 fake가 같은 이름의 메서드를 여러 receiver에 둔 경우다. 정규식은 `dedupeSymbols`에서 하나로 합친다. tree-sitter로 바꿔도 같은 식별자로 합쳐지므로 그래프 차이는 없다.

tree-sitter 쪽에도 빠진 것이 있다. 공식 `tags.scm`은 import, `var`, `const`, package를 `@name`으로만 잡고 `@definition.*`이나 `@reference.*` 역할을 붙이지 않는다. 따라서 tag로 나오지 않는다. import는 이 측정에서 별도 query 한 줄(`(import_spec path: (_) @path) @import`)로 얻었다. `type A = B` 별칭은 tags.scm에 pattern이 없고 정규식도 잡지 않는다.

## 방법

- 언어: Go. Code 패키지 테스트·bench의 Go fixture는 5개뿐이고 모두 6줄 이하다. 실제 입력은 이 저장소의 추적 Go 파일 166개(24,812줄)를 썼다. Python은 fixture가 조금 더 많지만 실제 파일이 5개(2,094줄)라 근거가 약하다.
- 입력: 기준 커밋 `f1f69ccec42ec0764e6af7d01355c9487a780805`의 `git ls-files '*.go'` 전부, 제품 fixture 5개, 합성 경계 사례 1개. fixture 5개는 두 방식이 같은 결과를 냈다.
- 정규식 쪽: 수정하지 않은 `packages/code/src/infrastructure/extractors/multi-language-regex.ts`를 저장소 밖 임시 경로에서 `tsc --noCheck`로 빌드했다. 비교 대상인 비공개 함수 `extractSymbols`·`extractImports`만 빌드 산출물 끝에 export 한 줄을 붙여 노출했다. 두 함수의 출력 개수는 수정하지 않은 `GoSemanticAdapter`가 같은 파일에서 내는 symbol entity 1,121개, DEPENDS_ON 963개와 같았다.
- tree-sitter 쪽: `web-tree-sitter` 0.27.2와 `tree-sitter-go` 0.25.0(언어 ABI 15)을 썼다. `tree-sitter-go`가 배포하는 `tree-sitter-go.wasm`과 `queries/tags.scm`을 그대로 읽었다. 역할은 `definition.function`·`definition.method`를 `func`로, `definition.type`을 `type`으로 바꿨다. 이 대응은 현재 symbol entity 식별자를 유지하기 위한 것이다.
- 비교 단위: 정의는 파일별 `kind:name`과 줄, import는 specifier와 줄이다. 각 차이는 tree-sitter 구문 트리로 분류했다. 위치가 주석·문자열 안이면 오탐, 별칭·제네릭·그룹 선언이면 정규식 누락으로 본다.
- 대조군: 합성 입력의 기대 차이 17건이 정확히 나와야 한다. 실제 파일 하나에서 정의 하나를 지우고 import 줄 하나를 옮기면 차이 2건이 늘어야 한다. 둘 중 하나라도 어긋나면 비교 스크립트가 종료값 4로 실패한다. 미분류 차이가 있으면 종료값 3이다.

[tag 규약](https://tree-sitter.github.io/tree-sitter/4-code-navigation.html)은 `@definition.*`·`@reference.*` 역할과 `@name` 캡처를 정의하고, tag query 위치를 `queries/tags.scm`으로 정한다.

## 색인 버전과 저장 식별자

추출기를 바꾸고 adapter 버전을 올리면 기존 색인을 한 번 전부 다시 만든다. 스키마 변경은 필요 없다(추정, 이벤트 모양이 같다).

- 모든 정규식 adapter가 `MULTI_LANG_REGEX_ADAPTER_VERSION`(`multi-language-regex.ts:18`, 현재 `'42'`)을 공유한다. `extractorVersionFor`(`index-policy.ts:155`)가 전체 adapter의 `id-version`을 합쳐 `index_runs.extractor_version`에 남긴다.
- 이 값이 바뀌면 `computeIndexDelta`가 전체 재색인을 고르고(`index-delta.ts:53`), clean index 재사용도 거절한다(`sqlite/indexing.ts:463`).
- symbol entity 식별자는 `symbol:<언어>:<경로>#<symbolKind>:<이름>`이다(`index-policy.ts:348`). 따라서 tags.scm의 역할 이름(`function`, `method`, `type`)을 그대로 저장하면 모든 Go 심볼의 식별자가 바뀐다. 위의 `func`·`type` 대응을 쓰면 실제 파일의 기존 키 1,121개가 모두 그대로 남는다.
- `facts.entity_id`는 자유 문자열이다(`store.ts:483`). 사용자 fact가 Go symbol 식별자를 실제로 가리키는지는 확인하지 않았다.
- 파일 추가·삭제·이름 변경도 전체 재색인을 부른다(`index-delta.ts:60`). 그래서 파일당 parse 비용은 첫 색인 때만이 아니라 자주 다시 낸다.

## 실제 통합 PR에 들어갈 것

- `packages/code`에 `web-tree-sitter` 고정 버전과 lockfile 갱신. `tree-sitter-go`는 의존성으로 두거나 WASM·`tags.scm`·LICENSE를 해시와 함께 vendoring한다. 패키지에는 `install: node-gyp-build` 스크립트와 6개 플랫폼 native prebuild, C 소스가 있다.
- `GoSemanticAdapter`의 심볼·import 추출을 parse tree 기반으로 바꾸는 infrastructure 모듈. `Parser.init`은 비동기이므로 `start()`가 아닌 첫 `process()`에서 초기화하고, 파일마다 tree를 해제한다.
- 역할→`func`·`type` 대응, import query, `dedupeSymbols` 유지. struct·interface 밖 named type 26건을 넣을지는 별도 결정이다.
- adapter 버전 올림과 그에 따른 한 번의 전체 재색인 안내. `knownGaps`와 confidence 조정.
- 이 측정의 합성 입력을 회귀 fixture로 추가. 기존 fixture 5개는 결과가 같다.
- 패키지 산출물에 WASM 포함 여부를 `test:install-smoke`로 확인.

## 위험

- 비용: 추출 CPU가 약 25배다. 큰 Go 저장소에서는 전체 재색인마다 차이가 커진다.
- 문법 지연: 이 저장소의 `.tool-versions`는 Go 1.27.4이고 parse 오류는 0건이었다. 이후 Go 문법 변화에 grammar가 늦으면 오류 노드가 생긴다.
- 메모리: 첫 사용에 RSS가 약 30 MiB 늘었다. tree를 해제하지 않으면 WASM 메모리가 계속 커진다.
- 공급망: 두 패키지와 native 설치 스크립트가 늘어난다. Node 전용 의존성이 Go·Rust 전환에서 맞춰야 할 범위를 넓힌다.

## 미확인 사항

- `code index` 전체 시간에서 이 차이가 차지하는 비율. 전체 패키지 의존성을 설치하지 않아 측정하지 않았다.
- 다른 플랫폼과 다른 Go 저장소의 결과. darwin-arm64의 이 저장소만 측정했다.
- native tree-sitter binding의 속도. 백로그가 native binary를 배제하므로 측정하지 않았다.
- Python grammar의 `tags.scm`이 import를 tag로 내는지. 열어 보지 않았다.

## 재현 방법

스크립트와 원시 결과는 비공개 경로 `.harness/handoff/tree-sitter-pilot/evidence/`에 있고 Git에서 제외된다. 고정 버전과 integrity는 `deps/package-lock.json`과 `out/versions.json`에 있다. 저장소 루트에서 실행한다.

```sh
E=.harness/handoff/tree-sitter-pilot/evidence
T=$(mktemp -d /private/tmp/ariadne-tree-sitter-pilot.XXXXXX)
sh "$E/setup.sh" "$T" "$PWD"   # 고정 lockfile 설치와 정규식 추출기 빌드. exit 0
sh "$E/run.sh" "$T" "$PWD"     # 비교·벤치·첫 사용 7회. 각 단계 exit 0을 out/run.log에 남김
node "$E/adapter-crosscheck.mjs" "$T" "$PWD"   # adapter 출력 개수 대조. exit 0
rm -rf "$T"
```

`run.sh`는 `out/results.json`(파일별 차이), `out/summary.json`(분류 합계와 대조군), `out/bench.json`, `out/cold.jsonl`, `out/versions.json`을 쓴다.
