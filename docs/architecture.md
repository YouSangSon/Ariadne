# Ariadne 아키텍처

[English](architecture.en.md)

Ariadne는 한 체크아웃 안에서 여러 업무 영역(bounded context)을 나눠 소유한다. 각 영역의 도메인 규칙과 애플리케이션 유스케이스는 모델·정책·포트에만 의존한다. 파일·DB·모델·프로세스·네트워크는 어댑터가 포트를 구현해 연결한다. CLI·HTTP·MCP·훅 같은 진입점은 조립(composition) 단계에서 어댑터를 붙인다.

## 한 제품, 두 내부 패키지

설치는 `npm run setup`, 검증은 `npm run verify`, 실행은 `node bin/Ariadne.mjs` 하나로 한다. 형제 저장소를 따로 받거나 전역 패키지를 설치할 필요가 없다. 로컬 하네스와 코드 그래프에는 모델 구독도 필요하지 않다.

| 영역 | 위치 | 진입점 | 데이터 |
| --- | --- | --- | --- |
| 영속 메모리 | `packages/memory` | `Ariadne memory …` | PostgreSQL 원본과 Qdrant 또는 pgvector 검색. `memory init`은 대상 저장소에 `.akasha/` 래퍼를 만든다 |
| 코드 영향 분석 | `packages/code` | `Ariadne code …` | 대상 저장소의 `.parallax/` (SQLite `impact.db`와 설정) |
| 온톨로지 | `modules/ontology` | `Ariadne ontology …` | 사용자가 작성한 JSON과 출처 파일 |
| 위키 승격·관계 인덱스 | `modules/llm-wiki` | `Ariadne knowledge …` | 지정한 Obsidian 볼트 |
| 요구사항·문맥·규칙 설치 | `core`, `lib`, `modules/*` | `Ariadne context`, `Ariadne skills`, `Ariadne install-rules` | 대상 저장소의 `.harness/`, 설치 경로 `~/.harness` |

`packages/memory`와 `packages/code`는 독립 배포하지 않는 내부 패키지다(`private: true`). 두 패키지는 각자의 lockfile로 검증된 의존성 버전과 TypeScript·테스트 도구를 따로 고정한다. 하나의 워크스페이스로 합치면 의존성 해석과 패키징 보장이 바뀌므로 lockfile 두 개를 유지한다.

### 유지하는 데이터 이름

두 패키지는 독립 프로젝트 Akasha(메모리)와 Parallax(코드 분석)에서 왔다. 기존 데이터와 연결이 끊기지 않도록 다음 이름은 그대로 둔다.

- 메모리 연동 래퍼 디렉터리 `.akasha/`, OAuth scope `akasha:*`
- 코드 데이터 디렉터리 `.parallax/`와 환경 변수 접두사 `PARALLAX_*`
- 규칙 설치 형식 `.harness/`, `~/.harness`, `harness-*` 식별자
- 기존 프로토콜 이름·스키마·MCP 도구 이름

`.parallax/impact.db`에는 인덱스뿐 아니라 사실(fact)·트랜잭션·브랜치 기록이 들어 있다. 지워도 되는 캐시로 다루지 않는다. `repos.root`에는 절대 경로가 저장되므로, DB를 다른 경로로 복사해도 저장소 정체성이 자동으로 옮겨지지 않는다. PostgreSQL·Qdrant·백업 볼륨은 소스 폴더 밖에 있다. 소스를 옮기거나 다시 받아도 볼륨은 그대로 남는다.

## 영역별 소유

| 영역 | 도메인·애플리케이션 | 어댑터·조립 |
| --- | --- | --- |
| Requirements | `modules/requirements/domain.mjs`가 엄격한 실행 계약을 파싱하고 소스 입력을 고른다. `application.mjs`가 계약 해시를 만들고 포트로 소스를 검사한다. | `files.mjs`가 제한된 로컬 읽기와 Git 검사를 맡는다. `modules/loop/contract.mjs`가 공개 export를 유지한다. |
| Context packs | `modules/context/domain.mjs`가 필수 필드를 렌더링하고 선택 노트를 예산에 맞춘다. `application.mjs`가 기록 읽기 포트로 활성 REQ를 고른다. | `files.mjs`가 scrub한 하네스 기록을 제공한다. `lib/context-pack.mjs`가 빌더와 CLI 계약을 유지한다. |
| Rules integration | `modules/integration/domain.mjs`가 마커·미러 내용·파일 상한·설치와 적용 계획을 소유한다. `application.mjs`가 파일 기능으로 계획을 적용한다. | `files.mjs`가 소유 파일을 읽고 쓰고 백업·복원한다. 기존 스크립트가 명령 진입점이다. |
| Wiki | `modules/llm-wiki/domain.mjs`가 스냅샷을 렌더링하고 링크를 해석한다. `application.mjs`가 멱등 승격과 전체 그래프 교체를 조율한다. | `files.mjs`가 볼트를 읽고 파생 페이지를 쓴다. `promote.mjs`, `graph-index.mjs`가 진입점이다. |
| Execution foundations | `modules/loop/domain.mjs`가 `AdapterError`를, `native.mjs`가 수동 인수인계 패킷을 소유한다. `report.mjs`는 보고서 작업의 근거·재사용·비용 규칙을, `report-task.mjs`는 단계 순서를 소유한다. `change.mjs`는 코드 수정 작업에서 다음에 할 일과 patch에 넣지 않을 경로를 정하고, `change-task.mjs`가 그 순서대로 실행한다. | `adapters/api-wire.mjs`가 응답 형식을 검증하고 `adapters/api.mjs`가 제한된 HTTP 요청을 보낸다. `task-journal.mjs`가 작업 기록과 잠금을, `adapters/claude-text.mjs`가 도구 없는 모델 호출을 맡는다. `adapters/change-folders.mjs`가 저장소 사본과 patch를, `adapters/change-sandbox.mjs`가 격리된 모델 호출과 검사를, `adapters/process.mjs`가 프로세스 실행과 종료를 맡는다. |
| Ontology | `modules/ontology/domain.mjs`가 어휘와 검토 상태를 검증한다. `application.mjs`가 문서·출처·해시 포트를 조율한다. | `files.mjs`가 제한된 로컬 읽기를 구현한다. `cli.mjs`가 읽기 전용 명령을 조립한다. |
| Product core | `core/domain/product.mjs`가 명령 대상·생명주기 단계·검증 환경 규칙을 고른다. `core/application/`이 프로세스·보고 포트로 생명주기와 소스 검증을 실행한다. | `bin/`, `scripts/product.mjs`, `scripts/verify.mjs`가 인자·종료 코드·시그널·작업 디렉터리 동작을 맡는다. `lib/command.mjs`가 자식 프로세스 수명을 소유한다. |
| Evaluation controls | `evaluation/domain.mjs`가 제어군을 검증한다. `application.mjs`가 예상된 baseline 실패와 reference 통과를 구분한다. | `evaluation/files.mjs`가 격리한 fixture를 만들고 자식 프로세스로 실행한 뒤 정리한다. `scripts/verify-evaluation.mjs`가 진입점이다. |
| Memory | `packages/memory/src/domain/`이 기억·압축·벡터·평가 정책을, `src/application/`이 유스케이스와 저장소 기능을 소유한다. | `src/infrastructure/`가 PostgreSQL·벡터 백엔드·파일·임베딩·운영 프로세스를 맡는다. `src/interfaces/`와 `src/composition/runtime/`이 명령과 서비스를 조립한다. |
| Code | `packages/code/src/domain/`이 코드·영향·계약·그래프·로컬 사실 정책을, `src/application/`이 저장·그래프·작업 공간·모델 기능을 조율한다. | `src/infrastructure/`가 SQLite·저장소 파일·Git·모델·언어 어댑터를 맡는다. `src/interfaces/`와 `src/composition/`이 명령과 서비스를 조립한다. |

한 영역은 다른 영역의 내부 구현을 import하거나 그 저장소에 쓰지 않는다. 루트 런처는 각 영역의 공개 명령만 연결한다. 패키지 세부 구조는 [메모리 아키텍처](../packages/memory/docs/architecture.ko.md)와 [코드 아키텍처](../packages/code/docs/architecture.ko.md), 온톨로지 형식은 [모듈과 온톨로지](modular-ontology.md)에 있다.

## 공유 코드와 호환 경로

공유하는 순수 모듈은 `lib/scrub.mjs`, `lib/budget.mjs`, `lib/caps.mjs`, `lib/module-selection.mjs`, `core/domain/requirement-fields.mjs`다. 마지막 파일은 두 칸 들여쓰기 REQ 필드만 읽는 제한된 파서다. 문맥 팩은 일부 필드만 있는 REQ도 받는다. 엄격한 실행 파서는 비어 있지 않은 정규 수용 기준(AC)을 따로 요구한다.

계약 해시는 정규화한 AC와 선택한 scope 블록 원문을 함께 해시한다. 소스 해시는 경로·종류·mode·파일 내용을 포함하고, 선택한 REQ와 인수인계 기록은 제외한다. Git HEAD는 출처 기록일 뿐 해시 입력이 아니다.

`core/domain/project-files.mjs`는 보호 경로와 내용 규칙을, `core/infrastructure/project-files.mjs`는 파일 시스템 검사·제한된 읽기·해시·보호된 쓰기를 소유한다. `lib/project-files.mjs`는 바깥을 향한 진입점으로 남는다. 쓰기 직전 검사와 rename 사이에 외부 writer가 끼어드는 경쟁은 막지 못하므로 독립된 작업 공간이 필요하다.

공유 파일 어댑터, 훅 입출력, 미러 라이브러리 진입점은 명시적으로 허용한 영역 간 예외다. 그 밖의 영역은 서로의 내부를 import할 수 없다. 도메인과 애플리케이션 코드는 호환용 façade를 import하지 않는다. 패키지의 기존 모듈 경로와 SQL 자산·migration 경로는 그대로 유지한다.

## 저장 트랜잭션 경계

메모리 쓰기는 잠금·저장소 작업·pgvector 쓰기 동안 PostgreSQL 세션 하나를 예약해 유지한다. 애플리케이션 코드는 SQL 클라이언트 대신 나눌 수 없는 쓰기 범위를 받는다. 코드 분석은 그래프·사실·head·벡터 쓰기를 동기 SQLite 트랜잭션과 savepoint로 묶는다. 외부 모델 호출은 두 경우 모두 트랜잭션 밖에서 한다. 기억 재확인 정보는 migration `016_memory_revalidation.sql`이 추가한 선택적 JSONB 필드에 저장하며, 별도 원본을 만들지 않는다([기억 재확인과 정정 영향](memory-reuse.md)).

## 규칙 설치 내용

`scripts/install.mjs`(`Ariadne install-rules`)는 `core`, `skills`, `templates`와 문맥 명령의 실행 파일(`lib`, `modules/context`, `core/domain`, `core/infrastructure`의 필요한 파일)을 설치 경로에 복사한다. 기본 경로는 `~/.harness`이며 `--prefix`로 바꾼다. `manifest.json`에 설치한 파일을 모두 기록하므로 `scripts/uninstall.mjs`는 그 파일만 지우고 다른 파일은 남긴다. `--global-pointer`를 준 경우에만 전역 지침 파일에 마커 블록을 넣는다. 자세한 절차는 [운영 가이드](operations.md)에 있다.

## 소유권과 경계 검사

[`architecture-map.json`](../architecture-map.json)은 루트의 실행·도구·검증 소스를, [메모리 맵](../packages/memory/architecture-map.json)과 [코드 맵](../packages/code/architecture-map.json)은 패키지의 운영 소스를 분류한다. 각 항목은 영역과 계층을 기록한다. 호환 façade 항목은 대상이 하나일 때 정식 대상도 기록한다.

루트 검사는 체크아웃 전체의 JavaScript·TypeScript·shell·SQL 소스를 찾는다. `bin`, `core`, `evaluation`, `hooks`, `lib`, `modules`, `scripts`, `tests`와 새 최상위 도구 디렉터리가 대상이다. 루트 package manifest, CI workflow, 견본 훅 설정, 보안 설정, REQ 템플릿, JSON fixture, Go·Rust·WIT 소스와 계약 JSON도 소유권 기록이 있어야 한다. 비공개 `.harness` 기록과 `.ariadne` 보존 데이터, Cargo `target` 산출물은 제외한다. 패키지 쪽은 `src`, `scripts`, `bench`의 운영 소스를 검사하고, 테스트·의존성 트리·빌드 산출물은 제외한다.

의존성 없는 루트 스캐너는 JavaScript·TypeScript의 literal import, re-export, dynamic import, CommonJS 로드를 읽는다. 주석과 문자열 예시는 건너뛰고, 검토하지 않은 계산식 로드와 지원하지 않는 별칭은 거절하며, 선언한 외부 패키지만 허용한다. AST 파서나 런타임 sandbox는 아니다. 패키지는 각자의 AST 규칙을 패키지 검증에서 실행한다.

Go 소스는 별도 AST 검사가 같은 맵으로 import 방향·공개 애플리케이션 패키지·패키지 순환·업무 영역 순환을 확인한다. Rust 소스는 `syn` 기반 AST 테스트가 도메인의 OS 입출력·계층 역참조·금지 API를 거절한다. 두 검사 모두 import와 소유권 검사이며 런타임 sandbox가 아니다. 실행 방법은 [실험용 Go·Rust 런타임](native-runtimes.md)에 있다.

```sh
node --test tests/module-boundaries.test.mjs   # 루트 경계 제어군
node scripts/verify.mjs                        # 코어 소스 검증 (패키지 의존성 불필요)
npm run verify -- --modules memory,code,ontology
npm run verify                                 # 전체 제품
```

로컬 소스 테스트, DB 통합 테스트, CI, 배포, 실제 모델 품질은 서로 다른 근거다. 한쪽 통과를 다른 쪽 통과로 보지 않는다.

## 선택 문맥과 기록 평가

Context 영역은 로컬 스킬 메타데이터의 일부와 명시적 `이름@sha256` 선택을 소유한다. 선택한 스킬 본문은 기존 필수 문맥 예산 안에 들어간다. 스킬 목록과 본문은 신뢰하지 않는 참고 자료이며 권한을 주지 않는다. Evaluation 영역은 `comparison.mjs`와 읽기 전용 `compare-cli.mjs`를 소유한다. `live.mjs`는 하네스를 켠 실행과 끈 실행의 채점 규칙을 소유하고, 모델을 부르는 `scripts/eval-live.mjs`는 `--paid`가 있을 때만 실행한다. `comparison.mjs`는 기록된 실행을 사례·변형별로 짝짓고, 재시도 비용을 포함하며, 측정하지 않은 사용량은 `null`로 남긴다. 사용법은 [필요한 스킬만 읽고 실행 기록으로 비교하기](harness-engineering-adoption.md)에 있다.

## 아직 구현하지 않은 것

여러 작업을 관리하는 공용 작업 DB, dispatcher, 자동 재개, 실행 풀, 완료 봉인, 사용자 확장 실행은 구현하지 않았다. `task`는 작업 폴더마다 SQLite 기록을 하나 두고, 사람이 `resume`을 실행할 때만 이어 간다. 실험용 Go·Rust 코드는 Node 제품을 대체하지 않는다. 이 문서의 구조를 근거로 해당 기능이 있다고 설명하지 않는다.
