# Parallax 기여 안내

[English](CONTRIBUTING.md) · **한국어**

Parallax는 Ariadne 저장소의 `packages/code`에 있습니다. 저장소 전체 규칙은 루트 `AGENTS.md`에 있고, 이 문서는 이 패키지 안의 작업만 다룹니다.

## 준비

Node.js 24 이상과 npm이 필요합니다. Ariadne 루트에서 다음을 실행합니다.

```bash
npm run setup -- --modules code
```

패키지 안에서만 작업하려면 `packages/code`에서 `npm ci`와 `npm run build`를 실행합니다. 테스트도 `packages/code`에서 실행합니다.

## 변경이 지켜야 할 규칙

- 파일 입력은 저장소 루트 포함 검사를 통과해야 합니다. symlink로 밖을 가리키는 경우도 막습니다.
- 근거(evidence)는 저장하거나 출력하기 전에 비밀값을 가립니다.
- MCP 도구는 기본적으로 읽기 전용입니다. 쓰기가 필요하면 별도의 명시적 도구와 권한 모델을 둡니다([불변 조건 I-8](docs/invariants.ko.md)).
- `.parallax/`에는 인덱스와 함께 사용자 메모리가 들어 있습니다. 코드와 스크립트가 이 디렉터리를 지워도 되는 캐시로 다루면 안 됩니다.

## pull request 전에

`packages/code`에서 전체 검증을 실행합니다.

```bash
npm run verify
```

타입 검사, 문서 lint, schema와 fixture 검사, 설치 smoke, 단위 테스트, dogfood 테스트, 정확도 bench, 의존성 감사를 모두 실행합니다. 작업 중에는 `npm run lint`, `npm test`, 그리고 `npm run test:mcp`, `npm run test:security`, `npm run test:ui` 같은 개별 스크립트가 더 빠릅니다. 루트의 `npm run verify`도 이 검증을 실행합니다.

의존성 감사는 npm registry에 접속합니다. high 또는 critical 항목이 하나라도 있거나, 감사 보고서가 깨졌거나 앞뒤가 맞지 않거나, 명령·네트워크 오류가 나면 실패합니다. low와 moderate 항목은 통과합니다.

문서만 바꿨다면 최소한 `npm run docs:lint`를 실행합니다.

## 테스트

- 새 기능이나 수정에는 변경 전에 실패하는 테스트를 먼저 추가합니다.
- 보안 경계를 바꾸면 `tests/security.test.ts`에 회귀 테스트를 추가합니다.
- MCP 표면을 바꾸면 `tests/mcp.test.ts`에 계약 테스트를 추가합니다. 이 테스트는 `docs/mcp.md`, `docs/mcp.ko.md`, 스킬 파일의 도구·프롬프트 표를 실제 서버와 비교합니다.
- 영향 분석 결과를 바꾸면 fixture 기반 테스트를 추가합니다. adapter를 바꾸면 `bench/impact-bench.ts`의 bench fixture도 늘립니다.
- 엔진(indexer, adapter, analyzer, store, graph export, cross-repo resolver, MCP 검색, context pack 순위)을 바꾸면 `npm run test:dogfood`와 `npm run bench`도 실행합니다. bench 기대값은 의도한 동작 변경일 때만 고칩니다.

각 단계가 무엇을 잡아내는지는 [검증 문서](docs/verification.ko.md)를 참고하세요.

## 문서

안내서는 영어(`name.md`)와 한국어(`name.ko.md`) 두 벌이고, 맨 위에 언어 전환 링크가 있습니다. 두 파일은 같은 커밋에서 함께 고칩니다. `npm run docs:lint`는 번역본, 전환 링크, 링크 대상이 없을 때, 한국어 문서가 한국어판이 있는 영어 문서를 가리킬 때, 문서에 로컬 경로나 비밀값처럼 보이는 문자열이 있을 때 실패합니다.

동작이 바뀌면 해당 문서도 고칩니다.

| 변경 | 고칠 문서 |
| :--- | :--- |
| CLI 명령, 옵션, 출력, 종료 코드 | `docs/cli-reference*.md` |
| MCP 도구, 리소스, annotation, 부작용 | `docs/mcp*.md`, `skills/parallax/SKILL*.md` |
| adapter 계약 | `docs/extending-adapters*.md` |
| 하위 시스템 경계나 저장 규칙 | `docs/architecture*.md` |
| 보고서 형태 | `npm run schemas:build` 실행 후 `docs/report-schema*.md` |
| 첫 화면에서 약속하는 내용 | `README.md`, `README.ko.md` |
