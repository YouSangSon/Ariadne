# 기억의 재확인·정정 영향·효용 비교

[English](memory-reuse.en.md)

영속 메모리에는 세 기능이 있다. 기억에 재확인 방법을 붙이고, 기억을 정정할 때 다시 살필 기록을 찾고, 기억 하나를 넣거나 뺀 실행의 결과와 비용을 비교한다. 재확인 설명은 도구 실행 허가가 아니다. 등록한 관계는 사실성이나 모든 의존 관계를 증명하지 않는다.

세 기능은 기존 Memory와 Evaluation 영역에 들어 있다. Memory의 저장 정책을 Context나 Ontology가 대신 소유하지 않으며, Memory만 써도 재확인과 영향 조회를 할 수 있다. 자동 재확인·자동 수정·자동 승격은 하지 않는다.

## 설계 선택

| 대안 | 판단 |
| --- | --- |
| 기존 기억에 선택적 구조화 필드 추가 | 채택. 같은 조직·범위·쓰기 경로·보관 계약을 다시 쓴다 |
| 별도 로컬 JSON 장부 | 제외. DB 기억과 원본이 둘이 되고 권한·복구 상태가 갈라진다 |
| 독립 평가 이력 테이블과 자동 정리 서비스 | 제외. 재확인 실행, 주체별 인증, 장기 이력 정책까지 새로 필요해진다 |

Anthropic의 [메모리 구성 요소](https://www.anthropic.com/research/components-of-agent-memory) 글은 원본 기록·기억·파생 표현을 구분한다. Ariadne는 이 구분을 적용하되 자동 정리(dreaming)나 공급자별 서비스는 도입하지 않았다. 해당 글의 실험 수치는 Ariadne의 결과가 아니다.

## 1. 재확인 방법을 기억과 함께 보관

`revalidation`은 기억을 다시 확인하는 방법과 보고된 출처·의존 관계를 담는다. `update_memory`에서 선택적으로 저장하고, `null`을 보내면 지운다. 이 정보가 없는 기존 기억과 호출은 그대로 동작한다.

| 값 | 의미 |
| --- | --- |
| `schemaVersion` | 입력 형식 버전 1 |
| `recheck.method` | 무엇을 확인할지 설명하는 문장. 실행할 shell이나 도구 호출이 아니다 |
| `recheck.trigger` | 언제 다시 확인할지 설명하는 문장 |
| `recheck.boundContentDigest` | 이 설명을 연결한 기억 내용의 식별값 |
| `sourceObservations` | 보고된 외부 참조와 내용 해시. 현재 원본을 읽었다는 인증이 아니다 |
| `dependencies` | 같은 조직·범위의 다른 기억 ID와 관측한 내용 해시 |
| `derivatives` | 이 기억에 의존한다고 등록한 summary·wiki·context의 소유자·참조·해시 |

조회하면 해시 두 개가 돌아온다. `contentDigest`는 기억 ID·조직·범위·sourceId·kind·title·content·summary를 식별한다. `recordDigest`는 이 내용에 재확인 정보·tags·durability·importance 같은 수정 가능한 상태를 더해 식별한다. 해시는 내용이 같은지 대조할 뿐 시간 순서·영구 이력·정확성을 증명하지 않는다.

재확인 정보를 바꾸거나 지우려면 마지막으로 읽은 `expectedRecordDigest`를 함께 보내야 한다. 저장소는 같은 트랜잭션 안에서 행을 잠그고 기대값을 대조한다. 본문이 같아도 다른 요청이 재확인 설명만 바꿨다면 이전 값으로 덮어쓰지 않는다.

기존 호출로 본문만 수정하면 예전 재확인 정보와 연결 해시는 그대로 남고, 다음 조회에서 연결이 맞지 않는다고 표시한다. 새 본문에 예전 근거를 자동으로 붙이지 않는다. 외부 source 행의 `content_hash`를 현재 원본 해시로 쓰지 않는다.

`bindingMatchesRecord`와 `sourceCurrentness`는 별개다. 기억 본문과 설명의 연결이 맞아도 외부 원본의 현재 상태는 `unknown`이다. `basis`는 `reported`이며 `verified`로 올리지 않는다. 이 구분은 JSON 응답뿐 아니라 모델에 전달하는 context markdown에도 표시하고 출력 예산에 포함한다.

문자열·배열·전체 직렬화 크기를 제한하고 알 수 없는 필드는 거절한다. 설명·경로·참조에도 기존 비밀 정보 검사를 적용한다. Markdown에 표시할 때 메타데이터를 실행 지침이나 신뢰할 수 있는 링크로 취급하지 않는다.

### 호출 순서

1. `list_memory` 또는 검색 결과에서 대상 기억의 `contentDigest`와 `recordDigest`를 읽는다.
2. `update_memory`에 아래 구조를 보낸다. 해시 자리에는 실제 조회 값을 넣는다. HTTP 경로는 `POST /v1/memory/update`이며 기존 인증·조직 판정을 따른다.

```json
{
  "memoryId": 42,
  "expectedRecordDigest": "<조회한 recordDigest>",
  "revalidation": {
    "schemaVersion": 1,
    "recheck": {
      "method": "서비스 설정의 endpoint 값을 확인한다",
      "trigger": "설정 배포 이후 또는 연결 실패 시",
      "boundContentDigest": "<조회한 contentDigest>"
    },
    "sourceObservations": [],
    "dependencies": [],
    "derivatives": []
  }
}
```

3. HTTP 409 충돌이 나면 기록을 다시 읽고 변경 내용을 대조한다. 예전 기대값으로 재시도를 반복하지 않는다. 지울 때도 `revalidation: null`과 최신 `expectedRecordDigest`가 필요하다.
4. 정정한 뒤에는 `inspect_memory_impact` 또는 `POST /v1/memory/impact`에 `{"scope":"project","projectKey":"my-project","changedMemoryIds":[42]}`를 보내고, 결과에 나온 기억과 산출물을 검토한다. 이 도구는 외부 자료를 갱신하지 않는다.

재확인 JSON은 32 KiB 이하, 배열마다 64개 이하다. method는 4,096자, 다른 설명과 참조는 1,024자까지다. 내용 해시는 소문자 SHA-256 64자리다. 본문과 설명을 함께 바꾸려면 새 본문에 대한 연결 해시가 필요하므로, 본문을 먼저 수정하고 다시 읽은 뒤 재확인 정보를 연결하는 편이 간단하다.

## 2. 정정 영향 조회

`inspect_memory_impact`는 지정한 조직과 project 또는 user 범위에서 등록된 관계를 거꾸로 따라간다. 입력은 바뀐 기억 ID나 외부 출처 참조다. 여러 단계의 영향과 등록된 파생 산출물을 반환하지만, 외부 산출물을 고치거나 작업을 재개하지는 않는다.

범위의 기록을 SQL 문 하나로 제한해 읽은 뒤 순수 함수로 탐색한다. `limit + 1`개를 읽어 잘림을 판별하고, 순환은 방문 집합으로 끝낸다. 기본 100개, 최대 1,000개 기록을 읽고, 파생 산출물도 최대 1,000개 반환한다. 어느 상한이든 넘으면 잘림을 표시한다.

| 상태 | 해석 |
| --- | --- |
| `registered_scan_complete` | 이번 범위의 등록 목록을 상한 안에서 모두 읽었는지 |
| `truncated` | 등록 목록이 상한을 넘었는지 |
| `unresolved_dependencies` | 조회 범위에서 확인할 수 없는 의존 관계 |
| `broader_review_required` | 등록되지 않은 관계까지 고려한 추가 검토가 필요한지 |

coverage는 항상 보고된 관계 수준이다. 목록을 모두 읽었다고 실제 의존성을 전부 안다고 표시하지 않는다. 빈 결과는 **등록된 영향이 없다**는 뜻이며, 나머지 검사나 산출물을 다시 써도 된다는 뜻이 아니다.

삭제·보관된 기억과 확인하지 못한 외부 소유자는 활성 근거로 다루지 않는다. 누락 이유를 설명하려고 다른 조직이나 범위의 기억 존재·본문을 조회하지 않는다. derivative 참조가 있다고 실제 위키 접근 권한이나 받는 모델의 현재 문맥을 확인한 것도 아니다.

## 3. 기억 하나의 효용 비교

`Ariadne eval memory-ablation`은 이미 기록된 실행을 읽는 오프라인 비교다. baseline에는 대상 기억이 없고, selected에는 같은 기억의 고정된 내용 해시가 있다. 나머지 기억·보호 지침·설정은 같아야 한다. 필수 기억은 빼는 실험의 대상으로 받지 않는다.

```sh
node bin/Ariadne.mjs eval memory-ablation --file evaluation/memory-ablation-example.json
```

기존 `eval compare` v1 계약은 그대로다. 별도 envelope에서 조직·범위, 대상 기억, 조건별 선택과 해시, 예정 사례·식별 정보·시도 상한을 대조한 뒤 기존 비교기를 쓴다. 조건 해시는 공통 설정과 기억 선택을 함께 식별하며 코드 커밋만을 뜻하지 않는다.

양쪽에서 모두 빠진 예정 사례도 누락으로 표시한다. 취소나 조기 중단은 재시도를 강제하지 않고 비교 불충분으로 남긴다. 실패·재시도 사용량을 모두 보존하고, 측정하지 않은 비용을 0으로 바꾸지 않는다. 기억을 만들고 검증하고 유지하는 비용은 실험 전체에 한 번만 더하며 한 조건에 임의로 나누지 않는다.

계획과 실행은 보고된 자료다. 해시가 있다고 실험 사전 등록·모델 실행·검사 결과가 인증되지 않는다. 자동 승격이나 인기 점수 계산은 없다. 입력 형식은 [평가 README](../evaluation/README.md)에 있다.

## 저장·보관·복구와 호환성

migration `016_memory_revalidation.sql`은 canonical 기억과 archive에 선택적 JSONB 필드를 추가한다. 기존 행은 재확인 정보가 없는 상태로 남는다. 전체 DB dump 방식의 백업은 이 필드를 포함하고, 보관 후 복구 흐름도 정보를 잃지 않는다.

compaction 복구는 새 기억 ID를 부여한다. 과거 설명과 관측은 보존하지만 새 ID에 예전 연결이 유효하다고 자동 인증하지 않는다. 다른 기억이 참조한 옛 ID는 미해결로 남겨 사람이 확인하게 한다. 영향 조회는 canonical 기록과 soft-archived 기록을 대상으로 하며, 물리적으로 옮긴 archive 스냅샷은 탐색하지 않는다.

배포할 때는 새 코드를 시작하기 전에 migration을 적용한다. 구버전으로 되돌려야 할 때도 새 필드를 바로 지우지 않는다. 구버전의 보관·복구 writer는 새 정보를 잃을 수 있으므로 버전이 섞인 writer를 함께 운영하지 않는다.

## 검증 범위

| 사례 | 확인하는 결과 | 계층 |
| --- | --- | --- |
| MR1 재확인 설명 저장·조회 | 내용 연결, 보고된 관측, 원본 현재성 미확인 표시 | 도메인·HTTP/MCP·PG |
| MR2 메타데이터만 동시 수정 | 오래된 recordDigest로 덮어쓰기 거절 | PG |
| MR3 기존 호출로 본문 수정 | 예전 메타데이터 보존과 연결 불일치 | PG·문맥 |
| MR4 직접·전이·순환 영향 | 같은 범위의 등록된 영향만 반환, 순환 종료 | 도메인·PG |
| MR5 다른 조직·누락·잘림 | 정보 노출 없이 미해결·추가 검토 표시 | API·PG |
| MR6 보관·복구 | 정보 보존, 새 ID 연결 불일치, 옛 의존 ID 미해결 | PG |
| MR7 악성·비밀·과대 메타데이터 | 경계에서 거절하고 실행하지 않음 | 입력·출력 |
| MR8 기억 하나만 다른 비교 | 조건·과제·해시 대조, 필수 기억 제외 거절 | 단위·CLI |
| MR9 누락·회귀·비용 미측정 | 불충분 판정 유지, 전체 비용 한 번만 계상 | 단위·CLI |

MR1·MR3·MR4·MR5·MR7은 [재확인 도메인·전송 테스트](../packages/memory/tests/revalidation/), MR2·MR3·MR5·MR6은 [PostgreSQL 저장소 테스트](../packages/memory/tests/store/memory-repository.test.ts)가 다룬다. HTTP와 MCP 연결은 [HTTP 서버 테스트](../packages/memory/tests/app/server.test.ts)와 [MCP 서버 테스트](../packages/memory/tests/mcp/server.test.ts), MR8·MR9는 [기억 비교 테스트](../tests/memory-ablation.test.mjs)와 [제품 CLI 테스트](../tests/product-cli.test.mjs)가 다룬다. PostgreSQL 테스트는 실제 DB가 있는 환경에서만 실행된다. 실제 모델 효용 실험은 하지 않았다.
