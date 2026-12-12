---
type: component
title: "실행 기반 요소: API 전송·파일 도구·수동 인수인계"
description: modules/loop가 제공하는 Chat Completions 호환 전송의 검증·한도·오류 분류, 세 가지 파일 도구 스키마, 보호 경로와 SHA 조건부 쓰기를 하는 프로젝트 파일 어댑터, 네이티브 CLI용 수동 인수인계 패킷을 설명한다. 이를 쓰는 자동 실행기는 없다.
tags: [execution, api-transport, file-tools, handoff, security]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-5c96afae607750081dacf05f
    resource: repo://core/domain/product.mjs
  - id: openwiki-source-ec9ae908feb4bb87c01858d4
    resource: repo://core/domain/project-files.mjs
  - id: openwiki-source-4afbe5171cdf77789be40b6b
    resource: repo://core/infrastructure/project-files.mjs
  - id: openwiki-source-33baa9439421cc0d643955a6
    resource: repo://modules/loop/adapters/api-wire.mjs
  - id: openwiki-source-17469bc8924eb69b1d14ca41
    resource: repo://modules/loop/adapters/api.mjs
  - id: openwiki-source-b69e2df07f536512afb13843
    resource: repo://modules/loop/api.mjs
  - id: openwiki-source-a800f8ea9c973ac85512d2d4
    resource: repo://modules/loop/domain.mjs
  - id: openwiki-source-50b012894148b0568e0c0644
    resource: repo://modules/loop/native.mjs
  - id: openwiki-source-3add9da55314eade67cf41f5
    resource: repo://tests/loop-native.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 실행 기반 요소: API 전송·파일 도구·수동 인수인계

`modules/loop`는 나중에 실행기를 만들 때 쓸 **부품**만 제공한다. 공개 export는 `modules/loop/api.mjs`(`AdapterError`, `FILE_TOOLS`, `validateApiExecutor`, `requestCompletion`), `contract.mjs`(REQ 계약 해시와 소스 상태), `files.mjs`(프로젝트 파일 도구), `native.mjs`(수동 인수인계)다. 현재 이 모듈을 호출하는 CLI 명령이나 실행 루프는 없고, 테스트와 골든 생성 스크립트만 import한다. 작업 DB, dispatcher, 자동 재개, 무인 실행은 구현되어 있지 않다.

## 오류 분류

모든 실패는 `AdapterError(kind, message)`로 표현한다. `kind`는 호출자가 재시도 여부를 판단하는 기준이다.

| kind | 의미 |
| --- | --- |
| `rejected` | 보내기 전에 거절했거나 서버가 4xx(408·429 제외)로 거절 |
| `rate_limit` | HTTP 429 |
| `unavailable` | HTTP 5xx |
| `unknown` | 요청을 보냈지만 결과를 확정할 수 없음(408, 응답 형식 오류, 크기 초과, 연결 끊김, 취소) |

`unknown`은 "실패"가 아니다. 요청이 이미 사용량을 소비했을 수 있으므로, 실제 결과를 확인하기 전에 그대로 재시도하면 안 된다는 뜻이다.

## Chat Completions 호환 전송

`validateApiExecutor(executor)`는 등록 시점에 실행기 설정을 검사한다. 키 값은 이때 읽지 않는다.

- `endpoint`는 앞뒤 공백·사용자 정보·`@`·query·fragment가 없는 `https://` URL이어야 한다. `http://`는 `localhost`, `127.0.0.1`, `[::1]` loopback이면서 `allowLoopbackHttp: true`일 때만 허용한다.
- `model`은 비어 있지 않은 문자열, `keyEnv`는 환경 변수 이름 형식이어야 한다.

`requestCompletion(executor, messages, { signal, maxOutputTokens = 1024 })`의 동작:

1. 실행기를 다시 검증하고, 빈 메시지·잘못된 토큰 상한·이미 취소된 signal을 보내기 전에 `rejected`로 거절한다.
2. `process.env[keyEnv]`에서 키를 읽는다. 없거나 줄바꿈이 있으면 `rejected`.
3. `{ model, messages, tools: FILE_TOOLS, stream: false, max_completion_tokens }`를 POST한다. `redirect: 'error'`로 리다이렉트를 따라가지 않아 인증 헤더가 다른 곳으로 새지 않는다. 60초 timeout과 호출자 signal을 함께 건다.
4. 응답 본문은 선언된 길이와 실제 스트림 모두 1 MiB로 제한하고, 엄격한 UTF-8 JSON으로 읽는다.
5. 첫 choice의 메시지를 `completionMessage`로 검증한다. role은 `assistant`, 레거시 `function_call`은 금지, `tool_calls`는 `FILE_TOOLS`에 있는 이름과 스키마에 맞는 인자만 허용한다. 내용도 도구 호출도 없으면 형식 오류다.
6. 사용량은 `prompt_tokens`·`completion_tokens`가 모두 음이 아닌 안전 정수일 때만 보고하고, 아니면 `null`로 둔다. 0으로 채우지 않는다.

서버 오류 본문은 반환하지 않고 분류만 한다. 이 전송은 재시도하지 않는다.

## 파일 도구 스키마

`FILE_TOOLS`는 모델에 노출하는 도구 세 개만 정의한다.

| 도구 | 인자 | 의미 |
| --- | --- | --- |
| `read_file` | `path` | 승인된 작업 공간 안의 파일 읽기 |
| `list_files` | 없음 | 작업 공간 파일 목록 |
| `write_file` | `path`, `content`, `expectedSha` | SHA가 일치할 때만 쓰기, 새 파일은 `null` |

모든 스키마는 `additionalProperties: false`다.

## 보호된 프로젝트 파일 어댑터

파일 도구의 실제 구현은 `core/domain/project-files.mjs`(경로·내용 규칙)와 `core/infrastructure/project-files.mjs`(파일 시스템)다. 같은 어댑터를 문맥 팩의 스킬 읽기, 온톨로지, `eval compare`도 쓴다.

**경로 규칙(`projectPath`)**: 빈 문자열, 역슬래시, 제어 문자, Windows 드라이브 경로, 빈 조각·`.`·`..`을 거절한다. 어느 조각이든 `.git`, `.harness`, `.codex`, `.claude`, `.gemini`, `.agents`, `node_modules`, `.ssh`, `.aws`, `.gnupg`, `.netrc`, `.npmrc`, `.pypirc`, `.mcp.json`, `agents.md`, `claude.md`, `gemini.md`(대소문자 무시)이거나, `.env*`, `credential(s)`·`secret(s)`이 들어간 이름, SSH 개인 키 이름, `.pem`·`.p12`·`.pfx`·`.key` 확장자면 거절한다. 에이전트 설정과 자격 증명을 모델 도구로 읽거나 덮어쓰지 못하게 하려는 것이다.

**읽기**: 경로의 모든 조상을 `lstat`으로 확인해 symlink를 거절하고, `O_NOFOLLOW`로 연 뒤 일반 파일인지, 1 MiB 이하인지 확인한다. 엄격한 UTF-8과 NUL 없음을 요구한다. `readProjectFile`은 원본 바이트의 SHA-256을 반환하고 내용은 scrub해서 돌려준다. 내부용 `readProjectText`는 scrub하지 않으므로 호출자가 출력 전에 scrub해야 한다.

**목록**: 최대 10,000개 항목만 순회하고, symlink와 보호 경로는 건너뛴 뒤 정렬해 반환한다.

**쓰기(`writeProjectFile`)**:

1. 내용이 문자열·1 MiB 이하·유효한 UTF-8인지, 비밀 패턴이 없는지 검사한다. 비밀이 있으면 디스크를 건드리기 전에 카테고리만 담은 오류로 거절한다.
2. 현재 파일의 SHA-256이 `expectedSha`와 같은지 확인한다(없는 파일은 `null`). 다르면 `SHA mismatch`.
3. 필요한 상위 디렉터리를 만들고 같은 디렉터리에 `.ariadne-write-<uuid>.tmp`를 `O_EXCL|O_NOFOLLOW`로 만들어 쓰고 fsync한다. 기존 파일 mode를 유지한다.
4. rename 직전에 SHA를 다시 확인한 뒤 원자적으로 rename한다.
5. 실패하면 임시 파일과 새로 만든 빈 디렉터리를 정리한다.

마지막 확인과 rename 사이에 외부 writer가 끼어드는 경쟁은 막지 못한다. 코드 주석이 이 한계를 밝히며, 임의의 외부 writer가 있는 환경에서는 OS 수준의 독립 작업 공간이 필요하다.

## 수동 인수인계 패킷

`nativeHandoff(executor, packet)`은 `codex`, `claude`, `gemini` 세 종류만 받는다. 다른 값은 명령이 되지 않고 `rejected`로 거절한다. 결과는 터미널에서 해당 CLI를 대화형으로 실행하고 패킷을 붙여 넣은 뒤 작업 범위와 권한 프롬프트를 확인하라는 안내, 원본 패킷, `unattended: false`다. 무인 실행은 검증되지 않았다는 사실을 데이터로 남긴다.

## 검증

```sh
node --test tests/loop-api.test.mjs tests/loop-files.test.mjs tests/loop-native.test.mjs
```

`tests/loop-api.test.mjs`는 실제 로컬 HTTP 서버로 요청 본문, 리다이렉트 거부, HTTP 상태 분류, 크기 상한, 취소·소켓 끊김 시 `unknown` 분류, 사용량 누락 시 `null`을 확인한다. `tests/loop-files.test.mjs`는 경로 이동·보호 경로·symlink·1 MiB·SHA 불일치·mode 보존·rename 실패 시 정리·비밀 거절을 확인한다. 이 테스트는 API 프로토콜 동작을 검증할 뿐 모델 품질이나 비용 절감의 근거가 아니다.

## 관련 페이지

- [REQ 문서와 실행 계약](requirements.md)
- [아키텍처 개요와 경계 검사](../architecture/overview.md)
- [오프라인 평가](../evaluation/offline-evaluation.md)
