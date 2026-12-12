# 로드맵

[English](roadmap.md) · **한국어**

앞으로 할 일을 주제별로 정리합니다. 진행 상황이 아니라 방향만 적습니다. 모든 변경은 [불변 조건](invariants.ko.md)을 지켜야 합니다.

## 정확도

정규식이나 선언 기반 근거는 틀려도 아무도 알아채지 못할 수 있습니다. 더 많은 관계를 parser 기반 추출로 옮기는 것이 목표입니다.

- TypeScript / JavaScript: 더 넓은 동적 dispatch와 고급 타입 관계를 다룹니다.
- JVM / Spring Boot: endpoint, 의존성 주입, persistence 관계를 parser로 추출합니다.
- Python / Go / Rust: 호출과 import 해석을 선언 매칭에서 parser 기반으로 옮깁니다.

## 워크스페이스와 계약

저장소 간 영향 분석은 사용자가 등록한 로컬 저장소 사이에서만 동작합니다.

- OpenAPI, GraphQL, Protobuf, AsyncAPI diff를 중첩 schema 단위까지 믿을 수 있게 만듭니다.
- 생성 클라이언트와 이벤트 토폴로지를 heuristic보다 정확하게 해석합니다.
- Nx inferred project나 Turborepo task metadata는 package manager의 workspace manifest보다 더 쓸모 있는 parseable 소스가 있을 때만 추가합니다.

## 패키지와 빌드

패키지 해석은 주요 생태계의 manifest 그래프와 npm, Cargo, Poetry lockfile의 전이 의존성을 다룹니다.

- pip(requirements, uv), Go, Maven, Gradle lockfile 그래프를 추가합니다.
- semver와 범위 정보로 영향받는 버전 범위를 추론합니다.
- build script를 실행하지 않고 의존성 그래프를 뽑아냅니다.

## 에이전트 표면

- `parallax_context_for_change`의 `brief`, `standard`, `deep` 예산을 사용 telemetry로 검증합니다.
- context pack의 적중과 누락을 측정하는 harness를 만듭니다.
- 별도 권한 모델을 갖춘 쓰기 표면을 불변 조건 I-8에 맞춰 검토합니다.

## 성능

- 변경된 파일은 여전히 전체 추출을 거칩니다. 선택적 추출을 하려면 `fileContentScope`와 별개로 출력 행의 소유권 계약과 결정적인 읽기 횟수가 필요합니다.
- 파일이 10,000~50,000개인 저장소에서 전체 인덱싱과 분석 비용을 줄입니다. 측정은 `npm run bench:perf -- --scales 10000,50000`으로 합니다.
