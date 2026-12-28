# 변경 기록

[English](CHANGELOG.en.md)

Ariadne 코어와 CLI의 주요 변경을 적는다. 메모리 서비스의 변경은 [메모리 변경 기록](packages/memory/CHANGELOG.ko.md)에 있다.

## 출시 전

### 추가

- `task run|status|stop|resume`: 자료로 보고서를 쓰거나, 저장소 사본에서 코드를 고쳐 검사를 통과한 patch를 만든다.
- `--version`, 그리고 `setup`·`verify`·`context`·`skills`·`eval`·`knowledge`의 `--help`.
- 보안 신고 방법(`SECURITY.md`).

### 변경

- 저장소 전체의 라이선스를 Apache License 2.0으로 바꿨다. 전에는 사용하려면 서면 허가가 필요했다.
- `install-rules`는 설치하지 않았거나 설치 뒤 고친 파일을 덮어쓰지 않는다. 그런 파일이 있으면 목록을 보여 주고 아무것도 바꾸지 않는다. 다른 도구의 `manifest.json`이 있는 폴더, Ariadne 체크아웃, 링크 때문에 설치 경로 밖을 고치게 되는 폴더도 거절한다.
- `install-rules`를 `--global-pointer` 없이 실행해도 전에 넣은 전역 블록을 갱신한다. 사용자가 고친 블록은 남기고 알린다.
- 설치·제거·적용 스크립트가 모르는 옵션, 빈 값, 없는 폴더를 거절한다.
- `context`와 `skills`가 없는 `--root`를 거절한다. 전에는 빈 결과를 성공으로 출력했다.
- `Ariadne` 명령은 지원하지 않는 Node.js 버전에서 이유를 알리고 끝낸다.

### 보안

- `task`의 코드 수정에서 모델이 `--include` 경로 안에 만든 Git 저장소의 설정으로, 샌드박스 밖에서 명령을 실행할 수 있던 문제.
- macOS에서 모델이 `--include` 폴더의 이름을 대소문자만 바꾸면, 그 안에서 고친 파일이 patch와 검사에 들어가던 문제.
- Cargo·Gradle·Maven·Deno 등의 설정 파일도 검사 방법을 정하는 파일로 보고 patch에 넣지 않는다. 바꿔야 하면 `--allow-change`를 쓴다.
- `task`의 코드 수정이 CI·Git hook·편집기 설정과 에이전트 지침의 변경을, 검사가 실행해 보지 않는데도 끝난 일로 넘겨주던 문제. 이제 `run`이나 `resume`에 `--allow-change`로 경로를 허락할 때까지 `blocked`로 끝난다.
- 비밀값 필터가 지금 쓰이는 토큰 형식을 놓치던 문제. 2026년 10월부터 쓰는 GitHub Actions 토큰은 서명이 그대로 남았고, GitLab·PyPI·Hugging Face·Vault·Azure 토큰, AWS 임시 키, Basic 자격증명, 끝 줄이 잘린 private key는 가리지 못했다. base64로 담긴 private key, 줄마다 로그 머리말이 붙은 private key, HAR 파일의 자격증명, 사용자 이름에 `@`가 있는 URL의 비밀번호도 가리지 못했다.

### 수정

- `memory migrate --help`와 `memory migrate --dry-run`이 옵션을 무시하고 migration을 실행하고, `memory backup-create --help`가 백업을 시작하던 문제. 이제 모든 `memory` 명령에서 도움말 옵션은 도움말만 보여 주고, 서버·migration·백업 명령은 인자를 거절한다.
- `uninstall`이 설치 뒤 고친 파일을 지우던 문제. 이제 남기고 알린다.
- 설치가 중간에 멈추면 전역 파일에 넣은 블록을 되돌릴 수 없던 문제. 이제 파일을 통째로 바꿔 써서, 쓰다가 멈춰도 전역 파일이 잘리지 않는다.
- `adapt`가 저장소 밖을 가리키는 링크를 따라가 그 파일을 고치던 문제. 이제 거절한다.
- `CLAUDE.md`가 `AGENTS.md`의 링크인 프로젝트에서 `adapt`가 자기 블록을 잃던 문제.
- 모델 로그인·사용량 오류를 `success`라는 이유로 표시하던 문제. 모델 프로그램이 알린 내용을 보여 준다.
- `task stop`이 실행 중인 작업을 멈추고도 실행 중인 작업이 없다고 말하던 문제.
- `task run --repo`에 저장소 맨 위가 아닌 폴더를 주면, 문서에 적힌 `git apply` 명령이 그 폴더 밖의 파일을 빼놓고도 성공으로 끝나던 문제. 이제 결과와 `task status`의 `apply`에 patch 전체를 적용하는 명령이 나온다.
- `task`의 코드 수정에서 출력을 멈추지 않는 반복문이 디스크를 가득 채우고, `resume`이 다시 채우던 문제. 이제 모델 호출이나 검사가 64 MiB 넘게 출력하거나 작업 폴더가 있는 디스크의 빈 공간이 1 GiB보다 적어지면 멈추고, `task status`에 이유가 나온다. 보고서 `task`는 이런 출력에서 비정상 종료했다.
- macOS에서 저장소에 이름이 분해된 Unicode 형식(NFD)인 파일이 있으면, `task`의 코드 수정이 유료 호출 뒤에 막히고 `resume`으로도 이어 갈 수 없던 문제.
- `task`의 코드 수정이 다 쓴 사본을 지우다가 강제로 끝나면 그 사본이 계속 남던 문제. 이제 `resume`이 지운다.
- `task resume`이 `task run`에 준 `--timeout-seconds`를 잊고 기본값을 다시 쓰던 문제.
- 보고서 `task`의 자료가 UTF-8이 아닐 때 어느 파일인지 오류에 나오지 않던 문제.
- `--allow-change`로 허락해도 모델에게는 `package.json` 같은 파일을 바꾸지 말라고 알리던 문제.
- 컴퓨터가 바쁘면 `task` 코드 수정의 검사 샌드박스가 뜨지 못할 때가 있다. 이것을 검사 실패로 세어 `resume`이 유료 호출을 한 번 더 쓰던 문제. 이제 `resume`은 검사만 다시 한다.
