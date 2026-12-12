# 선택형 모듈과 온톨로지

[English](modular-ontology.en.md)

Ariadne는 진입점 하나와 서로 독립된 기능 경계를 가진다. 작업에 필요한 모듈의 의존성만 고르고, 각 모듈은 자기 데이터와 규칙을 소유한다. 이 경계는 코딩뿐 아니라 조사·문서 작성 같은 작업에도 쓰인다.

## 모듈 선택

```sh
npm run setup -- --modules ontology
npm run verify -- --modules ontology
npm run setup -- --modules memory,ontology
npm run verify -- --modules memory,ontology
```

`setup`, `build`, `test`, `verify`는 `--modules name,name` 또는 `--modules=name,name`을 받는다. `core`는 항상 포함되고, 옵션을 생략하면 전체 제품을 대상으로 한다. 알 수 없는 이름·빈 값·중복은 작업을 시작하기 전에 실패한다. 선택은 그 실행에만 적용되며 활성화 프로필이나 제거 도구가 아니다. 소스는 모두 체크아웃에 남고, 선택한 memory·code 패키지의 의존성만 설치·빌드한다. 어떤 모듈도 전역 자격 증명을 바꾸지 않는다.

| 경계 | 소유하는 것 | 실행 조건 |
| --- | --- | --- |
| Core | 요구사항, 문맥 예산, 공유 파일 안전 규칙, 실행 조율 | Node.js |
| Memory | 영속 기억, 조직 권한, 검색과 DB 스키마 | 고정된 의존성, PostgreSQL, 설정한 벡터 백엔드 |
| Code | 코드 그래프, 영향 분석, 로컬 사실 | 고정된 의존성과 로컬 SQLite 데이터 |
| Ontology | 작성한 어휘, 명시적 관계, 출처, 검토 최신성 | Node.js와 명시적으로 지정한 로컬 파일 |

온톨로지는 memory나 code 패키지 없이 동작한다. Memory도 온톨로지 없이 동작한다. 두 모듈의 소스와 저장 형식은 서로 독립적이다. `knowledge promote|index`는 별도의 위키 스냅샷 흐름이며 링크에서 유형이 있는 온톨로지 관계를 추론하지 않는다.

## DDD와 클린 아키텍처

도메인 주도 설계(DDD)는 규칙과 소유자가 다른 개념을 나눈다. 여기서는 memory, code, ontology가 각각 bounded context다. 한 모듈은 다른 모듈의 내부 구현을 import하거나 그 저장소에 쓰지 않는다. 루트 런처가 각 모듈의 공개 명령을 연결한다. 메모리 HTTP·MCP와 코드 MCP 계약은 해당 패키지가 소유하며, 온톨로지는 새 네트워크 API를 추가하지 않는다.

온톨로지 안에서는 버전이 있는 정의 파일 하나가 aggregate다. 용어 ID는 유일해야 하고, 관계는 같은 정의 안의 용어만 가리키며, 중복 간선은 허용하지 않는다. 출처는 경로와 내용 해시로 기록한다. 검토 다이제스트는 정의 전체와 관측한 출처를 가리킨다. 이는 로컬에서 검토했다는 표시일 뿐 인증·승인 권한·사실 정확성의 증명이 아니다.

| 계층 | 위치 | 허용 의존성 |
| --- | --- | --- |
| Domain | `modules/ontology/domain.mjs` | 순수 어휘 검증, 어휘 일치, 검토 상태 규칙, 공유 비밀 패턴 검사 |
| Application | `modules/ontology/application.mjs` | 도메인 규칙과 주입한 문서 읽기·출처 해시·해시 함수 |
| File adapter | `modules/ontology/files.mjs` | 제한된 로컬 읽기와 SHA-256으로 위 함수 구현 |
| CLI composition | `modules/ontology/cli.mjs` | 인자 파싱, 어댑터와 애플리케이션 연결, 출력 scrub |

도메인과 애플리케이션은 파일 시스템·프로세스·DB·CLI 코드를 import하지 않는다. 단위 테스트는 메모리 안의 포트로 유스케이스를 실행하고, 통합 테스트는 실제 임시 파일을 쓴다. 다른 어댑터도 같은 입력 계약을 제공하면 어휘 규칙을 바꾸지 않고 붙일 수 있다. 다만 새 어댑터에는 권한·실패·자원 계약이 따로 필요하다.

제한된 파일 구현은 `core/infrastructure/project-files.mjs`에 있고, `lib/project-files.mjs`가 공개 진입점을 유지한다. 원문 텍스트는 온톨로지 파일 어댑터 안에서만 쓰이며 loop 파일 도구로 노출되지 않는다. 전체 영역 경계와 검사 범위는 [아키텍처](architecture.md)에 있다.

## 로컬 온톨로지 사용법

```sh
node bin/Ariadne.mjs ontology inspect --file modules/ontology/example.json
node bin/Ariadne.mjs ontology search --file modules/ontology/example.json --query memory --limit 5
```

다른 디렉터리에서 실행할 때는 런처의 절대 경로를 쓴다. 상대 `--file` 값은 호출한 디렉터리를 기준으로, 출처 경로는 정의 파일이 있는 디렉터리를 기준으로 해석한다. 프로젝트 루트에 정의 파일을 두면 `docs/...` 같은 경로를 출처로 쓸 수 있다.

[예제 정의](../modules/ontology/example.json)의 형식은 다음과 같다.

```json
{
  "schema_version": 1,
  "terms": [
    {
      "id": "memory",
      "name": "Memory",
      "description": "Reusable knowledge with its source and scope.",
      "synonyms": ["기억"],
      "sources": ["docs/memory.md"]
    }
  ],
  "relations": []
}
```

검토 전에는 `reviewed_digest`를 넣지 않는다. 검토 뒤에 `inspect`가 반환한 64자리 소문자 다이제스트를 그 값으로 넣는다. 관계는 `from`, `type`, `to`, `sources`를 가진다. ID와 관계 유형은 영문 소문자·숫자·점·밑줄·하이픈으로 쓰고, 첫 글자는 영문자나 숫자이며, 64자를 넘지 않는다. 이름과 동의어는 어떤 언어로든 쓸 수 있다. 알 수 없는 필드와 잘못된 참조는 무시하지 않고 실패한다.

1. 용어·동의어·관계와 출처 경로를 작성한다. 출처 배열은 비워도 되지만, 그러면 근거를 연결하지 않은 주장이 된다.
2. `inspect`를 실행한다. 정의와 참조한 출처 파일을 직접 검토한다.
3. 검토를 마친 뒤에만 `digest`를 `reviewed_digest`로 기록한다. `inspect`를 다시 실행하면, 정의와 출처 바이트가 그대로일 때만 `current`가 나온다.
4. 작업 문맥을 모을 때 `search`를 실행한다. 결과를 쓰기 전에 `review_status`, `ambiguous`, 잘림 여부를 확인한다.

| 검토 상태 | 읽은 시점의 의미 |
| --- | --- |
| `unreviewed` | 다이제스트를 기록하지 않았다 |
| `current` | 기록한 다이제스트가 관측한 정의·출처와 일치한다 |
| `stale` | 정의나 출처가 바뀌어 기록한 다이제스트가 무효가 됐다 |

다이제스트에는 버전, 기록한 다이제스트를 뺀 검증된 정의, 정렬한 출처 경로·해시 쌍이 들어간다. JSON 공백과 객체 키 순서는 영향을 주지 않지만, 배열 순서와 출처의 모든 바이트는 영향을 준다. 모든 명령은 지정한 출처를 다시 읽는다. 두 번째 원본 DB, 생성 캐시, 저장된 준비 완료 표시는 없다. 출처가 없거나 읽을 수 없으면 명령이 실패한다. 정의 파일은 자기 자신을 출처로 참조할 수 없으며, hardlink 별칭도 감지해 거절한다.

검색은 Unicode NFKC 정규화와 소문자 변환 뒤 질의 전체를 부분 문자열로 찾는다. ID·이름·동의어가 정확히 같으면 먼저, 이름 일부가 맞으면 다음, 설명이 맞으면 마지막에 놓는다. 순위가 같으면 ID 순서를 따른다. 정확히 같은 이름을 여러 용어가 공유하면, limit 때문에 일부가 가려져도 `ambiguous`로 표시한다. 임베딩, 자연어 질의응답, 출처 본문 추출, 전이 추론은 하지 않는다.

`--limit`은 기본 5이며 1~20을 받는다. 일치한 용어와 그 용어에 닿는 관계를 각각 제한하고, 개수와 잘림 표시로 생략한 결과를 알려 준다. 관계는 일치 목록 밖의 용어를 가리킬 수 있다. 결과에는 참조한 출처의 경로와 해시만 들어가고 본문은 들어가지 않는다. 어휘가 일치했다고 질문에 답할 수 있다는 뜻은 아니다. 이 기능의 토큰 절감이나 모델 품질 효과는 측정하지 않았다.

정의 파일과 각 UTF-8 출처는 1 MiB 이하이며, 고유 출처는 최대 32개, 용어는 1,000개, 관계는 5,000개까지다. 용어당 동의어는 10개까지이고, 이름과 동의어는 200자, 설명은 2,000자, 질의는 256자까지다. 이 한도는 문자·행 기준이며 tokenizer 예산이 아니다. 경로 탈출·보호 경로·symlink는 공유 읽기 모듈이 거절한다. 비밀처럼 보이는 구조적 ID·경로는 거절하고, 표시 텍스트는 JSON으로 인코딩하기 전에 scrub한다. 신뢰할 수 있고 안정된 작업 공간에서 사용한다. 이 읽기는 원자적 다중 파일 스냅샷이 아니며 동시에 파일을 바꾸는 악의적 writer를 막는 OS sandbox도 아니다.

## NVIDIA auto-ontology에서 가져온 것

[NVIDIA/auto-ontology](https://github.com/NVIDIA/auto-ontology)를 검토했다. Ariadne는 더 작은 로컬 어휘 흐름을 독자적으로 구현했으며 NVIDIA의 소스 코드·의존성·서비스를 포함하지 않는다.

| Upstream 개념 | Ariadne의 결정 |
| --- | --- |
| 용어, 동의어, 명시적 관계 | 안정된 ID와 검증한 참조를 가진 작성 정의로 채택 |
| 사람의 인증(certification) | 정의와 출처 바이트에 묶인 다이제스트로 변형. 자동 인증 없음 |
| 답변 가능성 coverage | 어휘 일치 수와 모호성만 유지. 답변 가능성으로 표시하지 않음 |
| 스키마 수집, SQL 속성, SQL 실행 | 보류. DB 권한과 실행 계약이 이 모듈 범위를 넘는다 |
| MCP와 모델 공급자 조율 | 기존 Ariadne 모듈 계약을 유지. 새 서비스나 공급자 설정을 추가하지 않음 |
| 모델 교환·내보내기 | 출처와 검토를 잃지 않는 계약이 생길 때까지 보류 |

Upstream에서는 용어 텍스트를 바꾼 뒤에도 인증 표시가 남을 수 있다(`auto_ontology/dal/terms.py`의 term 갱신). coverage 계산은 검색된 엔티티 일치를 센다(`auto_ontology/retrieval/entity_coverage/agents/coverage.py`). 이 두 관찰 때문에 Ariadne는 검토를 정의 버전에 묶고 결과 주장을 좁혔다. 나중에 upstream 코드를 가져온다면 해당 라이선스와 고지를 따로 지켜야 한다.

## 설계 선택과 검증

저장되는 모듈 프로필과 Markdown 컴파일러도 검토했다. 둘 다 설치 상태 복구, 파싱 규칙, 생성 상태 무효화를 더한다. 명시적 선택과 작성한 JSON aggregate만으로 현재 요구를 충족하고 일관성을 맞출 상태도 적다. 정의 전체를 한 번에 검토하는 방식은 의도적으로 거칠다. 하나만 바뀌어도 검토가 무효가 되지만 규칙이 분명하다. 실제 사용에서 필요해지면 항목별 검토를 추가할 수 있다.

소스 전용 검증(`node scripts/verify.mjs`)은 memory·code 의존성 없이 코어와 온톨로지 테스트를 실행한다. 패키지를 선택하면 그 패키지의 검증이 추가되고, code를 선택하면 루트 코드 통합 테스트도 실행한다. 기본 `npm run verify`는 전체 로컬 제품 검증이다. PostgreSQL·pgvector, transformer, 모듈 간 MCP 검사는 전용 CI 작업과 일회용 환경에서 실행한다. 로컬 소스·패키지 테스트 통과가 이 통합 결과를 대신하지 않는다.

Node 구현의 선택된 동작은 [Node 골든](../contracts/ontology/node-v1/README.md)과 [파일·CLI 골든](../contracts/ontology/files-cli-v1/README.md)이 고정한다. 실험용 Go 실행 파일도 읽기 전용 `ontology inspect`와 `ontology search`를 제공한다. 사용법과 범위는 [실험용 Go·Rust 런타임](native-runtimes.md)에 있다.
