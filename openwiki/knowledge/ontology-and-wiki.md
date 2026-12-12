---
type: component
title: 온톨로지와 위키 승격
description: 사용자가 작성한 JSON 온톨로지의 검증 규칙, 출처 해시와 검토 상태(digest), 어휘 검색 점수 규칙, 그리고 llm-wiki가 .harness 기록을 Obsidian 볼트 페이지로 승격하고 위키링크 관계 인덱스를 재생성하는 방식을 설명한다.
tags: [ontology, vocabulary, review-digest, llm-wiki, obsidian]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-12T08:02:09.750Z
sources:
  - id: openwiki-source-5c96afae607750081dacf05f
    resource: repo://core/domain/product.mjs
  - id: openwiki-source-869f2766c3dfefe4a6059555
    resource: repo://docs/modular-ontology.md
  - id: openwiki-source-423b48210b4f4000c4befb4b
    resource: repo://modules/llm-wiki/application.mjs
  - id: openwiki-source-e161664a9df3130548ecbb41
    resource: repo://modules/llm-wiki/domain.mjs
  - id: openwiki-source-00afcb5b050340245ac540ff
    resource: repo://modules/llm-wiki/files.mjs
  - id: openwiki-source-bc2930344a0f329957635530
    resource: repo://modules/ontology/application.mjs
  - id: openwiki-source-29058a9c49f280f62a8dafd8
    resource: repo://modules/ontology/cli.mjs
  - id: openwiki-source-8e268c975b08b60b54ef0e29
    resource: repo://modules/ontology/domain.mjs
  - id: openwiki-source-0bcda3baa7383871fa23940a
    resource: repo://modules/ontology/files.mjs
  - id: openwiki-source-9da387092a8cf7b229e01593
    resource: repo://tests/llm-wiki.test.mjs
  - id: openwiki-source-58cb83de3e77c9d74bf888de
    resource: repo://tests/ontology.test.mjs
generated: { by: "claude-code", at: "2026-12-12T08:02:09.750Z" }
---

# 온톨로지와 위키 승격

지식 관련 기능은 서로 독립된 두 흐름이다.

| 흐름 | 명령 | 입력 | 출력 | 성격 |
| --- | --- | --- | --- | --- |
| 온톨로지 | `Ariadne ontology inspect\|search` | 사용자가 작성한 JSON 정의 파일 | JSON(stdout) | 읽기 전용 어휘 조회 |
| 위키 승격 | `Ariadne knowledge promote\|index` | `.harness/` 기록, 볼트의 Markdown | 볼트에 Markdown 파일 | 파생 스냅샷 생성 |

위키 승격은 링크에서 유형이 있는 온톨로지 관계를 추론하지 않는다. 온톨로지는 memory·code 패키지 없이 동작하고, 네트워크 API나 모델 호출을 추가하지 않는다.

## 온톨로지 정의 파일

`modules/ontology/example.json`이 예시다. 정의는 `schema_version: 1`, `terms`, `relations`, 선택적 `reviewed_digest`만 가진다. 알 수 없는 필드는 무시하지 않고 실패한다.

| 대상 | 필드 | 규칙 |
| --- | --- | --- |
| 용어(최대 1000) | `id`, `name`, `description`, `synonyms`, `sources` | `id`는 `[a-z0-9][a-z0-9._-]{0,63}`이고 비밀 형태가 아니며 중복 불가. 이름 200자, 설명 2000자 이하. 동의어는 최대 10개이고 정규화 후 중복 불가 |
| 관계(최대 5000) | `from`, `type`, `to`, `sources` | `from`·`to`는 같은 정의의 용어여야 하고 같은 `(from, type, to)` 중복 불가 |
| 출처(항목당 최대 32) | 상대 경로 문자열 | 512자 이하, 역슬래시·드라이브·탭·줄바꿈·빈 조각·`.`·`..` 금지, 비밀 형태 금지, 중복 불가 |

텍스트 값에는 제어 문자를 쓸 수 없다. 이름과 동의어는 어떤 언어로든 쓸 수 있다.

## 출처 해시와 검토 상태

`loadOntology`는 정의를 검증한 뒤 모든 용어·관계의 출처 경로를 모아 중복을 없애고 정렬한다. 고유 출처가 32개를 넘으면 출처를 읽기 전에 실패한다. 각 출처는 정의 파일이 있는 디렉터리를 root로 `readProjectText`를 거쳐 읽으므로 보호 경로·symlink·1 MiB 초과·UTF-8이 아닌 파일은 거절된다. 정의 파일 자체(같은 inode 포함)는 출처가 될 수 없다.

digest는 다음 JSON의 SHA-256이다.

```text
{ fingerprint_version: 1, definition(검증·정규화한 terms·relations), source_hashes: [{ path, sha256 }] }
```

따라서 JSON 들여쓰기만 바꾸면 digest가 같고, 용어 정의나 출처 파일 바이트가 바뀌면 digest가 바뀐다. 검토 상태는 다음과 같다.

| `reviewed_digest` | 상태 |
| --- | --- |
| 없음 | `unreviewed` |
| 현재 digest와 같음 | `current` |
| 다름 | `stale` |

작성자는 검토한 뒤 `inspect`가 돌려준 digest를 `reviewed_digest`로 적는다. 이 표시는 로컬에서 검토했다는 기록일 뿐 인증, 승인 권한, 사실 정확성의 증명이 아니다.

## 명령과 검색 규칙

```sh
Ariadne ontology inspect --file ontology.json
Ariadne ontology search --file ontology.json --query text [--limit 5]
```

- `inspect`는 digest, 검토 상태, 용어·관계 수, 출처 없는 용어·관계 수, 출처 해시 목록을 낸다.
- `search`의 질의는 256자 이하이고, `--limit`은 1~20(기본 5)이다. 옵션 중복이나 잘못된 값은 거절한다.
- 질의와 라벨은 Unicode NFKC 정규화와 소문자 변환을 거친다. 점수는 ID·이름·동의어 중 하나와 정확히 같으면 3, 일부가 포함되면 2, 설명에 포함되면 1이다. 점수가 같으면 ID 순서다.
- 점수 3인 용어가 둘 이상이면 limit에 가려지더라도 `ambiguous: true`다.
- 결과 용어에 닿는 관계도 limit으로 자르고, `total_matches`·`truncated`·`total_relations`·`relations_truncated`로 생략 여부를 알린다. 관계는 일치 목록 밖 용어를 가리킬 수 있다.
- 결과에는 참조한 출처의 경로와 해시만 들어가고 본문은 들어가지 않는다. 모든 출력 문자열과 오류는 scrub한다. 오류는 종료 코드 2다.

임베딩, 자연어 질의응답, 출처 본문 추출, 전이 추론, SQL 실행은 하지 않는다. 어휘가 일치했다고 질문에 답할 수 있다는 뜻은 아니다.

## 위키 승격 (llm-wiki)

`modules/llm-wiki`는 선택 모듈이며 Obsidian 볼트 경로만 있으면 된다. 원본은 항상 `.harness/`이고, 볼트 페이지는 파생 스냅샷이다. 산출물은 `<vault>/Projects/<project>/Long/llm-wiki/` 아래에 쓴다. 파일명, H1, 위키링크 이름을 같게 맞춘다.

```sh
Ariadne knowledge promote --vault <vault> --project <name> [--root <repo>] [--date YYYY-MM-DD]
Ariadne knowledge index --vault <vault> --project <name>
```

**promote**는 `.harness/decisions.md`, `.harness/handoff/LATEST.md`, `.harness/reqs/*.yaml`을 읽어 `wiki/sources/<date> <project> harness sync.md` 한 장을 만든다. 본문은 Decisions, `status: verified`인 REQ의 `req_id — title`, Handoff 세 섹션이다. 전체 본문은 볼트에 쓰기 전에 scrub한다. 내용이 같으면 쓰지 않으며(`changed=0`), 바뀌었을 때만 `log.md`에 승격 기록 한 줄을 추가한다(이미 있으면 생략).

**index**는 볼트 전체의 Markdown 파일 이름을 존재하는 노트 목록으로 쓰고, llm-wiki 디렉터리의 페이지에서 `[[링크]]`를 뽑는다. 코드 블록과 인라인 코드 안의 링크는 무시하고, 인덱스 페이지 자신도 건너뛴다. 대상이 볼트에 있으면 관계, 없으면 미해결 링크로 분류해 `wiki/graphs/<project> Ontology Index.md`를 매번 전체 다시 쓴다. 원본에서 링크를 지우고 다시 실행하면 관계도 사라진다. 볼트가 바뀐 뒤 재실행하기 전까지 인덱스는 오래된 상태일 수 있다.

## 검증

```sh
node --test tests/ontology.test.mjs tests/llm-wiki.test.mjs
```

`tests/ontology.test.mjs`는 파일 시스템 없는 포트 실행, JSON 형식과 무관한 digest, ambiguous 판정과 관계 상한, 출처 읽기 전 스키마 실패, 자기 참조·같은 inode·symlink·보호 경로 거절, 다른 cwd에서의 CLI를 확인한다. `contracts/ontology/node-v1`과 `files-cli-v1`이 Node 동작을 골든으로 고정하며, 실험용 Go 실행 파일도 읽기 전용 `ontology inspect|search`를 같은 골든으로 대조한다([골든 계약 fixture](../testing/contracts-and-goldens.md), [실험용 Go 런타임](../runtime/go.md)).

## 관련 페이지

- [아키텍처 개요와 경계 검사](../architecture/overview.md)
- [문맥 팩과 선택형 스킬](../harness/context-pack.md)
- [실험용 Go 런타임](../runtime/go.md)
- [골든 계약 fixture](../testing/contracts-and-goldens.md)
