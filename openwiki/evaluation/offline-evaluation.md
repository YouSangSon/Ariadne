---
type: component
title: "오프라인 평가: 제어군과 기록 비교"
description: 모델을 호출하지 않는 evaluation 영역의 세 도구(동결 suite 제어군 검사, 기록된 실행 비교 eval compare, 기억 하나의 효용 비교 eval memory-ablation)의 입력 계약, 판정 규칙, 신뢰 경계를 설명한다.
tags: [evaluation, comparison, memory-ablation, controls]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-aa41439d3b0f1e1c9e902f96
    resource: repo://evaluation/application.mjs
  - id: openwiki-source-9963004241684784d3514061
    resource: repo://evaluation/compare-cli.mjs
  - id: openwiki-source-e2030823f8c124bce8023478
    resource: repo://evaluation/comparison.mjs
  - id: openwiki-source-096ef3aefa6272e8646216a3
    resource: repo://evaluation/domain.mjs
  - id: openwiki-source-cca76b2c5e5424273e11958f
    resource: repo://evaluation/files.mjs
  - id: openwiki-source-e69ec5e68074cc8683859144
    resource: repo://evaluation/memory-ablation.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 오프라인 평가: 제어군과 기록 비교

`evaluation/`은 모델·네트워크·DB를 호출하지 않는 평가 도구 세 가지를 소유한다. 공통 원칙은 하나다. **보고서를 만들었다는 사실이 실험의 성공이나 모델 품질의 근거가 아니다.** 각 도구는 입력을 엄격히 검증하고, 측정하지 않은 값은 0이 아니라 `null`로 남긴다.

| 도구 | 진입점 | 입력 | 묻는 질문 |
| --- | --- | --- | --- |
| 제어군 검사 | `node scripts/verify-evaluation.mjs` | `evaluation/suite.json` + `suite.sha256` | 검사 도구가 알려진 오답과 정답을 구별하는가 |
| 기록 비교 | `Ariadne eval compare --file <path>` | 기록된 실행 JSON | 같은 조건의 두 변형 결과·비용이 어떻게 다른가 |
| 기억 효용 비교 | `Ariadne eval memory-ablation --file <path>` | 계획·조건·비교를 담은 JSON | 선택적 기억 하나를 넣었을 때 결과가 어떻게 바뀌었나 |

## 제어군 검사 (도구의 자가검증)

`verifyEvaluation`은 다음 순서로 동작한다.

1. `suite.json`의 원본 바이트 SHA-256이 `suite.sha256`과 같은지 확인한다. 다르면 `suite hash mismatch`로 실패한다. 입력을 의도적으로 바꿀 때만 hash를 갱신한다.
2. `validateSuite`로 구조를 검사한다. 제어군은 3~5개, 각 제어군은 프롬프트·파일 맵·reference 변경·`.mjs` 진입점·export 이름·고정 JSON 인자와 기대값·baseline 실패 ID를 가져야 한다. 파일 경로는 상위 이동이나 제어 문자를 허용하지 않는다.
3. 임시 작업 공간(`ariadne-controls-*`)을 만들고, 제어군마다 baseline과 reference(baseline 파일 위에 reference 변경을 덮은 것)를 각각 실행한다.
4. baseline은 지정한 비교 ID에서만, 정확히 그 순서로 실패해야 하고 reference는 모든 비교를 통과해야 한다.
5. 성공하면 `status: verified_fixture_controls`, `p8_quality: not_measured`와 suite hash, 제어군별 결과를 출력한다. 작업 공간은 성공·실패와 관계없이 지운다.

각 실행은 별도 Node 자식 프로세스(`--probe`)로 하며 5초 timeout, `SIGKILL`, 1 MiB 출력 상한을 둔다. 자식이 0이 아닌 코드로 끝나거나 응답 형식이 맞지 않으면 "예상한 오답"이 아니라 `invalid execution`으로 전체를 실패시킨다. 즉 baseline 함수가 값을 틀리게 반환하는 대신 예외를 던지면 도구 전체가 실패한다. 이 분류는 자가검증 전용이며, 실제 모델 산출물을 채점할 때는 예외·문법 오류를 `FAIL`로 봐야 한다. 프로세스 분리는 네트워크·비밀 접근을 막는 sandbox가 아니므로 저장소가 관리하는 신뢰 제어군만 실행한다.

## 기록 비교 (`eval compare`)

`evaluation/compare-cli.mjs`는 `--file`(필수)과 `--root`(생략 시 현재 디렉터리)만 받고 중복 옵션을 거절한다. 파일은 `readProjectText`로 읽으므로 root 안의 상대 경로여야 하고, 보호 경로·symlink·1 MiB 초과·UTF-8이 아닌 파일은 거절된다. 출력 문자열은 모두 `scrub()`을 거친다. 입력 오류는 stdout 없이 종료 코드 2다.

입력 계약(`compareRuns`의 `validate`):

- `schema_version: 1`, `baseline: "base"`, `candidate: "selected"` 고정, `runs` 최대 1000개.
- run은 `case_id`, `variant`, `identity`, `harness_sha256`, `attempts`만 가진다. 같은 `case_id`+`variant`는 중복 불가.
- `identity`는 `input_sha256`, `verifier_sha256`, `model`, `effort`, `environment_sha256`. 누락·`null`은 허용되지만 비교 불가 사유가 된다.
- `attempts`는 1~100개. `pass`는 마지막 시도에서만 허용되고, `pass`에는 `evidence_sha256`(보고된 검증 영수증 hash)이 필요하다.
- 토큰은 음이 아닌 안전 정수, `cost_usd`는 음이 아닌 유한 숫자 또는 `null`.

판정은 두 단계다. 입력이 유효하지만 짝이 없거나(`missing_pair`), identity가 비었거나 다르거나, 한 변형 안의 harness hash가 섞였거나(`inconsistent_harness`), 두 변형의 harness가 같으면(`same_harness`) `eligibility.comparable=false`와 사유를 담은 보고서를 종료 코드 0으로 낸다. 이때 `descriptive`는 `null`이다. `variants`는 모든 사례·시도의 결과 수와 사용량을 집계하는데, 한 시도라도 값이 없으면 그 합계는 `null`이고 관측 범위는 `coverage`에 남는다. `paired.reported_regressions`는 조건이 일치하는 사례에서 기준선 `pass`가 후보에서 비pass로 바뀐 경우다. 보고서의 `limitations`는 영수증이 독립 인증되지 않았고 차이는 인과·통계 근거가 아니라고 명시한다.

## 기억 효용 비교 (`eval memory-ablation`)

`evaluation/memory-ablation.mjs`의 `evaluateMemoryAblation`은 기존 `compareRuns` v1 계약을 감싸 "선택적 기억 하나"의 효과만 보이도록 조건을 강제한다.

- `conditions.base`는 대상 기억(`target`의 ID·SHA-256)을 제외하고, `selected`는 그 하나만 더한다. 나머지 선택 기억의 순서·hash, 필수 기억 목록, `configuration_sha256`은 같아야 한다. 필수 기억은 대상이 될 수 없다.
- `plan`은 예정 사례(최대 500)와 identity, 시도 상한, 중단 규칙 `pass_or_max_attempts`, 조건 hash를 고정한다. 각 run의 `harness_sha256`은 해당 조건의 정규화 hash와 같아야 한다.
- 조건·계획 hash는 `memoryConditionDigest`·`memoryAblationPlanDigest`로 계산한다. 키를 정렬한 정규 표현의 hash이며 파일 바이트 hash가 아니다.
- 준비 비용(`construction`, `verification`, `maintenance`)은 실험 전체에 한 번만 더해 `recorded_totals`가 된다. 계획한 실행이 빠졌거나 성공 전에 멈췄으면 `experiment_totals`는 모두 `null`이고 `execution_coverage`에 범위가 표시된다.
- `observations`의 improvement/regression/unchanged/unknown은 보고된 pass 전환일 뿐이다.

기억 재확인과 효용 비교의 설계 배경은 `docs/memory-reuse.md`에 있다. 영속 메모리 서비스 자체는 [영속 메모리 구조](../memory/architecture.md)를 본다.

## 검증

```sh
node scripts/verify-evaluation.mjs
node --test tests/evaluation.test.mjs tests/evaluation-compare.test.mjs tests/memory-ablation.test.mjs
node bin/Ariadne.mjs eval compare --file evaluation/comparison-example.json
node bin/Ariadne.mjs eval memory-ablation --file evaluation/memory-ablation-example.json
```

예제 JSON은 합성 자료이며 실제 품질·사용량 측정 자료가 아니다. 테스트 파일은 코어 소스 검증(`scripts/verify.mjs`)에 포함된다.

## 관련 페이지

- [검증 게이트와 CI](../testing/verification-and-ci.md)
- [영속 메모리 구조와 데이터 흐름](../memory/architecture.md)
- [실행 기반 요소](../harness/execution-foundations.md)
