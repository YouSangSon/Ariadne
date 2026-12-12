# 필요한 스킬만 읽고 실행 기록으로 비교하기

[English](harness-engineering-adoption.en.md)

Ariadne는 두 기능을 제공한다. 필요한 로컬 스킬만 골라 문맥에 넣는 선택적 로딩, 그리고 이미 기록한 실행을 조건별로 비교하는 오프라인 평가다. 외부 스킬이나 저장소를 설치하지 않고, 자동 실행기를 켜지 않으며, 기존 사용자 지시·권한·필수 검증을 그대로 둔다. 아래 [출처](#출처와-적용-판단) 표의 공개 저장소들에서 기법을 참고해 독자적으로 구현했다.

## 사용 방법

대상 프로젝트의 `skills/<이름>/SKILL.md`에서 이름과 설명을 먼저 확인한다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs skills --root /path/to/project
```

결과의 `selection` 값을 복사해 필요한 스킬만 문맥에 넣는다. 아래 `선택값`은 목록이 반환한 `이름@64자리SHA256`으로 바꾼다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs context --root /path/to/project \
  --req my-task --skill 선택값 --budget standard
```

`--skill`을 반복하면 여러 스킬을 고를 수 있다. 고르지 않은 스킬의 본문은 읽어 넣지 않는다. `--req`는 요구사항 문서가 있을 때 지정한다. 선택한 본문이 바뀌면 다시 골라야 하며, 잘못된 옵션은 무시하지 않고 실패한다. 스킬 본문과 필수 요구사항이 함께 예산을 넘으면 stdout을 비운 채 실패한다. 스킬 지시의 일부만 잘라 넣지 않는다.

실행 기록 비교는 별도 명령이다.

```sh
node bin/Ariadne.mjs eval compare --file evaluation/comparison-example.json
```

예제는 **합성 데이터**다. CLI 사용법과 집계 규칙을 보여 줄 뿐 실제 모델의 품질이나 토큰 절약을 측정한 결과가 아니다. 실제 비교에는 같은 과제의 실행·검증 기록과 공급자가 관측한 사용량이 필요하다. 입력 형식은 [평가 README](../evaluation/README.md)에 있다.

## 구조와 선택 이유

외부 스킬을 통째로 설치하면 호스트별 도구·모델·승인 규칙이 섞이고 읽을 문맥도 늘어난다. 링크 목록만 두면 사용자가 다시 조사하고 손으로 비교해야 한다. 그래서 기존 `modules/context`와 `evaluation`에 독립된 로컬 기능을 넣었다. 새 서비스·DB·프레임워크는 추가하지 않았다.

| 판단 | 구현 | 이유와 한계 |
| --- | --- | --- |
| 스킬 발견 | `skillCatalog`가 메타데이터와 선택 해시를 반환 | 필요한 본문만 고른다. 자동 관련성 분류나 추천 정확도는 보장하지 않는다 |
| 내용 고정 | `skillSelection`이 이름과 SHA-256을 검증하고 같은 읽기 결과를 표시 | 선택 뒤 바뀐 내용을 찾아낸다. 해시는 안전성·저작권 허가·사용자 승인의 증명이 아니다 |
| 문맥 조립 | `buildPack`과 `renderPack`의 기존 필수 예산 안에 본문 전체를 포함 | 목표·제약·검증을 보존한다. 글자 수는 모델 토큰 수가 아니다 |
| 실행 비교 | `compareRuns`가 같은 사례를 양쪽 변형에 연결 | 다른 입력·모델·환경이나 빠진 기록을 개선으로 오인하지 않는다. 기록 자체의 진실성은 인증하지 않는다 |
| 비용 판정 | 실패·오류·재시도를 포함한 전체 사용량을 집계 | 빠진 사용량을 0으로 바꾸지 않는다. 성공이 없으면 성공당 비용을 정의하지 않는다 |
| 권한 | 선택한 내용은 신뢰하지 않는 참고 자료 | `allowed-tools`, 모델명, 명령문이 권한이나 실행 설정을 바꾸지 않는다 |

### 스킬 파일 지원 범위

`modules/context/skills.mjs`는 `name`과 `description`의 한 줄짜리 일반·따옴표 문자열만 읽는다. 폴더 이름과 `name`이 같아야 한다. 필수 필드 중복, alias, anchor, block scalar, 여러 줄 표현은 거절한다. 전체 YAML 파서나 Agent Skills 명세 전체를 구현한 것이 아니며, 나머지 필드는 실행 설정으로 해석하지 않는다.

카탈로그는 `skills` 바로 아래 항목을 최대 100개 검사한다. 스킬 하나는 최대 64 KiB, 선택은 최대 20개다. `scripts`와 `references`를 자동으로 읽거나 실행하지 않는다. 목록은 본문을 출력하지 않지만 해시를 계산하려고 파일 바이트를 내부에서 읽는다. 설명과 본문의 비밀 값은 기존 scrub 규칙으로 가린다. 해시는 scrub 전 원문 바이트를 식별한다.

파일 어댑터는 기존 `readProjectText`를 다시 쓴다. 정적 symlink, 보호 경로, 잘못된 UTF-8, 너무 큰 파일을 거절한다. 신뢰할 수 있는 로컬 작업 공간을 전제로 하며, 다른 프로세스가 조상 디렉터리를 동시에 바꾸는 공격까지 막는 OS sandbox는 아니다. 목록을 본 뒤 실제로 고르기까지 내용이 바뀌면 새로 읽은 해시로 찾아낸다.

규칙 설치본도 `lib/skill-catalog.mjs`와 context의 직접·간접 의존 파일을 manifest로 관리한다. 설치본에서 `node <prefix>/lib/skill-catalog.mjs --root <project>`와 context 명령을 실행할 수 있다. 제거할 때 사용자 스킬이나 다른 파일은 지우지 않는다.

### 실행 비교의 신뢰 경계

`case_id` 하나는 과제 하나의 반복 회차 하나다. 같은 사례와 변형의 중복 기록은 거절하고, 반복 실험에는 새 `case_id`를 쓴다. 각 기록의 `attempts`에는 재시도까지 넣으며, 마지막 시도의 결과가 보고된 최종 결과다. pass에는 검증 결과의 `evidence_sha256`이 필요하지만, 그 해시만으로 검증이 실제로 실행됐다고 인증하지는 않는다.

비교 조건은 입력·검사기·환경의 해시, 모델, effort다. 빠진 값끼리는 같다고 보지 않는다. 양쪽 사례 집합이 다르거나 한 변형 안에 하네스 해시가 섞이면 비교할 수 없다고 판정한다. 같은 해시는 같다고 보고된 조건일 뿐, 하네스 말고 다른 변수가 모두 통제됐다는 인과 증명이 아니다.

알려진 과제의 오류·timeout·미확정 결과도 비용과 결과 분모에 남는다. 입력 토큰·출력 토큰·비용은 서로 독립된 관측값이다. 하나라도 빠진 지표는 그 집합 전체를 `null`로 두고 coverage로 범위를 보고한다. 공급자의 input·output 정의를 따라 기록하며, cached·reasoning처럼 겹칠 수 있는 하위 필드를 다시 더하지 않는다. 결과는 기술적 집계이며 자동 승자 선정·통계적 우월성·실제 절약률을 보장하지 않는다.

## 검증

`tests/skill-catalog.test.mjs`가 스킬 목록·선택·문맥 조립을, `tests/evaluation-compare.test.mjs`가 실행 비교를 검사한다. 두 테스트는 `node scripts/verify.mjs`에 포함된다. 실제 모델 사용량과 실사용 품질은 평가하지 않았다.

## 출처와 적용 판단

아래 저장소의 README와 구현·명세 파일을 읽고 기법만 참고했다. 외부 코드·스킬 본문·목록 데이터는 포함하지 않았다. 라이선스 열은 검토 당시 확인한 내용이며, 전이 의존성이나 수집된 콘텐츠 전체의 재사용 허가를 보장하지 않는다. 별 수나 목록 등재는 품질 근거로 쓰지 않았다.

| 저장소 | 라이선스 | 참고한 파일과 적용 판단 |
| --- | --- | --- |
| [anthropics/skills](https://github.com/anthropics/skills) | 개별 적용(skill-creator는 Apache-2.0) | `skills/skill-creator/SKILL.md`. 메타데이터 → 본문 → 참고 자료 순의 단계적 읽기와 기준선 비교를 채택했다. 문서 스킬 전체가 같은 라이선스라고 가정하지 않는다 |
| [obra/superpowers](https://github.com/obra/superpowers) | MIT | `skills/verification-before-completion/SKILL.md`. 완료 주장에 실행 근거를 요구하는 원칙을 유지한다. 이미 유효한 전체 검사를 매번 다시 실행하는 정책은 가져오지 않았다 |
| [VoltAgent/awesome-agent-skills](https://github.com/VoltAgent/awesome-agent-skills) | MIT | `CONTRIBUTING.md`. 후보 링크 목록이다. 발견 경로로만 쓰고 연결 대상의 품질·허가는 따로 확인한다 |
| [agentsmd/agents.md](https://github.com/agentsmd/agents.md) | MIT | `components/FAQSection.tsx`. 가까운 지침과 사용자 지시의 범위를 존중한다. 문서 설명을 모든 호스트의 실제 강제 동작으로 확대하지 않는다 |
| [coleam00/context-engineering-intro](https://github.com/coleam00/context-engineering-intro) | MIT | `PRPs/templates/prp_base.md`. 목표·필수 자료·완료 기준·검증을 기존 REQ에 둔다. 별도 PRP 원본을 만들어 이중 관리하지 않는다 |
| [PatrickJS/awesome-cursorrules](https://github.com/PatrickJS/awesome-cursorrules) | CC0-1.0 | `rules/anti-overengineering.mdc`. 규칙 콘텐츠의 선택적 적용에 참고했다. 모든 규칙을 전역에 합치거나 Cursor 전용 globs를 강제하지 않는다 |
| [disler/claude-code-hooks-mastery](https://github.com/disler/claude-code-hooks-mastery) | 루트 LICENSE를 확인하지 못함 | `.claude/hooks/pre_tool_use.py`. 실행 전·후·압축 전 구분만 참고했다. 오류 시 허용 처리와 동시성 없는 로그 전체 재작성은 가져오지 않았다 |
| [kenryu42/cc-safety-net](https://github.com/kenryu42/cc-safety-net) | MIT | `src/core/policy/merge.ts`. 상위 보호를 약화하지 않는 선택적 정책과 분석 한도를 참고했다. tightenOnly 기본값이 false임을 구분하며 새 셸 분석기는 도입하지 않았다 |
| [VoltAgent/awesome-claude-code-subagents](https://github.com/VoltAgent/awesome-claude-code-subagents) | MIT | `categories/09-meta-orchestration/context-manager.md`. 역할별 파일 소유권과 입출력 설명을 참고했다. 모델·도구 선언을 실제 권한이나 실행 기능으로 옮기지 않는다 |
| [wshobson/agents](https://github.com/wshobson/agents) | MIT | `docs/plugin-eval.md`. 정적 검사와 과제 수행 검증을 나누는 계약을 채택했다. 실험적 LLM judge를 품질 인증으로 쓰지 않는다 |
| [davila7/claude-code-templates](https://github.com/davila7/claude-code-templates) | MIT(수집 요소는 별도 확인) | `cli-tool/src/validation/validators/ProvenanceValidator.js`. 구조 검사와 출처 검사를 나누는 방식을 참고했다. 자동 설치와 오래된 모델 allowlist는 가져오지 않았다 |
| [anthropics/claude-quickstarts](https://github.com/anthropics/claude-quickstarts) | MIT | `managed-agents/daily-brief/agents/daily-brief/agent.md`. 읽지 못한 자료와 빈 자료를 구분하고, 전달을 확인한 뒤 진행 상태를 갱신하는 원칙을 참고했다. prompt 예제를 실행 보장으로 표현하지 않는다 |
| [snarktank/ralph](https://github.com/snarktank/ralph) | MIT | `ralph.sh`. 작은 작업 단위와 외부 진행 기록 원칙을 유지한다. 권한 우회 플래그, 무조건 반복, 완료 문자열 grep은 거절했다 |
| [openai/symphony](https://github.com/openai/symphony) | Apache-2.0 | `elixir/lib/symphony_elixir/workflow_store.ex`. 검증한 뒤 설정을 교체하는 스냅샷 원칙을 참고했다. 분산 orchestrator는 도입하지 않았다 |
| [harbor-framework/harbor](https://github.com/harbor-framework/harbor) | Apache-2.0 | `src/harbor/models/trial/result.py`. 과제 checksum·검사기·실패·nullable 사용량을 실행 비교에 반영했다. Python 프레임워크와 컨테이너는 추가하지 않았다 |
| [harbor-framework/terminal-bench](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 | `tasks/heat-pump-warranty/tests/test_scoring.py`. 비코딩 과제의 출처 우선순위와 정확한 근거 집합 검사를 참고했다. 공개 과제·정답과 Docker 스택은 복사하지 않았다 |
| [QoderAI/better-harness](https://github.com/QoderAI/better-harness) | MIT | `packages/harness/src/experiment/axis.ts`. 입력·모델·환경의 비교 자격 판정을 채택했다. 비용 누락을 0으로 바꾸는 집계 동작은 따르지 않고 `null`을 유지한다 |
| [walkinglabs/learn-harness-engineering](https://github.com/walkinglabs/learn-harness-engineering) | MIT | `docs/en/lectures/lecture-13-loop-engineering/code/loop-state-template.md`. 성공·실패·부분 결과·수동 중단 분류를 참고했다. 교육 예제의 mock 답과 고정 confidence는 근거에서 뺐다 |
| [ai-boost/awesome-harness-engineering](https://github.com/ai-boost/awesome-harness-engineering) | CC0-1.0 | `templates/HARNESS_CHECKLIST.md`. 평가 기준과 구성 요소 제거 조건을 참고했다. 링크 응답 확인을 기능 검증으로 해석하지 않는다 |
| [hesreallyhim/awesome-claude-code](https://github.com/hesreallyhim/awesome-claude-code) | CC BY-NC-ND 4.0 | `resources/resource_utils.py`. 목록의 마지막 점검과 stale 구분만 참고했다. 목록 설명·데이터·코드는 복제하지 않는다 |

Agent Skills [명세](https://agentskills.io/specification)는 단계적 읽기의 참고 자료다. 메타데이터를 한 줄로 제한한 것은 Ariadne 자체 계약이다.
