# 보안 정책

[English](SECURITY.md) · **한국어**

Parallax는 로컬 저장소를 읽고 분석하므로 보안 문제를 일반 버그보다 먼저 처리합니다.

## 지원 범위

보안 수정은 [Ariadne](https://github.com/YouSangSon/Ariadne)의 `main` 브랜치에 반영합니다. Parallax에는 별도 릴리스 계열이 없습니다.

## 취약점 신고

Ariadne 저장소의 GitHub security advisory로 비공개 신고해 주세요. **Security** 탭에서 **Report a vulnerability**를 선택하면 됩니다. 공개 이슈에는 실제 비밀값, 비공개 저장소 경로, exploit payload를 올리지 마세요.

보안 문제의 예:

- 저장소 루트 밖의 파일을 읽는 경로 탐색
- 저장소 루트 밖을 가리키는 symlink
- 의도하지 않게 노출된 MCP 쓰기 기능
- 비밀값 가림을 우회해 보고서나 MCP 출력에 나타나는 비밀값
- `.parallax/` 아래 DB나 보고서에 원문 그대로 저장된 비밀값

## 보안 원칙

- MCP는 소스 파일이나 외부 시스템에 쓰지 않습니다. 메모리 fact, 브랜치 수명 주기, reflection과 repair, context telemetry처럼 `.parallax/` 안에서 일어나는 쓰기는 그 용도로 지정한 도구에서만 일어납니다.
- 도구 응답은 영향 보고서와 context pack을 간결한 형태로 돌려줍니다. 큰 데이터는 필요할 때 리소스로 읽습니다.
- Parallax는 프로젝트 명령을 실행하지 않습니다. 검증 action은 추천일 뿐입니다.
- 모든 파일 입력은 realpath 포함 검사를 통과해야 합니다.
- 근거(evidence)는 저장하거나 출력하기 전에 비밀값을 가립니다.
- 문서 lint는 로컬 경로와 비밀값처럼 보이는 내용을 막습니다.

## 가드레일

에이전트 메모리 플랫폼에서는 viewer XSS, 설치 스크립트 RCE, 기본 HTTP 바인딩, 인증 없는 mesh endpoint, export 경로 탐색, 비밀값 가림 누락 같은 취약점이 실제로 나왔습니다. Parallax는 같은 종류의 문제를 막기 위해 다음 가드레일을 유지합니다.

- 기본 실행 경로는 CLI와 stdio MCP입니다. HTTP 서버, stream 서버, WebSocket, proxy, 백그라운드 daemon을 core에 암묵적으로 추가하지 않습니다.
- 문서와 자동화에서 `curl | sh` 방식의 설치를 쓰지 않습니다.
- 로컬 UI는 `parallax ui`를 실행할 때만 뜨고 기본적으로 `127.0.0.1`에 바인딩합니다. UI를 바꿀 때도 텍스트는 escape해 렌더링하고, inline event handler를 추가하지 않으며, 비밀값 원문을 보여 주지 않아야 합니다.
- 외부 export나 쓰기 기능을 추가하려면 realpath/lstat 기반 포함 검사와 symlink 탈출 테스트가 필요합니다. 경로 문자열 검사만으로는 부족합니다.
- MCP `tools/list`는 정확한 표면 테스트로 고정합니다. 목록에 없는 도구를 `tools/call`로 직접 호출해도 실패해야 합니다.
- 자동 hook 수집과 context 주입은 기본 기능이 아닙니다. 나중에 hook adapter를 만들더라도 opt-in, 크기 제한이 있는 payload, fire-and-forget telemetry, 짧은 timeout을 갖춰야 합니다.
