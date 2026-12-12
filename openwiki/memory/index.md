# 파일

- [영속 메모리 구조와 데이터 흐름](architecture.md) - packages/memory(akasha-mcp)의 계층 구조, 조직 범위 규칙, 쓰기 경로(비밀 거부 → PostgreSQL 원본 → 청크 → write-ahead outbox → 벡터 색인)와 단일 세션 쓰기 범위, 하이브리드 검색 경로, 압축·복원, 목표 실행, 엔티티 그래프, 기억 재확인, migration을 설명한다.
- [메모리 서비스 인터페이스·인증·운영](interfaces-and-operations.md) - 메모리 서비스의 진입점(serve, worker, mcp, migrate, init/pack/remember/reindex)과 HTTP /v1·MCP stdio·Streamable HTTP /mcp가 같은 서비스 registry를 쓰는 구조, 토큰·조직·scope·OAuth 검증, 주요 설정 변수, 백업 생성·검증·복원 스모크, 통합 테스트 환경을 설명한다.
