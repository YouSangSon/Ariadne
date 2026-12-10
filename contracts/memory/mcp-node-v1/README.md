# Memory MCP Node 기준 계약

기존 Node Memory 서버의 `/mcp`가 인증 gate 뒤에서 하는 일을 고정한다. 범위는 도구 24개의 입력 스키마, `tools/list`, 입력 검증 오류 형식, JSON-RPC 처리, stateless Streamable HTTP 응답이다. Node는 요청마다 새 `McpServer`와 `sessionIdGenerator` 없는 `StreamableHTTPServerTransport`를 만든다(MCP SDK 1.32.1, zod 4.6.7). Go 이식은 같은 요청에 같은 상태 코드, 기록 헤더, JSON-RPC 응답, 도구 실행기 입력을 내야 한다. 차이는 아래 "알려진 차이"에 적은 것뿐이다.

Go 구현의 위치는 다음과 같다.

| 위치 | 맡는 일 |
| --- | --- |
| `runtime/go/internal/memory/domain/toolschema` | 도구 카탈로그와 zod 검증 의미(오류 순서·문구·출력 값). 오류는 앞 100개만 보관하고 나머지는 센다 |
| `runtime/go/internal/memory/application` `ToolCaller` | 입력 스키마 → scope·조직 검사 → `ToolExecutor` 포트 |
| `runtime/go/internal/memory/adapters/httpapi` `NewMCPHandler` | JSON-RPC, SSE 응답, JSON Schema 표현 |

## 실행

Node **24.22.2**에서 `packages/memory`의 고정 의존성을 설치한 뒤 실행한다. 생성기는 실제 `createOperatorServer`를 `127.0.0.1`의 임시 포트에 띄우고 raw socket으로 요청을 보낸다. 도구 registry는 받은 도구 이름과 입력을 기록하고 `stub_results`를 돌려주는 stub이다. 외부 호출은 없다.

```sh
(cd packages/memory && npx --no-install tsx scripts/mcp-contract-goldens.ts --check)
(cd runtime/go && go test -race ./internal/memory/...)
```

`npm run verify`와 CI의 Verify job도 Memory vitest `tests/scripts/node-contract-goldens.test.ts`로 같은 `--check`를 실행한다. 출처 정보에 `packages/memory/package-lock.json`의 SHA-256이 들어가므로 lockfile만 바꿔도 check가 실패한다. 이때는 check 출력의 차이가 그 해시 한 줄뿐인지 확인한 뒤 `--write`로 갱신한다.

가짜 비밀 값은 원문 그대로 커밋하지 않는다. 다른 테스트가 문자열을 이어 붙여 만드는 것처럼, `cases.json`에서는 값 안의 문자 하나를 JSON escape(예: `\u005f`)로 쓴다. 디코딩한 값은 같다.

옵션을 생략하거나 `--check`를 주면 파일을 쓰지 않는다. 원본 계약 변경을 검토했을 때만 `--write`로 `expected.json`을 갱신한다. 생성기는 `MEMORY_`, `MCP_`, `LEGACY_`, `RATE_LIMIT`로 시작하는 환경변수를 지운 뒤 서버를 불러온다. SSE 응답은 연결을 닫지 않으므로 생성기는 `content-length`나 chunked 종료 표시에서 응답을 끝낸다. 열린 GET stream은 `stream_ms` 뒤에 끊는다.

## 파일

| 파일 | 의미 |
| --- | --- |
| `cases.json` | `scenarios`: 서버 설정(정적 토큰, OAuth 검증 결과 stub, 보호 자원 환경변수)과 요청 목록. `accept`·`content_type`은 생략하면 기본값이고 `null`이면 헤더를 보내지 않는다. 헤더 값은 latin1로 보낸다. `schema_calls`: 도구 이름과 `arguments` JSON 원문. `stub_results`: 도구별 응답 |
| `expected.json` | 원본 SHA-256 manifest와 Node 응답. 요청마다 상태 코드, 기록 헤더(`content-type`, `cache-control`, `x-accel-buffering`, `allow`, `www-authenticate`, `mcp-session-id`), 본문(SSE면 event 목록), registry 호출을 기록한다. `schema_calls`는 도구 오류 문구, 실행기 입력, 또는 JSON-RPC 오류다 |

## 고정하는 동작

- POST 순서: 본문 읽기 → `Accept` → `Content-Type` → 빈 본문 → 배치 크기 → 메시지 스키마 → 초기화 배치 → `MCP-Protocol-Version` → 응답.
  - 본문은 1,000,000바이트까지 받고 넘으면 413이다. 잘못된 JSON, 공백뿐인 본문, BOM으로 시작하는 본문은 헤더 검사보다 먼저 400 `-32000 invalid JSON body`다. 빈 본문은 헤더 검사 뒤 400 `-32700 Parse error: Invalid JSON`이다.
  - `Accept`는 여러 헤더를 `, `로 이은 값에 `application/json`과 `text/event-stream`이 대소문자 그대로 들어 있어야 한다(406).
  - `Content-Type`은 `content-type` 패키지가 읽은 media type이 `application/json`이어야 한다. 그 파서가 실패하면 첫 `;` 앞을 trim해 비교하고, 쉼표가 있으면 거절한다(415).
  - 배치는 100개까지다(400 `-32600`). 메시지는 strict JSON-RPC 요청·알림·결과·오류다. `id`는 문자열이나 안전한 정수, `params`는 객체, `_meta`는 SDK `RequestMetaSchema`다. 하나라도 틀리면 400 `-32700 Parse error: Invalid JSON-RPC message`다.
  - 유효한 `initialize`가 다른 메시지와 함께 오면 400 `-32600`이다. `id` 없이 보낸 `initialize`도 초기화로 센다. 초기화가 없는 본문은 지원하지 않는 `MCP-Protocol-Version`이면 400이다. 헤더가 두 번 오면 `, `로 이은 값으로 비교한다.
  - 요청이 없으면(알림·클라이언트 응답·빈 배치) 202와 빈 본문이다. 요청이 있으면 200 `text/event-stream`이고 응답마다 `event: message` 하나다.
- 요청 처리 순서: 모르는 메서드(`-32601`) → `params.task` 요청(`-32603 Server does not support task creation (required for <method>)`) → SDK 요청 스키마(`-32603`, 메시지는 zod issue 배열의 `JSON.stringify(issues, null, 2)`) → handler.
- `initialize`: 지원 버전은 그대로, 모르는 버전은 `2025-11-25`로 답한다. `serverInfo`는 `developer-memory-os` `0.1.0`이다.
- `tools/list`: 도구 24개를 Node 순서로 낸다. 입력은 zod `toJSONSchema` draft-07 `io: "input"`, 출력은 `io: "output"`이다. `execution.taskSupport`는 `forbidden`이다. `cursor`는 무시한다.
- `tools/call`: 모든 실패는 `isError: true` 도구 결과다.
  - 모르는 도구는 `MCP error -32602: Tool <name> not found`다.
  - 입력은 `z.object(shape)`로 검증한다. 모르는 키는 지우고, 오류는 `MCP error -32602: Input validation error: Invalid arguments for tool <name>: ` 뒤에 `<message> at <path>`를 줄바꿈으로 잇는다. REST의 교차 필드 검사는 MCP 경로에 없다.
  - 스키마를 통과한 뒤 scope와 조직을 검사한다. scope가 모자라면 `insufficient_scope`와 필요한 scope를 담은 `WWW-Authenticate`다. 배치에서는 마지막 거절이 헤더를 정한다. 바인딩과 다른 조직은 `organizationId mismatch: token is bound to a different organization`이고, 바인딩된 조직은 입력의 `organizationId`가 된다.
  - `list_workspace_roots`, `add_memory_interactive`, `classify_memory_candidate`는 같은 검사 뒤 클라이언트 기능이 없다는 결과를 낸다. stateless HTTP는 클라이언트 기능을 알 수 없다.
  - 성공 결과는 `content[0].text`에 `JSON.stringify(result, null, 2)`, `structuredContent`에 결과 객체다.
- 같은 `id`를 다시 쓴 배치: 서로 다른 `id`가 모두 답을 받으면 stream이 닫힌다. 그 뒤의 요청은 실행되지만 답은 나가지 않는다.
- GET: `Accept`에 `text/event-stream`이 없으면 406이다. 프로토콜 헤더를 검사한 뒤 200 SSE stream을 열어 둔다. 서버는 이 stream으로 메시지를 보내지 않고 15초마다 keep-alive 주석만 보낸다. DELETE는 프로토콜 헤더 검사 뒤 200과 빈 본문이다.

## 알려진 차이

Go 테스트(`mcp_contracts_test.go`의 `goContract`)는 처음 두 차이만 골든에 적용하고 나머지는 그대로 비교한다.

- Go는 도구만 광고한다. `initialize`의 `capabilities`에 `resources`와 `prompts`가 없고, `resources/*`와 `prompts/*`는 `-32601 Method not found`다.
- 배치 실행: Node는 배치의 요청을 동시에 처리하고 handler가 끝난 순서로 답한다. Go는 요청 순서대로 하나씩 처리하고 그 순서로 답한다. JSON-RPC 배치는 순서를 보장하지 않으므로 테스트는 `id` 순으로 비교한다. 같은 `id`를 다시 쓴 배치의 결과도 Node에서는 완료 시점에 따라 달라질 수 있다.
- 요청 스키마: Go는 서버가 읽는 `params` 멤버만 검사한다. `initialize`의 `protocolVersion`·`capabilities`·`clientInfo`(`name`·`version`·문자열 메타데이터), `tools/list`의 `cursor`, `tools/call`의 `task`·`name`·`arguments`다. `capabilities` 안쪽 멤버와 `clientInfo.icons`가 잘못되어도 Node는 `-32603`, Go는 정상 응답이다. 같은 이유로 Node는 그런 `initialize`를 초기화로 세지 않지만 Go는 센다. 다른 메시지와 함께 오면 Node는 각각 답하고 Go는 400 `-32600`이다. 단독 요청에 지원하지 않는 `MCP-Protocol-Version`이 붙으면 Node는 400이고 Go는 응답한다.
- GET·DELETE의 프로토콜 헤더 오류 문구: 두 번째 `MCP-Protocol-Version` 값이 비어 있으면 Node의 GET과 DELETE는 이어 붙인 값의 양끝 공백을 지워 `2025-06-18,`으로 보고한다. Node의 POST와 Go는 `2025-06-18, `로 보고한다. 상태 코드는 모두 400이다.
- 출력 스키마: Go는 `tools/list`에 출력 스키마를 내지만 실행기 결과를 그 스키마로 검증하지 않는다. 결과가 JSON 객체가 아니면 Go는 `internal server error` 도구 오류를 낸다. Node는 출력 검증 오류 문구를 낸다.
- 아주 큰 입력 오류 목록: Node는 오류를 모두 잇다가 10만~12만 개를 넘으면 V8 호출 스택 한도에 걸려 `Maximum call stack size exceeded`를 도구 오류로 낸다. 정확한 한도는 V8 스택 크기에 따라 달라진다. 5,000단계 이상 중첩된 배열 입력에서도 Node는 같은 문구를 낸다. Go는 두 경우 모두 앞 100줄을 Node와 같은 형식으로 내고, 오류가 더 있으면 `... and N more issues` 한 줄을 붙인다. N은 100을 뺀 나머지 오류 수다. 오류가 100개 이하면 문구가 Node와 같다. 골든의 입력 오류는 많아야 11개다. 둘 다 `isError: true`다.
  - `toolschema.Parse`도 앞 100개만 보관하고 나머지는 센다. zod의 abort·halt 판단은 보관하지 않은 오류까지 반영한다.
  - 한 줄의 길이는 제한하지 않는다. 엄격한 객체의 `Unrecognized keys` 줄은 받은 키 이름을 모두 담는다. 1 MB 본문으로 만든 이 응답은 1,092,051바이트였다.
  - 측정: 1 MB `tools/call tag_memory`(숫자 태그 499,943개)를 상한 전후 binary로 5회씩 번갈아 보냈다(darwin/arm64 10코어, 부하 평균 45~47). 응답은 32,385,375바이트에서 6,308바이트가 되었다. 요청 하나의 할당량은 627.0 MB에서 105.9 MB가 되었다. heap 최고치 표본의 중앙값은 197 MB에서 44 MB, 16개 동시 요청에서는 3,422 MB에서 828 MB가 되었다. 남은 메모리는 대부분 1 MB 본문의 JSON 값 트리와 항목마다 생겼다 버려지는 오류 값이다.
  - 숫자 태그는 최악 입력이 아니다. 독립 검토에서 같은 1 MB 본문으로 단일 요청 heap 최고치를 다시 쟀다. 숫자 태그는 47 MB, 태그를 `{}`로 채우면 74 MB, `unarchive_memory`의 `archiveIds`를 `{}`로 채우면 79 MB였다. 응답은 6,308바이트와 6,914바이트로 상한 안에 있었다. 16개 동시 요청은 이 입력들로 재지 않았다.
  - 상한은 응답 크기와 보관 오류 수만 묶는다. 길이 검사는 `length` 멤버를 JavaScript처럼 숫자로 바꾸고, 중첩 배열은 쉼표로 이은 문자열 하나가 된다. 예전 Go 코드는 이 문자열을 단계마다 다시 복사했다. 그래서 124,000단계 중첩된 996,039바이트 `add_memory` 입력 하나에 `toolschema.Parse`가 CPU 19.8초(5회 중앙값)를 쓰고 155.8 GB를 할당했다. 지금은 단계마다 복사하지 않고 버퍼 하나에 이어 써서 같은 입력에 CPU 0.035초(5회 중앙값), 할당 5.2 MB를 쓴다. 재귀 한 단계는 darwin/arm64에서 스택 80바이트를 써서, 498,001단계 `[[[…]]]` 입력에서도 goroutine 스택은 67.1 MB만 는다. `"0o…"` 문자열은 `big.Int`가 8진수를 이차 시간으로 읽어 990,000자리 `inspect_memory_impact` 입력 하나에 CPU 4.4초(5회 중앙값)와 할당 7.0 GB를 썼는데, 지금은 유효 자리가 342개를 넘으면 바로 `Infinity`로 정해 1.4 ms를 쓴다. 오류와 출력은 바뀌지 않았다. 깊이 상한은 두지 않는다.
- 예상하지 못한 실행기 오류: Node는 오류 메시지를 도구 결과에 그대로 싣는다. Go는 `internal server error`를 싣고 서버 로그에 남긴다. 사용자에게 보일 메시지는 `application.ToolError`로 보낸다.
- 짝 없는 UTF-16 surrogate: JavaScript 문자열은 그대로 두고 `JSON.stringify`가 escape한다. Go `jsvalue`는 파싱할 때 U+FFFD로 바꾼다. 그런 입력은 길이·비밀 검사와 출력 문자열이 다를 수 있다.
- `Object.prototype` 이름의 도구(`constructor`, `toString` 등): Node는 도구를 일반 객체에서 찾으므로 `Tool <name> disabled`, Go는 `Tool <name> not found`다. 둘 다 도구 오류다. 이 동작은 SDK 코드로 확인했고 골든에는 없다.

## 조립

`runtime/go/internal/memory/composition`의 `Listen`이 아래처럼 조립한다. 진입점이 하는 일과 Node와 다른 점은 `http-node-v1` README의 "진입점"에 있다.

- `NewMCPHandler`는 `NewHandler`의 `Options.MCP`로 넣는다. `NewHandler`는 `Options.MCP` 없이 `/mcp`를 받으면 panic한다. gate는 인증 결과를 context에 넣고 MCP handler는 `PrincipalFromContext`로 읽는다. 인증이 꺼진 서버의 결과는 nil principal이다. gate를 거치지 않은 요청은 도구를 실행하지 않고 500으로 거절한다.
- `ToolCaller`는 REST `Options.Execute`, `Options.Resource`와 같은 실행기와 보호 자원을 받는다. 그래야 `insufficient_scope` 헤더가 gate의 401 헤더와 같은 보호 자원을 가리킨다.
- adapter의 GET stream은 Node처럼 클라이언트가 끊을 때까지 열려 있고, keep-alive마다 쓰기 기한을 새로 잡는다. stream이 끝날 때 net/http가 쓰는 마지막 chunk에도 쓰기 기한을 새로 잡는다. 수명 상한, 동시 stream 수, 종료 때 stream 끊기는 `Options.Limiter`가 맡는다.
- rate limit, MCP resource와 prompt는 옮기지 않았다.
