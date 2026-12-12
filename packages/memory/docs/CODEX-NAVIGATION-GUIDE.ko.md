> [English](CODEX-NAVIGATION-GUIDE.md) | **한국어**

# Codex 탐색 가이드

공개 계약을 지키면서 변경할 가장 작은 담당 모듈(owner)을 찾기 위한 가이드입니다.
`AGENTS.md`를 보완하며 제품·아키텍처 문서를 대체하지 않습니다.

## 읽기 순서

1. 패키지 규칙은 `AGENTS.md`에서 확인합니다.
2. 용어, 설계 결정, 평가 설계는 `CONTEXT.md`, `DECISIONS.md`, `DESIGN.md`에서
   확인합니다.
3. 고정된 공개 surface는 `CONTRACTS.md`에서 확인합니다.
4. 런타임과 기여 규칙은 `README.md`, `CONTRIBUTING.md`,
   `docs/architecture.md`, `docs/configuration.md`에서 확인합니다.
5. 변경할 소스 owner와 가장 가까운 테스트를 읽습니다.

## Owner 지도

| Surface | Primary owner |
| --- | --- |
| MCP 서버, 도구 descriptor, prompt, resource | `src/interfaces/mcp/` |
| MCP Streamable HTTP와 JSON HTTP transport | `src/interfaces/http/` |
| 서비스 명령과 결과 타입 | `src/application/contracts/tools.ts` |
| 도구 동작과 공유 registry | `src/application/tools/` |
| canonical 인덱싱과 벡터 point ID | `src/application/indexing/` |
| Postgres repository와 마이그레이션 실행기 | `src/infrastructure/postgres/` |
| Qdrant와 pgvector 어댑터 | `src/infrastructure/vector/` |
| 임베딩 제공자 | `src/infrastructure/embedding/` |
| 하이브리드 검색과 순위 | `src/application/usecases/retrieve-memory.ts`, `src/domain/policies/rank-results.ts` |
| 컨텍스트 팩 선택과 예산 | `src/domain/policies/build-context-pack.ts`, `src/application/tools/context-pack-result.ts` |
| 압축, 보관, 재시도 흐름 | `src/application/usecases/`, `src/interfaces/worker/` |
| 목표 실행(goal run) | `src/application/tools/goal-run-handlers.ts`, `src/infrastructure/postgres/goal-run-repository.ts` |
| 제공자 선택과 연결 | `src/composition/runtime/` |
| 스키마 이력 | `src/db/migrations/001_initial.sql`부터 `016_*` |

`src/mcp/`, `src/app/`, `src/store/` 같은 경로는 호환성을 위해 남긴 재노출
facade입니다. 수정은 facade가 가리키는 계층별 owner에서 합니다. owner를 옮기기
전에 호출자를 추적하세요. `src/interfaces/mcp/tool-schemas.ts`의 도구 descriptor,
`src/application/contracts/tools.ts`의 서비스 타입, 실제 handler가 서로 맞아야
합니다.

## 빠른 탐색

```bash
rg -n "tool_name|route_path|field_name" src tests docs
rg -n "function_name|TypeName" src tests
rg --files src tests docs | sort
git status --short --branch
git diff -- path/to/owner path/to/test
```

가장 가까운 기존 helper와 테스트를 재사용합니다. 실제로 두 번째 호출자가 생기기
전에는 새 추상화를 만들지 않습니다.

## 공개 계약 변경 시 함께 볼 것

도구, route, envelope, 인증 규칙, CLI flag, 마이그레이션을 바꾸기 전에 다음을
함께 검토합니다.

- `CONTRACTS.md`와 `docs/api-reference.md`
- `src/interfaces/mcp/tool-schemas.ts`, `src/application/contracts/tools.ts`,
  담당 handler
- 해당 surface의 MCP, JSON HTTP, SDK 대상 테스트
- 영어·한국어 문서 쌍과 `docs/README*.md`
- 호환성, 마이그레이션, 롤백, 조직 격리에 미치는 영향

호환성을 지킬 수 없다면 작업을 멈추고, 공개 surface를 고치기 전에 버전이 있는
어댑터나 마이그레이션을 설계합니다.

## 검증 범위

| 변경 | 최소 검증 |
| --- | --- |
| 문서만 | `npx vitest run tests/scripts/public-docs-drift.test.ts`와 `git diff --check` |
| private owner 하나 | 가장 가까운 테스트, typecheck, diff 확인 |
| 공유 schema/handler/vector/store | 관련 계약·통합 테스트, typecheck, build |
| 리뷰 요청 전 | 전체 `npm test`, typecheck, build, audit, diff 검토 |

통합 테스트를 건너뛴 것은 통과가 아닙니다. 실제 백엔드와 버전, 실행·건너뛴 수,
증거가 로컬·클라이언트·프로덕션 중 어디서 나왔는지 기록합니다.

## 작업 트리와 데이터 안전

- 편집 전에 브랜치, HEAD, 변경된 경로, 연결된 worktree를 확인합니다.
- 관련 없는 추적·미추적 파일은 그대로 두고 담당 파일만 stage합니다.
- 마이그레이션 `001-016`은 다시 쓰거나 지우지 않습니다. 새 스키마 작업은 데이터와
  롤백을 검토한 뒤 다음 번호의 마이그레이션으로 추가합니다.
- 모든 메모리 테스트와 작업에 명시적인 `organizationId`를 씁니다.
- 현재 작업이 만든 프로세스, 컨테이너, 볼륨, fixture만 정리합니다. 명시적 승인
  없이 push, 배포, 공개, 비용 지출, 자격 증명 변경을 하지 않습니다.
