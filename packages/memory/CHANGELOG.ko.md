> [English](CHANGELOG.md) | **한국어**

# 변경 내역

Ariadne memory 패키지의 주요 변경 사항을 기록합니다. 형식은
[Keep a Changelog](https://keepachangelog.com/ko/1.1.0/)를, 버전은
[Semantic Versioning](https://semver.org/lang/ko/spec/v2.0.0.html)을 따릅니다.

## [Unreleased]

아직 변경 사항이 없습니다.

## [1.0.0]

[Ariadne](https://github.com/YouSangSon/Ariadne)에 포함된 memory 패키지의 첫
릴리스입니다.

- 원본 레코드는 Postgres에 저장합니다. 검색 인덱스는 Qdrant나
  pgvector(`VECTOR_BACKEND`)에 두며 원본에서 다시 만들 수 있습니다. 데이터베이스
  마이그레이션은 `001-016`입니다.
- 서비스 도구 21개를 MCP stdio, `/mcp`의 MCP Streamable HTTP, `/v1/*`의 JSON
  HTTP로 제공합니다. MCP 리소스, 프롬프트, 구조화된 도구 출력도 제공합니다.
- 임베딩은 기본적으로 로컬 `transformers`를 씁니다. `openai`와 결정론적
  `local` 제공자는 선택해서 켭니다.
- 조직 단위로 읽기와 쓰기를 제한합니다. 정적 bearer 토큰이나 OAuth/OIDC JWT
  검증, 저장 시 비밀값 거부, 감사 로그, 토큰별 요청 제한을 지원합니다.
- dry run을 지원하는 압축, 보관과 복원, write-ahead 수집 재시도를 제공합니다.
  백그라운드 sweeper는 전용 `npm run start:worker` 프로세스로 실행할 수 있습니다.
- 목표 실행(goal run), 바이트 예산을 지정할 수 있는 컨텍스트 팩, 엔티티 그래프와
  정정 영향 조회, `/admin/memory` 관리 화면을 제공합니다.
- 두 벡터 백엔드용 백업 스크립트(AES-256-GCM 암호화 선택 가능)와 복원 스모크
  테스트를 제공합니다.
- Node ≥22가 필요합니다.
