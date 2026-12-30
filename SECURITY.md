# 보안 정책

[English](SECURITY.en.md)

## 지원 범위

이 정책은 `packages/memory`와 `packages/code`를 포함한 저장소 전체에 적용한다.

아직 출시한 버전이 없다. `package.json`에 적힌 번호는 출시 버전이 아니다. 첫 출시 전까지 보안 수정은 `main`의 최신 커밋에만 넣는다. 출시한 뒤에는 `main`과 최신 출시 버전에 넣는다. 지원 종료일이나 최소 지원 기간은 약속하지 않는다.

| 구성 요소 | 시험하는 버전 | 만든 곳의 지원 종료 일정 |
| --- | --- | --- |
| Node.js | [`.tool-versions`](.tool-versions). 메모리 서비스는 [CI](.github/workflows/memory.yml)와 [이미지](packages/memory/docker/app.Dockerfile)에 적은 버전도 시험한다 | [Node.js 출시 일정](https://github.com/nodejs/Release#release-schedule) |
| PostgreSQL과 pgvector | 메모리 [CI](.github/workflows/memory.yml)의 이미지 | [PostgreSQL 버전 정책](https://www.postgresql.org/support/versioning/) |
| Qdrant | 메모리 [CI](.github/workflows/memory.yml)의 이미지 | [Qdrant 출시 목록](https://github.com/qdrant/qdrant/releases) |

메모리 서비스의 위협 모델은 [메모리 보안 문서](packages/memory/docs/security.ko.md), 코드 분석의 보안 원칙은 [코드 패키지 정책](packages/code/SECURITY.ko.md)에 있다.

## 취약점 신고

공개 이슈에 취약점 내용을 적지 않는다. 저장소의 **Security** 탭에서 **Report a vulnerability**를 눌러 비공개로 보낸다. 그 버튼이 보이지 않으면, 내용은 적지 말고 비공개 연락을 요청하는 이슈만 연다.

다음 내용을 함께 보낸다.

- 영향을 받는 버전 또는 커밋 (`node bin/Ariadne.mjs --version`, `git rev-parse HEAD`)
- 재현 순서와 공격자가 할 수 있는 일
- 실제 비밀값과 개인 경로는 빼거나 가린다

한 사람이 관리하는 프로젝트라 응답 기한을 보장하지 않는다.

수정한 내용은 변경 기록에 적고, 신고받은 취약점이면 [GitHub security advisory](https://github.com/YouSangSon/Ariadne/security/advisories)로도 알린다. 신고자 이름은 동의할 때만 적는다.

## 관리자가 그만두면

- 한 사람이 관리하며, GitHub 저장소에 쓸 수 있는 사람도 그 한 명뿐이다. 정해 둔 후임자는 없다.
- 관리가 멈추면 이곳에 수정을 올릴 사람이 없다. Ariadne에 의존한다면 fork로 이어 갈 준비를 해 둔다. [Apache License 2.0](LICENSE)이 이를 허용한다.
- 체크아웃에서 `npm run setup`이 전체를 설치하고 빌드하며, `npm run verify`가 전체 검사를 실행한다. 둘 다 관리자의 계정이나 키가 필요 없다.

## 알려진 경계

- `task`의 샌드박스는 모델의 실수와 검사 우회를 막는 장치다. 악의적인 저장소를 막는 경계가 아니며, 로컬 서비스 접속을 막지 않는다. [코드 고치기](docs/operations.md#코드-고치기)를 본다.
- 에이전트 훅은 조기 경보이며 우회할 수 있다.
- `runtime/`의 Go·Rust 코드는 실험용이며 사용자 확장 실행을 허용하지 않는다.
