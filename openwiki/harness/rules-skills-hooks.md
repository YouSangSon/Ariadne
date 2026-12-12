---
type: component
title: 공통 규칙·스킬 미러·규칙 설치와 훅
description: core/AGENTS.core.md 규칙 원본, skills 원본과 .claude/.agents 생성 미러의 생성·일치 검사, install-rules/uninstall 매니페스트, adapt 적용·제거, 선택형 훅(commit-message, handoff-check, session-start)과 커밋 REQ 불변식을 설명한다.
tags: [integration, rules, skills, mirrors, hooks, commit-invariant]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-3ca77b0dcb77389fdcab5b0f
    resource: repo://core/AGENTS.core.md
  - id: openwiki-source-2c9c34cd55d9dc4ca80357f4
    resource: repo://core/application/verification.mjs
  - id: openwiki-source-58b5958000ef05fa22b72aa5
    resource: repo://core/domain/commit.mjs
  - id: openwiki-source-40cac0875e978e953e5a371f
    resource: repo://core/domain/verification.mjs
  - id: openwiki-source-cf70a17291b7eb38dabcf3fb
    resource: repo://hooks/commit-message.mjs
  - id: openwiki-source-f4b2ab344dceae2b066e89b8
    resource: repo://hooks/handoff-check.mjs
  - id: openwiki-source-4b83a5a8efe4f1060369ad74
    resource: repo://hooks/hook-io.mjs
  - id: openwiki-source-6b444973381623feb687d6e4
    resource: repo://hooks/session-start.mjs
  - id: openwiki-source-be3c58d22aecabed3247563d
    resource: repo://lib/caps.mjs
  - id: openwiki-source-2829f01d8f99ead6655ffe86
    resource: repo://modules/integration/application.mjs
  - id: openwiki-source-5ac61fc55caa2db198f486d8
    resource: repo://modules/integration/domain.mjs
  - id: openwiki-source-a2fb691c2fc64f93061b6911
    resource: repo://modules/integration/files.mjs
  - id: openwiki-source-906a0dc533a14c94a423bd35
    resource: repo://samples/settings.claude.json
  - id: openwiki-source-dfe920ac0bde11402490d7ea
    resource: repo://scripts/install.mjs
  - id: openwiki-source-f4f991ecc5204b4c7746cfe4
    resource: repo://scripts/uninstall.mjs
  - id: openwiki-source-2d8f0cd0ba6772044de554d0
    resource: repo://scripts/verify.mjs
  - id: openwiki-source-3250adf0f91fdd67fa453ac4
    resource: repo://tests/adapt.test.mjs
  - id: openwiki-source-9fa20bb9d4f8c57c1d517368
    resource: repo://tests/install-pointer.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 공통 규칙·스킬 미러·규칙 설치와 훅

Integration 영역(`modules/integration`)은 Ariadne의 규칙과 스킬을 에이전트가 읽는 위치로 옮기는 일을 맡는다. 원칙은 **원본은 하나(SSOT)이고 나머지는 생성물**이다. 생성물을 직접 고치지 않고 원본을 고친 뒤 다시 생성한다.

| 원본 | 생성물 | 생성·검사 명령 |
| --- | --- | --- |
| `core/AGENTS.core.md` | 설치본 `~/.harness/core/AGENTS.core.md`, 선택한 전역 포인터 | `Ariadne install-rules` |
| `skills/<name>/SKILL.md` | `.claude/skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md` | `generate-mirrors`, `check-mirror` |
| adapt 블록 본문(코드) | 대상 프로젝트 `AGENTS.md`의 마커 블록, `CLAUDE.md` 첫 줄 | `adapt-apply`, `adapt-remove` |

## 공통 규칙 원본

`core/AGENTS.core.md`는 모든 프로젝트에 적용할 코어 규칙이다. 우선순위는 사용자 지시 → 프로젝트 `AGENTS.md` → 코어 규칙 순이며, wrapper는 우선순위가 없다. 내용은 REQ-first 커밋 규칙, 검증 순서, evidence 없는 완료 금지, 실패 분류와 재시도 기준, 비밀은 `.env`에만 둔다는 규칙, wrapper·마커 블록 직접 수정 금지, `CLAUDE.md`는 symlink가 아니라 `@AGENTS.md` 한 줄 브리지만 쓴다는 규칙이다. `check-mirror`는 이 파일이 150줄을 넘으면 실패한다.

## 스킬 미러

`skills/`에는 `adapt`, `context`, `handoff`, `req-capture`, `route` 다섯 스킬이 있다.

- `generateMirrors`는 `skills/` 아래 `SKILL.md`가 있는 디렉터리마다 `.claude`와 `.agents` 두 곳에 미러를 쓴다. 미러는 원본 frontmatter 바로 뒤에 `<!-- generated: mirror of skills/<name>/SKILL.md | sha256:<앞 12자> — 직접 수정 금지 -->` 주석을 넣은 것이다. 이미 같으면 건너뛴다.
- 원본에 YAML frontmatter가 없으면(1행이 `---`가 아니면) 생성이 실패한다. 에이전트 런타임이 frontmatter로 스킬을 인식하기 때문이다.
- `checkMirrors`는 미러가 없거나, 1행이 `---`가 아니거나, 기대한 내용과 한 글자라도 다르면 오류를 낸다. 이 검사는 `scripts/verify.mjs`의 `check-mirror` 단계다.

```sh
node scripts/generate-mirrors.mjs
node scripts/check-mirror.mjs
```

## 규칙 설치와 제거

`Ariadne install-rules [--prefix path] [--global-pointer]`는 `scripts/install.mjs`를 실행한다. 기본 prefix는 `~/.harness`다.

1. `core`, `skills`, `templates` 아래 모든 파일과, 문맥 팩 실행에 필요한 런타임 파일(`lib/context-pack.mjs`, `lib/skill-catalog.mjs`, `lib/budget.mjs`, `lib/scrub.mjs`, `modules/context/*`, 요구 필드 파서, 프로젝트 파일 어댑터)을 복사한다. 바이트가 같으면 `skipped`, 다르면 `updated`, 없으면 `created`다.
2. `--global-pointer`를 줄 때만 사용자 전역 지침 파일을 바꾼다. Claude용 `~/.claude/CLAUDE.md`에는 설치본 코어 파일을 가리키는 `@<경로>` 한 줄을, Codex용 `~/.codex/AGENTS.md`에는 코어 내용 사본을 `<!-- harness:begin v0.1.0 -->` … `<!-- harness:end -->` 마커 블록으로 넣는다. 기존 파일은 처음 바꿀 때 `<prefix>/backup/`에 백업한다. 플래그가 없으면 전역 파일을 건드리지 않는다.
3. 설치한 파일 목록과 포인터 복원 기록을 `<prefix>/manifest.json`에 쓴다. 재설치해도 처음 백업 기록을 유지한다.

`node scripts/uninstall.mjs [--prefix path]`는 manifest를 읽어 포인터를 백업으로 되돌리거나(새로 만든 파일이면 삭제) manifest에 적힌 파일만 지우고, 비게 된 상위 디렉터리를 정리한다. manifest가 없으면 오류로 종료한다. manifest에 없는 파일은 보존한다.

## adapt: 대상 프로젝트 적용

`adapt` 스킬은 프로젝트의 검증 명령을 실제 파일에서 감지하고, 없으면 사용자에게 질문 하나로 확인한 뒤 스크립트를 호출하도록 안내한다.

```sh
node scripts/adapt-apply.mjs --target <project> --verify-cmd "<command>"
node scripts/adapt-remove.mjs --target <project>
```

`applyAdapt`의 동작:

- `AGENTS.md`에 마커 블록을 만들거나 기존 블록만 교체한다. 블록에는 코어 규칙 위치와 요지, 프로젝트 검증 명령, 파일 줄 수 상한, REQ 위치가 들어간다. 마커 밖 사용자 내용은 보존한다.
- 줄 수 상한은 `lib/caps.mjs`의 `computeCaps`로 계산한다. 기존 파일은 현재 최대 줄 수의 110%(올림), 새 파일은 314줄이다. 대상은 `node_modules`·`.git`·`dist`·`build`·`.harness`를 제외한 소스 확장자 파일이다.
- `CLAUDE.md`가 없으면 `@AGENTS.md`로 만들고, 있으면 첫 줄이 `@AGENTS.md`가 아닐 때만 맨 앞에 넣는다.
- 처음 수정하는 파일은 `.harness/backup/<path>.bak`에 백업하고, 만든 파일과 수정한 파일을 `.harness/adapt-manifest.json`에 기록한다. 다시 실행해도 변경이 없으면 `skipped`다.

`removeAdapt`는 만든 파일을 지우고, 수정한 파일을 백업에서 복원하고, 백업과 manifest를 지운 뒤 빈 `.harness`만 정리한다. 사용자가 만든 `.harness/reqs/`는 남는다.

## 선택형 훅

훅은 **조기 경보**이며 최종 강제선이 아니다. `samples/settings.claude.json`은 opt-in 견본이고 자동으로 설치되지 않는다. 사용하려면 프로젝트 `.claude/settings.json`에 직접 복사한다. 모든 훅은 `hooks/hook-io.mjs`의 공통 입출력을 쓰며, stdin이 깨진 JSON이면 통과(fail-open)하고 결과를 `<root>/.harness/audit.jsonl`에 한 줄씩 기록한다. 감사 기록 실패는 훅을 멈추지 않는다.

| 훅 | 이벤트 | 동작 | 종료 코드 |
| --- | --- | --- | --- |
| `commit-message.mjs` | PreToolUse(Bash) | `git … commit -m "…"` 메시지를 검사 | 위반 시 2(차단), 그 외 0 |
| `handoff-check.mjs` | Stop | 오늘 수정된 `.harness/handoff/LATEST.md`가 없으면 경고 | 항상 0 |
| `session-start.mjs` | SessionStart | `~/.harness/manifest.json` 버전이 저장소 `VERSION`(`0.1.0`)과 다르면 재설치 권고 | 항상 0 |

`handoff-check`는 `stop_hook_active`가 참이면 바로 끝난다. 이 검사가 없으면 Stop 훅이 반복 호출될 수 있다.

## 커밋 REQ 불변식

`core/domain/commit.mjs`의 `checkCommitCommand`가 커밋 명령 검사 규칙이다.

- `git`과 `commit`이 없는 명령, `-m` 없이 `-F`나 에디터로 쓰는 커밋은 검사하지 않는다.
- `--no-verify`는 거절한다.
- 제목은 `feat|fix|refactor|docs|test|chore|perf|ci|style|build` conventional 형식이어야 하고 70자 이하여야 한다.
- 메시지에 `REQ: <slug>` 또는 `REQ: none (<사유>)` 줄(`REQ_LINE`)이 있어야 한다.

훅은 `-m` 메시지만 보므로 우회할 수 있다. 그래서 같은 `REQ_LINE`을 `scripts/verify.mjs`의 `commit-req-invariant` 단계가 최근 20개 커밋에 다시 적용한다. Dependabot 고정 서명이 있는 커밋만 예외다([검증 게이트와 CI](../testing/verification-and-ci.md)).

## 검증

```sh
node --test tests/hooks.test.mjs tests/adapt.test.mjs tests/generators.test.mjs tests/install-pointer.test.mjs
```

테스트는 임시 디렉터리와 임시 HOME에서 실행한다. 미러 변조 검출과 재생성 복구, 코어 150줄 상한, install 멱등성, uninstall이 manifest 밖 파일을 보존하는지, adapt 왕복 후 트리가 원래대로 돌아오는지, 전역 포인터의 백업·복원, 훅의 차단·통과·fail-open을 확인한다.

## 관련 페이지

- [문맥 팩과 선택형 스킬](context-pack.md)
- [REQ 문서와 실행 계약](requirements.md)
- [운영 가이드](../operations/guide.md)
- [검증 게이트와 CI](../testing/verification-and-ci.md)
