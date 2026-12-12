# Memory HTTP 인증 gate Node 기준 계약

기존 Node Memory HTTP 서버가 요청을 도구 실행기에 넘기기 전에 하는 인증·조직·scope 검사와 응답 형식을 고정한다. Go 이식은 같은 요청에 같은 상태 코드, `Content-Type`, `WWW-Authenticate`, 본문, 실행기 입력을 내야 한다. Go 구현은 `runtime/go/internal/memory/adapters/httpapi`에 있다. 이 fixture는 도구 실행, 저장소 수준 조직 격리, MCP 프로토콜 처리, rate limit의 근거가 아니다. MCP 프로토콜 처리는 `mcp-node-v1`이 고정한다.

## 실행

Node **24.22.2**에서 `packages/memory`의 고정 의존성을 설치한 뒤 실행한다. 생성기는 실제 `createOperatorServer`를 `127.0.0.1`의 임시 포트에 띄우고 raw socket으로 요청을 보낸다. 도구 registry는 받은 도구 이름, `organizationId`, `dryRun`, 그리고 대소문자를 무시하면 이 둘과 같은 입력 키 목록(`gate_keys`)을 돌려주는 stub이다. 외부 호출은 없다.

```sh
(cd packages/memory && npx --no-install tsx scripts/http-contract-goldens.ts --check)
(cd runtime/go && go test -race ./internal/memory/...)
```

`npm run verify`와 CI의 Verify job도 Memory vitest `tests/scripts/node-contract-goldens.test.ts`로 같은 `--check`를 실행한다. 출처 정보에 `packages/memory/package-lock.json`의 SHA-256이 들어가므로 lockfile만 바꿔도 check가 실패한다. 이때는 check 출력의 차이가 그 해시 한 줄뿐인지 확인한 뒤 `--write`로 갱신한다.

옵션을 생략하거나 `--check`를 주면 파일을 쓰지 않는다. 원본 계약 변경을 검토했을 때만 `--write`로 `expected.json`을 갱신한다. 생성기는 `MEMORY_`, `MCP_`, `LEGACY_`, `RATE_LIMIT`로 시작하는 환경변수를 지운 뒤 서버를 불러온다.

## 파일

| 파일 | 의미 |
| --- | --- |
| `cases.json` | 시나리오별 서버 설정(정적 토큰, OAuth 검증 결과 stub, 보호 자원 환경변수, 루프백 설정)과 요청 목록. 헤더 값은 latin1로 보낸다 |
| `expected.json` | Node 서버의 응답. MCP gate를 통과해야 하는 요청은 통과 여부만 기록한다 |

## 고정하는 동작

- 검사 순서: 보호 자원 메타데이터 GET → 정확히 `/mcp`인 요청의 MCP gate → 인증 → 경로·메서드 → 본문 → 조직 → scope → 실행.
- 메타데이터: 인증 없이 응답하는 것은 GET뿐이다. 경로 비교는 query를 무시하고 dot segment를 해석한다. 다른 메서드나 다른 접미어는 일반 경로처럼 인증을 거친다. OAuth 설정이 없으면 404다.
- 인증 실패: 401 envelope. `WWW-Authenticate`는 `/v1/`로 시작하는 경로에만 붙는다. `Authorization`이 여러 개면 첫 값을 쓴다. latin1 NBSP도 trim한다.
- 경로: `req.url` 전체가 정확히 일치해야 한다. query가 붙은 `/mcp?x`는 REST 경로로 처리되어 404다.
- 본문: 1,000,000바이트까지 받고 넘으면 400이다. 공백뿐인 본문, BOM으로 시작하는 본문, 잘못된 JSON은 `invalid JSON body`다. 빈 본문, 배열, `null`은 `request body must be a JSON object`다.
- 조직: 토큰 바인딩, `x-organization-id` 헤더, 본문 `organizationId` 순서다. 헤더가 두 번 오면 400이고, 쉼표가 들어간 값 하나는 그대로 조직 하나다. 형식 오류(400)가 바인딩 충돌(403)보다 먼저다.
- 실행기 입력: Node 도구 스키마는 모르는 키를 지운다. 그래서 `organizationid`처럼 대소문자만 다른 키는 실행기에 닿지 않는다. `compact_memory`의 `dryRun`이 boolean이 아니거나, 조직을 정한 뒤에도 `reindex_memory`에 `organizationId`가 없으면 scope 검사 뒤 400 `invalid request body for <tool>: <field>: ...`이다.
- scope: OAuth 토큰만 검사한다. 거절은 403 `insufficient_scope`와 필요한 scope를 담은 `WWW-Authenticate`다. `compact_memory`는 `dryRun: false`일 때만 admin이 필요하다.
- MCP gate: 메서드(405) → 루프백 설정일 때만 Host 허용 목록 → Origin → 인증(401, JSON-RPC `-32001`) 순서다. Host와 Origin의 hostname은 WHATWG `new URL()`로 읽는다. 포트가 65535를 넘거나, scheme이 없거나, IPv6 zone이 있거나, 괄호 안이 IPv6가 아니면 거절한다. host를 소문자로 바꾸는 것은 special scheme뿐이다.
- 인증이 꺼진 서버는 `Authorization`을 무시하고 헤더나 본문의 조직을 그대로 넘긴다.

## 범위와 알려진 차이

- Go 테스트는 `httptest`로 handler를 직접 호출한다. Node처럼 socket을 거치지 않으므로 HTTP/1.0 요청과 Host 생략은 `Request.Host`를 비워 재현한다.
- 보호 자원 메타데이터 문서와 JWT 검증은 `oauth-node-v1` 계약이 고정한다. 여기서는 OAuth 검증 결과를 stub으로 넣는다.
- 실행기 입력: Go gate는 권한 판단에 쓰는 필드만 Node 스키마와 같게 검사한다. 대소문자만 다른 `organizationId`·`dryRun` 키를 지우고, `compact_memory`의 `dryRun`은 boolean만, `reindex_memory`의 `organizationId`는 비어 있지 않고 공백뿐이 아닌 필수 문자열로 받는다. `encoding/json`은 struct 필드를 대소문자 구분 없이 묶으므로, 변형 키가 남으면 gate가 보지 않은 값이 Go 도구에 들어간다. 다른 스키마 규칙은 실행기가 맡는다. 예를 들어 필수 `projectKey`가 있다. 여러 필드가 함께 틀리면 Node는 스키마 순서상 첫 오류를 보고하고, Go gate는 자기 필드의 오류를 보고할 수 있다.
- 요청 대상: Node는 경로를 `new URL(target, "http://localhost").pathname`으로 한 번만 읽는다. `//`나 `/\`로 시작해 URL 해석이 host로 읽는 대상, 그리고 `new URL()`이 거절하는 대상(예: `http://x:99999/`)에는 인증 전에 400 `invalid request target`을 보낸다. Go는 대상을 그대로 경로로 비교하므로 같은 요청이 인증을 거쳐 401이나 404가 된다. 어느 쪽도 도구를 실행하지 않는다. Go 재생 테스트는 모든 case가 Node와 같아야 하므로 이 요청은 골든에 넣지 않았다. dot segment를 풀면 `//`가 되는 `/..//`는 양쪽 모두 일반 경로처럼 401이나 404다. `GET http://x/.well-known/oauth-protected-resource`, `GET http://x/v1/a`, `GET foo://x/metrics` 같은 절대 형식 대상은 이 변경 전과 같이 Node가 파싱한 경로로 처리해 메타데이터·`/v1/` challenge·metrics를 낸다. Go는 이런 대상을 `//x/...` 경로로 읽어 401이나 404를 낸다. 이 요청도 골든에 넣지 않았다.
- Origin·Host: Go는 `net/url`이 WHATWG와 같게 읽는 형식만 받는다. `file:` Origin, 퍼센트 인코딩·IDNA host, 축약 IPv4, `//`가 없는 special scheme은 Node가 받아들여도 거절한다. Host 거절 메시지는 Node와 다를 수 있지만 상태 코드는 같은 403이다. 예를 들어 `localhost]:80`은 Node에서 `Invalid Host header: localhost]:80`, Go에서 `Invalid Host: localhost]`다. IPv4 대응 IPv6 주소도 표기가 다르다.

## 진입점

`runtime/go/internal/memory/composition`의 `Listen`이 Node `startOperatorServer`처럼 서버를 조립한다. `composition/node_contracts_test.go`는 조립한 서버로 이 골든과 `mcp-node-v1`을 다시 재생한다. OAuth 설정은 시나리오의 `MCP_OAUTH_*` 환경변수를 `oauth.LoadConfig`로 읽고, 토큰 검증 결과만 stub으로 넣는다.

- 포트를 열기 전에 `domain.CheckBindAuthentication`으로 인증 없는 원격 bind를 거절한다. 검사한 Host에 그대로 listen한다. 인증이 꺼져 있으면 Node처럼 `auth.disabled` 경고를 남긴다.
- 인증이 꺼져 있으면 listen한 뒤 실제로 받은 주소도 확인한다. 루프백(`127.0.0.0/8`, `::1`)이 아니면 listener를 닫고 `Listen`이 bind 오류를 돌려준다. `localhost` 같은 이름은 시스템이 주소로 풀기 때문이다. Node `assertSafeAuthConfig`는 설정한 host 문자열만 본다. 그래서 hosts 파일이 `localhost`를 다른 주소로 풀면 Node는 그 주소에서 인증 없이 열리고, Go는 시작하지 않는다.
- 루프백 주소에 bind하면 `/mcp`에 `LoopbackMCPHosts` Host 허용 목록을 건다. Node의 DNS rebinding 방어다.
- REST와 MCP는 같은 실행기와 보호 자원을 쓴다. 그래서 MCP의 `insufficient_scope` 헤더가 gate의 401 헤더와 같은 메타데이터 URL을 가리킨다. 메타데이터 문서는 `encoding/json`으로 만든다. 골든은 디코딩한 값을 비교한다. Node와 달리 `<`, `>`, `&`, U+2028, U+2029를 `\u003c`처럼 escape하지만 디코딩한 값은 같다.
- MCP adapter는 Node MCP SDK처럼 도구 스키마를 먼저 적용한 뒤 `application.ToolCaller`로 `domain.AuthorizeToolCall`을 거쳐 실행기를 부른다. gate는 인증만 한다.
- OAuth 토큰 검증기는 `Config.Verifier`로 받는다. 운영 진입점은 `oauth.NewVerifier`를 넣는다.
- 도구 실행은 `application.ToolExecutor` 포트로 남는다. Go에는 아직 실행기, `HOST`·`PORT` 환경변수 읽기, 서버 실행 명령이 없다.
- Node는 registry 단위로 scope와 조직을 검사하므로 MCP resource와 prompt가 부르는 도구도 같은 검사를 거친다. Go가 resource와 prompt를 옮길 때도 같은 `ToolCaller` 검사로 감싸야 한다.

Node와 일부러 다르게 둔 점은 다음과 같다. Node는 아래 상한을 두지 않는다.

- 동시 처리 상한: gate를 통과한 요청만 slot을 잡는다. GET `/mcp` stream이 아닌 요청 16개, stream 16개까지 받는다. 넘으면 503과 `Retry-After: 1`이다. 본문은 `/mcp`면 JSON-RPC `-32000 Server busy`, REST 도구 호출이면 `server busy` 실패 envelope다. 인증에 실패하거나 OAuth 검증을 기다리는 요청, 404·405, 메타데이터 GET은 slot을 잡지 않는다. 그래서 인가 서버가 느려도 인증 없는 요청이 정적 토큰 사용자의 slot을 막지 못한다. 반대로 인증된 호출자 하나는 느린 본문으로 slot을 요청 수신 제한(300초)까지 잡을 수 있다. 호출자별 공정성과 rate limit은 아직 없다. 상한이 묶는 메모리의 크기는 `mcp-node-v1` README의 알려진 차이에 있다.
- GET `/mcp` stream은 30분 뒤 끝난다. MCP 클라이언트는 닫힌 stream을 다시 연다. Node는 클라이언트가 끊을 때까지 열어 둔다.
- 종료: stream은 바로 끝내고, 다른 연결은 10초 동안 끝나기를 기다린 뒤 닫는다. 연결이 닫히면 요청 context가 취소된다. Node `server.close()`는 열린 stream이 끝날 때까지 기다린다. `Serve`가 `DeadlineExceeded`를 돌려주면 10초 안에 끝나지 않은 연결이 있었다는 뜻이다. 본문을 보내지 않는 클라이언트일 수도 있으므로 도구 호출이 잘렸다는 뜻은 아니다. 아무것도 보내지 않은 연결은 종료를 약 5초 늦춘다. `Serve`는 연결을 닫은 뒤 handler가 끝나기를 기다리지 않으므로 실행기는 context 취소를 따라야 한다. listener가 실패해도 열린 연결을 닫고 돌아온다.
- 시간 제한: 헤더 수신 60초와 요청 수신 300초는 Node 24.22.2 `http.Server` 기본값과 같다. keep-alive는 5초다. Node는 `keepAliveTimeoutBuffer` 1초가 더해져 약 6초에 끊는다. 응답 쓰기는 300초로 제한하고, Node는 제한하지 않는다. stream은 keep-alive마다, 그리고 끝날 때 쓰기 기한을 새로 잡으므로 이 제한으로 끊기지 않는다.
- 헤더 크기: `MaxHeaderBytes`는 Node처럼 16 KiB지만 net/http가 4,096바이트를 더 받는다. 검토 측정에서 Go는 헤더 값 20,000바이트를 받고 20,600바이트에서 431을 냈다. Node는 17,000바이트에서 431이다.
- 시간 초과 응답: Node는 헤더와 본문 시간 초과에 모두 408을 보낸다. Go는 헤더 시간 초과에 응답 없이 연결을 닫는다. 본문 시간 초과에는 REST가 500 `internal server error`, `/mcp`가 JSON-RPC `-32603`을 보내고 오류 로그를 남긴다.
- `OPTIONS *`: net/http가 handler를 거치지 않고 200으로 답한다. Node는 handler로 보내 인증과 404를 거친다. 도구는 실행되지 않는다.
- 옮기지 않은 것: rate limit(`RATE_LIMIT_PER_MINUTE`), `/healthz`, `/readyz`, `/metrics`, `/admin/memory`, background worker. 이 경로는 Go에서 인증을 거친 뒤 404다.
