---
type: component
title: 루트 CLI와 제품 생명주기
description: bin/Ariadne.mjs가 하위 명령을 commandPlan으로 라우팅하는 방식과 setup/build/test/verify 생명주기 단계, 모듈 선택, 검증 시 환경 변수 제거, 자식 프로세스의 시그널·종료 코드 처리를 설명한다.
tags: [cli, lifecycle, module-selection, process]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-141656cb98e8b84eee866655
    resource: repo://bin/Ariadne.mjs
  - id: openwiki-source-3fd321956fc62b0748b0b294
    resource: repo://bin/code.mjs
  - id: openwiki-source-bdc5fd4c440adf224ed390f6
    resource: repo://core/application/product.mjs
  - id: openwiki-source-5c96afae607750081dacf05f
    resource: repo://core/domain/product.mjs
  - id: openwiki-source-aa65664551fd7d310e60a01e
    resource: repo://lib/command.mjs
  - id: openwiki-source-2e0d0446bfac7989155ea9f2
    resource: repo://lib/module-selection.mjs
  - id: openwiki-source-68b30d880a7c3f2940227c2d
    resource: repo://scripts/product.mjs
  - id: openwiki-source-2d8f0cd0ba6772044de554d0
    resource: repo://scripts/verify.mjs
  - id: openwiki-source-2d644c2596218f06e63c98b5
    resource: repo://tests/product-cli.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 루트 CLI와 제품 생명주기

Ariadne의 모든 사용자 명령은 `bin/Ariadne.mjs` 하나로 들어온다. `package.json`의 `bin`도 `Ariadne → bin/Ariadne.mjs` 하나만 등록한다. 런처는 판단을 하지 않고, 순수 함수 `commandPlan`(`core/domain/product.mjs`)이 만든 계획대로 다른 Node 스크립트를 자식 프로세스로 실행한다. 이렇게 나누면 라우팅 규칙을 프로세스 없이 테스트하고, Go 구현과 골든 fixture로 대조할 수 있다.

## 명령 라우팅

`commandPlan(command, args, codeCommand)`는 다음 형태의 계획을 반환한다.

| 명령 | 실행 대상 | 비고 |
| --- | --- | --- |
| 인자 없음, `--help`, `-h`, `help` | 도움말 출력 | `kind: 'help'` |
| `setup`, `verify` | `scripts/product.mjs` | 체크아웃 루트를 작업 디렉터리로 사용 |
| `context` | `lib/context-pack.mjs` | 호출한 디렉터리 유지 |
| `skills` | `lib/skill-catalog.mjs` | 호출한 디렉터리 유지 |
| `eval compare` / `eval memory-ablation` | `evaluation/compare-cli.mjs` / `memory-ablation-cli.mjs` | 그 외 하위 명령은 오류 |
| `ontology` | `modules/ontology/cli.mjs` | |
| `install-rules` | `scripts/install.mjs` | `--root <체크아웃>`을 앞에 붙임 |
| `knowledge promote` / `knowledge index` | `modules/llm-wiki/promote.mjs` / `graph-index.mjs` | 그 외 하위 명령은 오류 |
| `code …` | `packages/code/dist/src/cli.js` | 빌드 필요(`module: 'code'`) |
| `memory init` | `packages/memory/dist/src/cli.js`를 같은 프로세스에서 import | `kind: 'memory-init'` |
| `memory backup-create` | `sh packages/memory/scripts/create-backup.sh` | 패키지 디렉터리에서 실행 |
| `memory serve`·`worker`·`mcp`·`migrate`·`backup-verify`·`restore-smoke` | `packages/memory/dist/...`의 해당 진입점 | 빌드 필요 |
| 그 밖의 `memory …` | `packages/memory/dist/src/cli.js` | `pack`, `remember`, `reindex` 등 |

하위 명령 이름 조회(`eval`, `knowledge`, `memory`)는 `Object.hasOwn`으로 자기 속성만 본다. 그래서 `toString`, `constructor`, `__proto__` 같은 상속 속성 이름은 `eval`·`knowledge`에서 알 수 없는 이름 오류가 되고, `memory`에서는 일반 메모리 CLI로 그대로 전달된다. `tests/product-cli.test.mjs`가 이 동작을 고정한다.

`code install-agent`와 `code install-hook`에는 `--command`가 없으면 `bin/code.mjs` 경로를 붙이고, `install-agent`에는 `--name ariadne-code`도 기본으로 붙인다. `bin/code.mjs`는 argv에 `code`를 끼워 넣은 뒤 `bin/Ariadne.mjs`를 import하는 얇은 진입점이다. 기존 훅 계약이 실행 파일 하나만 받기 때문에 셸 문자열 없이 하위 명령을 전달하려고 이렇게 한다.

## 런처 실행 흐름

1. `commandPlan`이 계획을 만든다. 알 수 없는 명령이면 예외가 난다.
2. 계획에 `module`이 있으면 `built()`가 빌드 산출물(`dist/...`)이 있는지 확인한다. 없으면 `Run Ariadne setup --modules <module>` 안내와 함께 실패한다.
3. `memory-init`은 같은 프로세스에서 모듈을 import하고 `runCli`를 호출한다. 이때 런타임 디렉터리는 `packages/memory`, env 파일은 체크아웃 루트의 `.env`다.
4. 그 외에는 `runCommand`로 자식 프로세스를 띄운다. `node` 명령은 현재 Node 실행 파일(`process.execPath`)로 바꾼다. `cwd`가 지정된 계획만 체크아웃 기준 디렉터리에서 실행하고, 나머지는 호출한 디렉터리를 그대로 쓴다.
5. 예외 메시지는 `scrub()`으로 비밀 패턴을 치환해 `Ariadne: …`로 출력하고 종료 코드 2를 남긴다.

런처는 외부 모델을 고르지 않는다. 메모리 설정은 `node --env-file=<체크아웃>/.env bin/Ariadne.mjs memory …`처럼 호출하는 쪽이 넘긴다.

## 자식 프로세스와 시그널

`lib/command.mjs`의 `runCommand`는 `stdio: 'inherit'`로 자식을 띄우고, 부모가 받은 `SIGINT`·`SIGTERM`을 자식에게 전달한다. 자식이 닫힐 때까지 부모는 종료하지 않는다. 정상 종료면 자식의 종료 코드를, 시그널로 끝나면 `128 + 시그널 번호`를 돌려준다. 시그널 리스너는 자식이 닫히거나 spawn 오류가 나면 해제된다.

## 제품 생명주기: setup·build·test·verify

`npm run setup|build|test|verify`는 `scripts/product.mjs`를 실행한다. 이 스크립트는 action 이름을 검사하고, `selectModules`로 모듈을 고르고, `lifecycleEnvironment`로 환경을 만든 뒤 `runProduct`에 실행·보고 포트를 넘긴다.

`lifecycleSteps(action, modules)`가 만드는 단계는 다음과 같다.

| action | 단계 |
| --- | --- |
| `setup` | 선택한 패키지마다 `npm ci` → 모든 패키지 `npm run build` |
| `build` | 선택한 패키지마다 `npm run build` |
| `test` | `node scripts/verify.mjs --modules …` → memory `typecheck`·`test --maxWorkers=1` → code `test` |
| `verify` | `test`와 같되 memory `audit:dependencies`를 더하고 code는 `npm run verify` |

패키지 순서는 선택 순서와 관계없이 memory 다음 code다. `runProduct`는 시작 보고 후 단계를 차례로 실행하고, 처음으로 0이 아닌 상태가 나오면 그 값을 바로 반환한다. 모든 단계가 0이어야 완료 보고를 출력한다.

### 모듈 선택

`lib/module-selection.mjs`의 `selectModules`는 `--modules a,b` 또는 `--modules=a,b` 한 가지 형태만 받는다.

- 허용 이름은 `core`, `memory`, `code`, `ontology` 네 개다. 알 수 없는 이름·빈 항목·중복은 거절한다.
- `core`는 항상 맨 앞에 포함된다.
- 인자가 없으면 호출자가 준 기본값을 쓴다. 제품 생명주기의 기본값은 네 모듈 전체이고, `scripts/verify.mjs`의 기본값은 `core`, `ontology`다.

선택은 어디에도 저장되지 않는다. 이미 설치한 의존성이나 저장된 데이터를 지우지 않는다.

### 검증 환경 격리

`lifecycleEnvironment`는 환경을 복사하고 항상 `ONNXRUNTIME_NODE_INSTALL=skip`을 넣는다. `test`와 `verify`에서는 `GUARDED_ENVIRONMENT`의 9개 키(`POSTGRES_HOST`, `PGVECTOR_TEST_URL`, `AKASHA_WRITE_CONCURRENCY_TEST`, `RUN_EVAL`, `DATABASE_URL`, `ARIADNE_SMOKE_DATABASE_URL`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY`)를 제거한다. 그래서 개발자 셸에 DB URL이나 API 키가 있어도 기본 검증이 실제 DB 통합 테스트나 유료 호출로 번지지 않는다. DB 통합 검사는 CI의 별도 작업이 맡는다([검증 게이트와 CI](../testing/verification-and-ci.md)).

## 관련 테스트

- `tests/product-cli.test.mjs`: 도움말, 알 수 없는 명령의 종료 코드 2, eval 라우팅, 상속 속성 이름 처리.
- `tests/product-node-contracts.test.mjs`와 `contracts/core/product-node-v1/`: `commandPlan`·`selectModules`·`lifecycleEnvironment`·`lifecycleSteps`·`runProduct`의 실제 Node 결과를 골든으로 고정한다([골든 계약 fixture](../testing/contracts-and-goldens.md)).

## 관련 페이지

- [아키텍처 개요와 경계 검사](overview.md)
- [검증 게이트와 CI](../testing/verification-and-ci.md)
- [메모리 서비스 인터페이스·인증·운영](../memory/interfaces-and-operations.md)
- [코드 영향 분석](../code/impact-analysis.md)
- [운영 가이드](../operations/guide.md)
