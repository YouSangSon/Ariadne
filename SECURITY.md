# 보안 정책

[English](SECURITY.en.md)

## 지원 범위

보안 수정은 `main`과 최신 출시 버전에만 넣는다. 메모리 서비스의 위협 모델은 [메모리 보안 문서](packages/memory/docs/security.ko.md), 코드 분석의 보안 원칙은 [코드 패키지 정책](packages/code/SECURITY.ko.md)에 있다.

## 취약점 신고

공개 이슈에 취약점 내용을 적지 않는다. 저장소의 **Security** 탭에서 **Report a vulnerability**를 눌러 비공개로 보낸다. 그 버튼이 보이지 않으면, 내용은 적지 말고 비공개 연락을 요청하는 이슈만 연다.

다음 내용을 함께 보낸다.

- 영향을 받는 버전 또는 커밋 (`node bin/Ariadne.mjs --version`, `git rev-parse HEAD`)
- 재현 순서와 공격자가 할 수 있는 일
- 실제 비밀값과 개인 경로는 빼거나 가린다

한 사람이 관리하는 프로젝트라 응답 기한을 보장하지 않는다.

## 알려진 경계

- `task`의 샌드박스는 모델의 실수와 검사 우회를 막는 장치다. 악의적인 저장소를 막는 경계가 아니며, 로컬 서비스 접속을 막지 않는다. [코드 고치기](docs/operations.md#코드-고치기)를 본다.
- 에이전트 훅은 조기 경보이며 우회할 수 있다.
- `runtime/`의 Go·Rust 코드는 실험용이며 사용자 확장 실행을 허용하지 않는다.
