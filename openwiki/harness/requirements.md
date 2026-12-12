---
type: component
title: REQ 문서와 실행 계약
description: .harness/reqs/<slug>.yaml REQ 문서의 형식과 상태, 문맥용 부분 필드 파서와 엄격한 실행 계약 파서의 차이, 계약 해시와 소스 상태 해시가 포함·제외하는 입력, 파일·Git 어댑터의 안전 한도를 설명한다.
tags: [requirements, contract-hash, source-fingerprint, yaml, harness]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-36dd4581906317848cda384d
    resource: repo://core/domain/requirement-fields.mjs
  - id: openwiki-source-b2189c54c60fa34579daa7a2
    resource: repo://modules/loop/contract.mjs
  - id: openwiki-source-9550b56e6af5d87cb4e7aaf4
    resource: repo://modules/requirements/application.mjs
  - id: openwiki-source-3c81357720d34f1fb468b8ba
    resource: repo://modules/requirements/domain.mjs
  - id: openwiki-source-3b6025825c0bc16a731b84a9
    resource: repo://modules/requirements/file-stream.mjs
  - id: openwiki-source-c40021f5742fb02ab0fbf92f
    resource: repo://modules/requirements/files.mjs
  - id: openwiki-source-08097b8fc3164ff560c87320
    resource: repo://skills/route/SKILL.md
  - id: openwiki-source-0bd872666f915fba9636b7e0
    resource: repo://templates/req.yaml
  - id: openwiki-source-81fca590300f96db00512719
    resource: repo://tests/loop-contract.test.mjs
  - id: openwiki-source-c8b02ebbe4cd2da5b66911d8
    resource: repo://tests/requirement-reader.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# REQ 문서와 실행 계약

Ariadne에서 하나의 작업은 **REQ 문서** 하나로 표현된다. REQ는 대상 저장소의 `.harness/reqs/<slug>.yaml`에 두며, 목표·수용 기준(AC)·제약·검증 명령을 함께 유지한다. 커밋 메시지의 `REQ: <slug>` 줄이 이 문서를 가리킨다([공통 규칙과 훅](rules-skills-hooks.md)). Requirements 영역은 이 문서를 실행 계약으로 읽고, 계약과 소스 상태를 해시로 식별하는 일을 맡는다.

## 템플릿과 상태

`templates/req.yaml`이 형식의 원본이다. 주요 블록은 다음과 같다.

| 블록 | 내용 |
| --- | --- |
| `metadata` | `req_id`(파일명 slug와 같음), `title`, `status`, `priority`, 날짜 |
| `source` | `raw_user_prompt`(사용자 원문 그대로) |
| `classification` | `category`(feature/fix/refactor/config/docs/investigation), 확신도 |
| `clarification` | 다음 질문 하나와 2~4개 선택지 |
| `requirement` | 의도, 원하는 결과, 확정 사실, 가정 |
| `functional_contract.acceptance_criteria` | AC 목록(`id`, `priority`, `statement`, `verification`, `passes`) |
| `code_mapping` | 코드 영역과 경계 규칙 |
| `verification` | 명령, gate 필요 여부·사유, `escalate_after`, `evidence`, `attempts` |
| `audit` | 구현하면 안 되는 것 |

상태는 `needs_intake` → `needs_clarification` → `ready_for_routing` → `verified` 네 가지다. `req-capture` 스킬은 "P0 수용 기준(검증 명령 포함)을 지금 쓸 수 있는가"라는 하나의 술어로 승격 여부를 정하고, 쓸 수 없으면 질문을 한 번에 하나만 한다. `route` 스킬은 `ready_for_routing` REQ의 category를 고정된 표에 대조해 실행 경로(예: fix는 재현 테스트 → 수정 → 검증 명령)를 정한다. 스킬은 에이전트에게 주는 지침이며 코드가 이 흐름을 강제하지는 않는다.

## 두 파서

같은 YAML 파일을 두 수준으로 읽는다. 둘 다 범용 YAML 파서가 아니라 템플릿 형태만 지원하는 제한된 파서다.

| | 부분 필드 파서 | 엄격한 실행 계약 파서 |
| --- | --- | --- |
| 위치 | `core/domain/requirement-fields.mjs`의 `fieldBlock` | `modules/requirements/domain.mjs`의 `parseContract` |
| 사용처 | 문맥 팩 | 계약 해시(`loadContract`) |
| 일부 필드만 있는 REQ | 허용 | AC가 비어 있으면 거절 |
| 반환 | 필드 블록 원문 | `req_id`, `status`, 정규화한 AC 목록, scope 블록 원문 |

공통으로 거절하는 것: 두 칸 들여쓰기가 아닌 mapping, 같은 필드의 중복, YAML alias/anchor. 엄격 파서는 여기에 더해 다음을 요구한다.

- 최상위 키는 plain mapping key이고 중복이 없어야 한다. NUL이나 탭 들여쓰기는 거절한다.
- `metadata.req_id`가 파일명 slug와 같고, `metadata.status`가 네 상태 중 하나여야 한다.
- `acceptance_criteria`는 정규 block list여야 하고, 항목마다 `id`·`statement`·`verification`이 비어 있지 않아야 한다. 허용 필드는 `id`, `priority`, `statement`, `verification`, `passes`뿐이다. AC ID는 중복될 수 없고, `priority`는 P0/P1/P2, `passes`는 `null`/`true`/`false`만 받는다.
- scalar는 plain, 작은따옴표, 큰따옴표(JSON escape), `|`·`>` 블록만 지원한다. `null`, `true`, 숫자처럼 문자열이 아닌 의미로 읽힐 plain 값은 거절한다.

문법을 좁게 받는 이유는 AC나 검증 명령을 조용히 잘못 읽고 계약 해시를 만드는 것보다 실패하는 편이 안전하기 때문이다.

## 계약 해시

`loadContract(store, reqId)`는 다음 JSON의 SHA-256을 계약 해시로 쓴다.

```text
{ req_id, criteria: [정규화한 AC의 id·statement·verification], scope: [선택한 scope 블록 원문] }
```

scope 블록은 `requirement.user_intent`, `desired_outcome`, `confirmed_facts`, `assumptions`, `code_mapping.boundary_rules`, `audit.must_not_implement`, `verification.commands`, `verify_gate_required`, `verify_gate_reason`, `escalate_after`다. 따라서 승인된 범위나 gate 설정을 바꾸면 해시가 바뀌지만, AC의 `passes`, `verification.evidence`·`attempts`, 상태 변경은 해시를 바꾸지 않는다. 진행 기록을 남겨도 "승인된 계약"의 정체성은 유지된다.

REQ 파일 읽기(`requirementFiles`)는 symlink나 일반 파일이 아닌 대상을 거절하고, 1 MiB 이하의 엄격한 UTF-8만 받으며, BOM 하나를 소비하고 CRLF만 LF로 바꾼다.

## 소스 상태 해시

`sourceState(store, { reqId })`는 작업 대상 소스의 지문을 만든다.

1. `git ls-files --cached --others --exclude-standard`로 추적 파일과 무시되지 않은 새 파일을 모은다. 프로젝트 루트는 Git 최상위 디렉터리와 같아야 한다. Git 검사는 `core.fsmonitor=false`, 5초 timeout으로 실행한다.
2. 선택한 REQ 파일, `.git`·`node_modules` 아래, `.harness/handoff/` 아래는 제외한다. 파일은 최대 10,000개다.
3. 파일마다 `[path, kind, mode, length]` 헤더와 내용을 해시에 넣는다. kind는 `file`, `symlink`(링크 대상 문자열), `missing`(삭제된 추적 파일)이다. symlink는 따라가지 않고, symlink 조상은 거절한다.
4. 전체 입력은 64 MiB를 넘을 수 없다. 읽는 도중 크기·mode·시각이 바뀌면 `Source input changed during read`로 실패한다. 길이를 믿을 수 없는 큰 가상 파일은 임시 spool 파일(`0600`)에 먼저 복사해 실제 길이를 잰다.

결과는 `{ hash, head, files }`다. Git HEAD는 출처 기록일 뿐 해시 입력이 아니므로, 같은 파일 내용이면 커밋이나 체크아웃 위치가 달라도 해시가 같다. 반대로 커밋하지 않은 수정과 새 파일은 해시에 반영된다.

## 공개 진입점

`modules/loop/contract.mjs`가 `loadContract(root, reqId)`와 `sourceState(root, options)`를 파일·Git 어댑터와 묶어 내보낸다. 현재 이를 호출하는 CLI는 없고, 테스트와 골든 생성 스크립트(`scripts/requirements-node-goldens.mjs`)가 쓴다([실행 기반 요소](execution-foundations.md)).

## 검증

```sh
node --test tests/loop-contract.test.mjs tests/requirement-reader.test.mjs
node scripts/requirements-node-goldens.mjs --check
```

`tests/loop-contract.test.mjs`는 해시가 바뀌는 필드와 바뀌지 않는 필드, 중복·누락 AC 거절, 1 MiB·symlink 거절, dirty·untracked 포함과 REQ·handoff 제외, HEAD 독립성, 64 MiB 경계를 확인한다. `contracts/requirements/node-v1`은 같은 동작의 실제 Node 결과를 골든으로 고정한다([골든 계약 fixture](../testing/contracts-and-goldens.md)).

## 관련 페이지

- [문맥 팩과 선택형 스킬](context-pack.md)
- [실행 기반 요소](execution-foundations.md)
- [공통 규칙·스킬 미러·규칙 설치와 훅](rules-skills-hooks.md)
- [골든 계약 fixture](../testing/contracts-and-goldens.md)
