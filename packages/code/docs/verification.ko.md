# Parallax — 검증과 테스트

[English](verification.md) · **한국어**

Parallax는 여러 단계로 정확성을 확인합니다. 타입 검사, 문서 lint, 빠른 테스트 모음, 결정적인 정확도 bench, 그리고 Parallax 자신의 소스를 인덱싱하는 dogfood 테스트입니다. 엔진을 바꿀 때는 단위 테스트 통과만으로는 부족합니다. 단위 테스트가 보지 못하는 실패를 dogfood 테스트와 bench가 잡습니다.

모든 명령은 Ariadne 체크아웃의 `packages/code`에서 실행합니다.

## 스크립트 요약

모든 명령은 `package.json`에 정의된 `npm run` 스크립트입니다.

| 명령 | 하는 일 | 실행 시점 |
| :--- | :--- | :--- |
| `npm run verify` | 전체 검증: lint, 설치 smoke, 빠른 테스트, dogfood, bench, 마지막으로 의존성 감사 | pull request 전. CI도 실행 |
| `npm run lint` | `check`, `docs:lint`, `schemas:check`, `compute:fixtures:check` | 커밋할 때마다 |
| `npm run check` | `tsc --noEmit` 타입 검사 | TypeScript를 바꾼 뒤 |
| `npm run docs:lint` | 추적 중이거나 추적되지 않은 Markdown에 `scripts/docs-lint.js` 실행 | 문서를 고친 뒤 |
| `npm run schemas:check` | `schemas/impact-report.schema.json`이 오래되면 실패. 다시 만들려면 `npm run schemas:build` | 보고서 형태를 바꾼 뒤 |
| `npm test` | `tsx --test`로 `tests/**/*.test.ts` 실행 | 모든 변경 뒤 |
| `npm run test:install-smoke` | `npm run build` 후 `node dist/src/cli.js --help` | 빌드한 CLI가 뜨는지 확인. `verify` 안의 유일한 빌드 |
| `npm run test:dogfood` | Parallax 자신의 소스를 인덱싱하고 내부 그래프 확인 | 엔진을 바꾼 뒤 |
| `npm run bench` | `bench/impact-bench.ts` 실행. 정확도가 떨어지면 0이 아닌 코드로 종료 | adapter, analyzer, 검색, 순위, retrieval을 바꾼 뒤 |
| `npm run bench:report` | 최근 bench JSON을 Markdown으로 정리. baseline과 비교 가능 | `npm run bench` 뒤 |
| `npm run bench:perf` | 합성 저장소에서 인덱싱과 분석 시간을 잼. `verify`에는 포함되지 않음 | 성능 작업 중 |
| `npm run test:mcp` | `tests/mcp.test.ts` 실행 | MCP를 바꾼 뒤 |
| `npm run test:ui` | `tests/ui.test.ts` 실행 | UI를 바꾼 뒤 |
| `npm run test:security` | `tests/security.test.ts` 실행(경로 포함 검사, 비밀값 가림, 감사 게이트) | store, 경로, 비밀값 가림, 감사 게이트를 바꾼 뒤 |
| `npm run audit:dependencies` | 실패하면 막는(fail-closed) 의존성 감사 | `verify`에 포함 |

`test:fixtures`는 `npm test`의, `test:benchmark`는 `npm run bench`의 별칭입니다.

의존성 감사는 npm registry에 접속합니다. 유효한 npm audit v2 보고서에 high·critical 항목이 없고 종료 코드가 0이어야 통과합니다. low와 moderate 항목은 통과하며 예외 목록은 없습니다. 개수나 종료 상태가 맞지 않거나, JSON이 깨졌거나, 명령·네트워크 오류가 나면 실패합니다. 게이트는 npm 원본 진단을 출력하지 않으니 필요하면 `npm audit --audit-level=high --json`을 직접 실행하세요.

## dogfood 검사

`tests/dogfood.integration.ts`는 단위 테스트가 놓치는 실패를 막습니다. NodeNext `./x.js` import가 TypeScript 소스로 해석되지 않으면 모든 로컬 import가 `external_entity`로 무너집니다. 그러면 많이 import되는 모듈의 의존 파일이 0개로 나오는데도 단위 테스트는 통과합니다.

dogfood 검사는 실행할 때마다 다음을 합니다.

1. Parallax의 `src/`를 격리된 임시 저장소로 복사하고, 사용자와 같은 경로인 `initProject`와 `indexProject`를 실행합니다.
2. `src/store.ts`에 대해 `analyzeDiff`를 호출하고, `src/` 아래 `proven` 의존 파일이 5개(`MIN_PROVEN_SRC_DEPENDENTS`) 이상이며 첫 번째 결과가 `proven` `src/` 파일인지 확인합니다.
3. store를 읽기 전용으로 조회합니다. `external_entity`가 아닌 로컬 `src/` entity로 향하는 `DEPENDS_ON` edge가 20개(`MIN_INTERNAL_DEPENDS_ON_ROWS`)를 넘어야 하고, `file:src/store.ts`의 `proven` 의존 파일이 5개 이상이어야 합니다.

정확한 개수가 아니라 하한을 검사하므로 평범한 리팩터링으로는 깨지지 않습니다. 검사 대상은 0에 가깝게 무너지는 현상입니다.

파일 이름이 `*.test.ts`와 맞지 않아 `npm test`는 이 파일을 일부러 건너뜁니다. 소스 전체를 다시 인덱싱하므로 느리기 때문입니다. `npm run test:dogfood`와 `npm run verify`는 파일 이름을 직접 지정해 실행합니다.

## 증분 인덱싱

`IndexResult.mode`는 스캐너 입력과 선택한 Git 이력이 직전의 검증된 실행과 같을 때만 `incremental`입니다. 입력이 바뀌었거나 검증할 수 없으면(지원하지 않는 본문, skip sample 포함) `mode = 'full'`로 보고하고 전체 추출을 합니다. `fileContentScope`는 읽기 범위를 제한할 뿐, 바뀐 파일이 어떤 출력 행을 소유하는지 정하지 않습니다. 그래서 바뀐 파일만 추출하는 근거가 될 수 없습니다.

회귀 기준은 `tests/incremental-index-oracle.test.ts`입니다. 예를 들어 `tsconfig.json`의 path alias만 바꾼 뒤, 다시 인덱싱한 그래프가 같은 트리를 새로 인덱싱한 결과와 같아야 합니다.

```bash
node --import tsx --test tests/incremental-index-oracle.test.ts
```

이 테스트와 구성 요소 테스트가 고정하는 동작은 다음과 같습니다.

- 바뀌지 않은 실행은 entity·contract 버전, adapter 진단, 가져온 SCIP 관계를 유지하고 스캐너 skip은 새로 고칩니다. SCIP를 다시 가져오면 유지하던 관계를 대체하고, co-change를 새로 고쳐도 런타임 trace로 올린 신뢰도는 유지합니다.
- 발행에 실패하면 실패한 실행을 기록하기 전에 그래프 쓰기를 모두 되돌립니다.
- 발행 직전에 인덱스 트랜잭션은 계획한 최신 완료 실행 ID와 main 브랜치 head를 다시 확인합니다. 다르면 `index publication baseline changed; retry indexing`으로 실패하고, 완료 ID는 현재 실행 ID보다 작아야 합니다. 겹치거나 순서가 뒤바뀐 실행이 현재 그래프를 덮어쓰지 못하게 하는 장치이며, 파일 시스템 스냅샷은 아닙니다.
- clean 상태의 같은 HEAD에서 재사용할 때는 현재 스캐너 입력과 선택한 Git 이력을 읽어, 그 digest를 마지막 그래프와 함께 저장한 receipt와 비교합니다. 파일 본문은 항상 읽습니다. `--max-file-bytes`를 직접 넘기면 재사용하지 않습니다.
- receipt가 없거나, 예전 형식이거나, 맞지 않으면 전체를 다시 만듭니다. extractor나 adapter 버전이 바뀌어도 마찬가지입니다. 전체를 다시 만든 뒤에는 SCIP import와 trace 수집을 다시 적용하세요.

스캐너는 파일마다 descriptor 하나로, 확인한 크기만큼만 읽습니다. 읽는 도중 크기나 수정 시각이 바뀌거나 예상보다 일찍 EOF가 나오면 스캔이 실패합니다. Linux와 macOS에서는 no-follow와 nonblocking 플래그로 엽니다. 상위 디렉터리 전체의 원자적 스냅샷은 아니며 Windows는 검증하지 않았습니다. `tests/scanner.test.ts`가 DB 없이 이 경계를 확인합니다.

한 프로세스 안에서 `indexProject()`를 반복 호출하면 config/infra adapter가 끝낸 계산을 재사용할 수 있습니다. 키에는 저장소 루트, 대상 경로·언어·본문, 정렬된 인덱싱 경로 집합이 들어갑니다. 메모는 최대 256개 항목, 키와 이벤트 합계 1 MiB까지 담습니다. 별도 CLI 프로세스끼리는 공유하지 않으며, 모든 실행은 평소처럼 발행 단계를 거칩니다.

## 개별 회귀 테스트

| 테스트 | 막는 문제 |
| :--- | :--- |
| `tests/text-reference-evidence.test.ts` | Unicode 소문자 확장, 그리스어 final sigma, CRLF, UTF-16 열에서 근거의 줄·열 위치 |
| `tests/index-publication.test.ts` | 반복되는 관계 endpoint가 이미 최신인 entity를 다시 쓰지 않음 |
| `tests/impact-incomplete.test.ts` | fan-out 한도로 의존 파일이 빠지거나 변경 파일을 import할 수 있는 파일이 index보다 새로운 경우처럼, 답이 불완전할 때 impact gate가 통과하지 않음 |
| `tests/typescript-export-cycle.test.ts` | default/named 재export가 섞인 순환에서 멈추되 유효한 대상은 숨기지 않음 |
| `tests/config-infra-adapter.test.ts`, `tests/config-infra-selection.test.ts` | Docker `COPY`/`ADD` 원본 operand를 포함한 config/infra 참조 |
| `tests/synthetic-repo.test.ts` | 합성 저장소 생성기와 성능 표 포맷 |
| `tests/ui-toolbar-feedback.test.ts` | UI의 내보내기·복사 실패 메시지 |

## 정확도 bench

`bench/impact-bench.ts`는 고정된 다국어 fixture(TypeScript/JavaScript, JVM/Spring Boot, Python, Go, Rust, OpenAPI 계약, 빌드 manifest)를 만들고 인덱싱한 뒤, 그래프를 고정된 기대값과 비교해 점수를 냅니다.

- **관계 recall과 precision**: 기대한 관계가 모두 맞고 예상하지 못한 관계는 없어야 합니다.
- **영향 파일 recall**: 바뀐 파일에 대한 `analyzeDiff`가 기대한 의존 파일을 모두 찾아야 합니다.
- **근거**: 관계마다 근거와 span이 있고 올바른 adapter로 표시되어야 합니다.
- **retrieval**: brief context 예산 안에서 `searchContextForRepo`의 recall, precision, MRR, nDCG를 봅니다.
- **의미 검색 recall과 격리**: 결정적인 int8 fixture 임베딩으로 기대한 fact가 맨 위에 오고, 임베딩 모델이 달라도 미끼 fact가 섞이지 않는지 확인합니다.

추가 lane은 저장소 간 계약 영향(`web:src/client.ts`가 consumer로 계속 보여야 함), OpenAPI·JSON Schema·Avro 계약 diff 사례(`contractDiffQuality`), git co-change 짝(`coChangeQuality`), 런타임 trace 승격(`tracePromotionQuality`)을 다룹니다. 이 lane들은 `summary.score`의 가중치를 바꾸지 않고 `summary.passed`만 결정합니다.

`tests/impact-bench.test.ts`는 `npm test` 안에서 bench를 실행해 보고서 형태와 기준치를 확인합니다. `npm run bench`는 bench를 직접 실행하고 하나라도 떨어지면 0이 아닌 코드로 종료합니다.

`npm run bench`는 `.parallax/bench/impact-bench-report.json`을 씁니다. `npm run bench:report`는 이를 Markdown 요약으로 바꾸고, `--baseline <json>`을 주면 이전 보고서와의 차이 열을, `--github-step-summary`를 주면 GitHub Actions job summary에 요약을 덧붙입니다.

## 성능 bench

`npm run bench:perf`는 결정적인 합성 저장소(`bench/synthetic-repo.ts`)에서 `bench/impact-perf.ts`를 실행합니다. 합성 저장소는 leaf를 바꾸면 그것을 import하는 모든 모듈이 영향받는 hub 구조입니다. 전체 인덱싱, 바뀐 것 없는 증분 인덱싱, 파일 수정 후 재인덱싱, 각각의 스캔 단계, 저장 여부에 따른 분석 시간, 관측된 최대 RSS를 잽니다. 시간과 RSS는 결정적이지 않으므로 이 bench는 `npm run verify`와 `impact-bench-report.json`에 넣지 않습니다.

```bash
npm run bench:perf -- --scales 1000,10000        # 원하는 규모
npm run bench:perf -- --max-ms-per-kfile 2000    # 파일 1,000개당 시간 상한을 넘으면 실패
npm run bench:perf -- --scales 10000,50000       # 대규모 저장소 기준치
```

기준치를 남길 때는 명령, 커밋, Node 버전, OS, 하드웨어, 전체 출력 표를 함께 기록하세요. `--max-ms-per-kfile` 상한은 같은 머신의 기준치를 확보한 뒤에만 쓰세요.

표에는 전체·no-op·수정 실행마다 `*_scan_body_reads`, `*_scan_body_bytes`, `*_scan_sample_reads`, `*_scan_sample_bytes`도 나옵니다. 스캐너가 성공적으로 읽은 횟수와 바이트 수이며, 지원하는 adapter가 없는 파일과 큰 파일의 제한된 샘플도 포함합니다. Git 메타데이터, 사용자 정의 adapter의 읽기, OS 캐시 I/O는 빠집니다. 캐시가 맞지 않으면 두 번 스캔할 수 있고, 카운터는 두 스캔을 합칩니다. `IndexOptions.perfObserver`는 스캔이 끝난 뒤 이 값을 받습니다.

`bench/config-extraction-profile.ts`는 Git이 아닌 작은 fixture에서 config/infra 추출을 측정합니다(기준, 소스 수정, 설정 수정). 먼저 빌드한 뒤 빌드된 패키지 루트를 넘깁니다.

```bash
npm run build
node dist/bench/config-extraction-profile.js <built-package-root> > config-profile.json
```

## 문서 lint

`scripts/docs-lint.js`(`npm run docs:lint`)는 추적 중인 Markdown과, Git이 무시하지 않는 추적 전 Markdown을 검사합니다.

- **금지 내용**: 로컬 경로, restore-point 메타데이터, API 키·서비스 토큰·bearer 토큰과 JWT·자격 증명이 들어간 DB URL·개인 키 같은 비밀값. fenced code block 안도 검사합니다.
- **영어와 한국어만**: `README`, `CONTRIBUTING`, `SECURITY`, `CHANGELOG`, `docs/` 아래 문서(`docs/assets/` 제외), `skills/` 아래 파일은 모두 `X.md`와 `X.ko.md`가 함께 있어야 하고 둘 다 추적되어야 합니다. `X.zh.md` 같은 다른 언어 접미사는 실패합니다.
- **전환 링크**: 두 파일이 서로를 링크해야 합니다.
- **같은 언어 링크**: `X.ko.md` 안에서 다른 문서를 링크할 때 그 문서에 `.ko.md`판이 있으면 그쪽을 가리켜야 합니다. 전환 링크만 예외입니다. fenced code block 안의 링크는 무시합니다.
- **대상 존재**: 로컬 `.md` 링크와 로컬 이미지(HTML `<img src>` 포함)는 실제 파일을 가리켜야 합니다.
- **패키지 표면**: `README.md`, `README.ko.md`, `docs/`는 서로만 링크할 수 있고 그 밖의 파일은 링크할 수 없습니다.

## CI

Ariadne 루트 워크플로 `.github/workflows/verify.yml`은 `main`에 push할 때와 모든 pull request에서 `npm run setup`과 `npm run verify`를 실행합니다. 루트 lifecycle이 이 패키지의 `npm run verify`를 실행하며, `ONNXRUNTIME_NODE_INSTALL=skip`을 설정해 CI가 ONNX GPU 바이너리를 내려받지 않게 합니다.

`packages/code/.github/` 아래 파일은 실행되는 워크플로가 아닙니다. 테스트가 읽기 때문에 남겨 둡니다. 예를 들어 `tests/package_metadata.test.ts`는 `packages/code/.github/workflows/ci.yml`을 검사합니다.

## 테스트 추가 방법

테스트는 `tests/`에 두고 Arrange-Act-Assert 형태를 따릅니다. 격리된 임시 저장소를 만들고, 실제 진입점(`initProject`, `indexProject`, `analyzeDiff`, `searchContextForRepo`)을 호출한 뒤 결과를 확인합니다. 대부분의 테스트 모음은 자기 임시 디렉터리를 만들고 지웁니다.

- 단위·통합 테스트는 `tests/*.test.ts`이며 `npm test`로 실행합니다.
- adapter를 바꾸면 `bench/impact-bench.ts`의 bench fixture도 늘리고, [extending-adapters.ko.md](extending-adapters.ko.md)의 근거·신뢰도 규칙을 따릅니다.
- 엔진(indexer, adapter, analyzer, store, graph, cross-repo)을 바꾸면 `npm run test:dogfood`도 실행합니다. 추출이나 순위가 바뀌면 `npm run bench`를 다시 실행하고, 고정된 기대값은 의도한 변경일 때만 고칩니다.

## 함께 볼 문서

- [extending-adapters.ko.md](extending-adapters.ko.md): adapter 계약, 근거·신뢰도 규칙, adapter 테스트
- [invariants.ko.md](invariants.ko.md): bench가 확인하는 근거 우선·결정적 출력 규칙
- [cli-reference.ko.md](cli-reference.ko.md): 테스트가 다루는 CLI 표면
- [README.ko.md](README.ko.md): 문서 목록
