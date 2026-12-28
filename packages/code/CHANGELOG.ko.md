# 변경 기록

[English](CHANGELOG.md) · **한국어**

Ariadne의 `packages/code` 모듈인 Parallax의 주요 변경을 기록합니다. 형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를 따릅니다.

## [Unreleased]

처음 쓸 때 데이터베이스가 schema v19로 바뀝니다. 그 전에 [이전 데이터베이스의 복사본](docs/operations.ko.md#스키마-업그레이드-전-복사본)을 `.parallax/impact.v17.db`로 남기므로 같은 크기의 디스크 여유 공간이 필요합니다. 필요 없어지면 직접 삭제하세요. 설치한 Git hook은 복사본이므로 `parallax install-hook`을 다시 실행하세요.

### 추가

- `analyze --changed-from <file>`: NUL로 구분한 변경 경로를 읽습니다.
- `reflect --max-calls`: 한 번에 호출할 모델 횟수의 상한이며 기본값은 20입니다.
- 리포트의 `unchecked` 목록(리포트 스키마 1.4.0): 영향을 확인하지 못한 파일과 이유를 적습니다. 명령 출력, `pr triage`, SARIF에도 나옵니다.
- `PARALLAX_MAX_FILE_BYTES`: Git hook이 인덱싱할 때 쓰는 파일 크기 한도입니다.
- 기억한 fact를 백업하고 복원하는 절차.

### 변경

- 영향을 알 수 없으면 impact gate가 통과하지 않고 실패합니다. 변경된 소스 파일이 인덱스에 없거나 너무 크거나 읽을 수 없는 경우, 또는 읽거나 파싱하지 못한 다른 파일이 변경 파일을 import할 수 있는 경우입니다. 보고만 하려면 `--fail-on none`을 씁니다.
- `pre-push` hook은 push하는 commit을 원격과 비교합니다. checkout하지 않은 commit은 검사하지 않았다고 알립니다.
- `reflect --dry-run`은 모델을 호출하지 않고, `reflect`는 인덱서가 만든 fact를 요약하지 않습니다.
- abandoned branch는 복원하기 전까지 쓰기를 거부합니다. 알 수 없는 `--op`도 거절합니다.

### 보안

- 로컬 UI 서버가 다른 `Host` 헤더를 거절합니다. 전에는 웹 페이지가 자기 도메인을 127.0.0.1로 돌려 로컬 리포트를 읽을 수 있었습니다.
- 모든 `PRIVATE KEY` 블록과, 따옴표로 감싸거나 소문자 또는 `SecretAccessKey` 형태로 쓴 AWS 비밀 키를 가립니다.
- 지금 쓰이는 토큰 형식을 가리지 못하던 문제. 2026년 10월부터 쓰는 GitHub Actions 토큰은 서명이 출력에 그대로 남았습니다. GitLab, PyPI, Hugging Face, Vault, Azure 토큰, AWS 임시 키, Basic 자격증명, 끝 줄이 잘린 private key는 전혀 가리지 못했습니다. base64로 담긴 private key, 줄마다 로그 머리말이 붙은 private key, HAR 파일의 자격증명, 사용자 이름에 `@`가 있는 URL의 비밀번호도 가리지 못했습니다.
- PR에 든 파일 이름이 CI 로그에 명령을 넣을 수 있던 문제(예: 가짜 오류 표시). 사람이 읽는 출력은 이제 이름에 든 제어 문자와 CI 명령을 `\u001b` 같은 표기로 바꿉니다. `--json`은 원래 이름을 그대로 씁니다. GitHub action은 job summary를 일반 텍스트로 보여 줍니다.
- `.parallax`가 커밋되어 있으면 GitHub action이 실행을 거부합니다. PR이 영향을 숨긴 인덱스를 함께 가져올 수 있기 때문입니다.
- `-`로 시작하는 `--base`와 `--head`를 거부합니다. Git이 이를 옵션으로 읽었습니다.
- 한 파일에 같은 표식이 반복되면 가리는 데 몇 분이 걸리던 문제.

### 수정

- 변경된 모듈의 이름을 언급한 문서가 많으면 impact gate가 통과하던 문제. 언급이 fan-out 한도를 다 채워, 모듈을 import하는 파일이 빠졌습니다. 이제 import하는 파일을 먼저 남깁니다.
- 인덱스가 오래돼도 `analyze`와 `pr triage`가 아무 말 없이 통과해, 변경 파일을 import하는 새 파일을 놓치던 문제. 이제 경고를 출력하고, 그런 파일이 있으면 `parallax index`를 다시 실행할 때까지 실패합니다.
- 저장소 폴더를 옮기거나 백업을 다른 폴더에 복원하면 `analyze`가 직접 의존하는 파일만 아무 말 없이 알려 주던 문제. 이제 다시 인덱싱하면 모두 찾고, 다른 폴더가 나중에 만든 인덱스는 쓰지 않고 알려 줍니다. 업데이트한 뒤 첫 `parallax index`는 모든 파일을 다시 읽습니다.
- 인덱싱하는 동안 fact를 기억하면 인덱싱이 실패하던 문제. 이제 그 fact 위에서 끝까지 진행합니다.
- 다른 Parallax 프로세스가 쓰는 중이면 `database is locked`라고만 나오던 문제. 이제 5초 대신 10초를 기다리고, 그래도 안 되면 이유를 알려 줍니다.
- fan-out 한도로 빠진 문서 같은 약한 의존 파일 뒤에 확실한 의존 파일이 있어도 `analyze`가 통과할 수 있던 문제.
- 500자가 넘거나 `task-queue-worker-processor` 같은 이름이 든 기억이 비밀값으로 오인되어 `[REDACTED]`로 저장되던 문제. 이미 그렇게 저장된 값은 복구할 수 없습니다. 리포트에서도 그런 이름이 깨졌습니다.
- 병합하거나 분기한 branch의 fact, 다시 기억한 fact, 세션을 가져오는 동안 기억한 fact가 recall에 나오지 않던 문제.
- branch GC가 active branch에서 쓰는 fact나 방금 분기한 branch를 숨기던 문제.
- 시계가 뒤로 가면 철회하거나 대체한 fact가 다시 나타나던 문제.
- 임베딩 모델을 불러오지 못하면 기억이 저장되지 않던 문제. 이제 저장하고 `reembed`를 안내합니다.
- `reflect`가 중간에 실패하면 끝난 요약을 잃고, 다시 실행하면 같은 fact를 요약하던 문제.
- impact 분석이 삭제되거나 이름이 바뀐 파일과 비ASCII 이름의 파일, `build`처럼 인덱스가 건너뛰는 디렉터리의 파일을 놓치던 문제.
- 저장소 밖을 가리키는 symlink가 변경되면 분석이 중단되던 문제.
- 읽을 수 없거나 너무 깊게 중첩된 파일 하나 때문에 인덱싱 전체가 멈추던 문제.
- 조금만 바꿔도 다시 인덱싱하는 데 처음보다 몇 배 오래 걸리고, 기억한 fact가 많을수록 더 느려지던 문제. 인덱싱할 때마다 데이터베이스도 커졌습니다. 이미 커진 파일은 [직접 줄이기](docs/operations.ko.md#데이터베이스-크기) 전까지 크기가 그대로입니다.

## [0.1.0] - 첫 릴리스

Ariadne의 일부로 처음 공개한 버전입니다. Parallax는 저장소를 로컬 SQLite 그래프로 인덱싱하고, 변경이 무엇에 영향을 줄 수 있는지 근거와 신뢰도와 함께 보고합니다. `parallax` CLI, stdio MCP 서버, 로컬 UI, SARIF 출력과 GitHub composite action, Git hook 설치 명령, 계약 diff를 포함한 저장소 간 워크스페이스 카탈로그, `.parallax/`에 저장하는 에이전트 메모리 fact를 제공합니다.
