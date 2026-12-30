> [English](SECURITY.md) | **한국어**

# 보안 정책

보안 수정을 받는 버전, 취약점을 알리는 방법, 신고 뒤의 처리는
[저장소 전체의 보안 정책](../../SECURITY.md)에 있습니다. 이 문서는
Akasha에서 무엇을 취약점으로 보는지만 다룹니다. 위협 모델과 적용된
컨트롤은 [docs/security.ko.md](docs/security.ko.md) 참고.

## Scope 외

다음은 이 프로젝트의 취약점으로 **간주되지 않음**:

- 사용자가 [docs/security.ko.md](docs/security.ko.md) 따라가면 막을 수 있었던
  미스컨피그 (예: `MEMORY_API_TOKENS` 빈 채로 `HOST=0.0.0.0` — fail-closed
  gate가 시작 거부).
- npm으로 받는 third-party 의존성 이슈 — upstream에 보고.
- 비싼 쿼리로 인한 DoS: 프로젝트는 `RATE_LIMIT_PER_MINUTE` 컨트롤 제공;
  배포에 맞게 조정.
- 호스트에 물리 / 권한 접근 필요한 이론적 공격:
  [docs/security.ko.md](docs/security.ko.md) 의 "경계" 섹션 참고.

## Scope

In scope:

- HTTP API (`src/interfaces/http/`)
- MCP 서버 (`src/interfaces/mcp/`)
- 도구 핸들러, use case, 정책 (`src/application/`, `src/domain/`)
- 저장소·벡터·임베딩 어댑터 (`src/infrastructure/`)
- 마이그레이션 (`src/db/migrations/`)
- 번들 `compose.yaml` (기본 자격증명, 노출 포트)
- `install.sh` (권한 상승, 사용자 입력 command injection)

Out of scope (upstream에 보고):

- Postgres, Qdrant, OpenAI, Node.js core, npm 패키지
