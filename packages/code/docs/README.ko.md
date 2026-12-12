# Parallax 문서

[English](README.md) · **한국어**

Parallax는 Ariadne의 로컬 코드 영향 분석 모듈입니다. 저장소마다 SQLite DB 하나가 `parallax` CLI, 코딩 에이전트용 MCP 서버, 로컬 UI를 함께 뒷받침합니다. 이 페이지는 `docs/`에 있는 안내서를 모아 둡니다.

## 처음 읽을 문서

| 문서 | 내용 |
| :--- | :--- |
| [getting-started.ko.md](getting-started.ko.md) | 처음 실행: init, index, analyze, UI, MCP, CI guardrail |

## 개념과 방향

| 문서 | 내용 |
| :--- | :--- |
| [vision.ko.md](vision.ko.md) | Parallax의 목적과 만들지 않을 것 |
| [invariants.ko.md](invariants.ko.md) | 로컬 우선 저장, 비밀값 가림, 권한 모델 같은 규칙 |
| [glossary.ko.md](glossary.ko.md) | 코드와 문서에서 쓰는 용어 |
| [architecture.ko.md](architecture.ko.md) | 런타임 구조와 확장 지점 |
| [roadmap.ko.md](roadmap.ko.md) | 예정 작업 |

## 레퍼런스

| 문서 | 내용 |
| :--- | :--- |
| [cli-reference.ko.md](cli-reference.ko.md) | CLI 명령, 옵션, 종료 코드 |
| [mcp.ko.md](mcp.ko.md) | MCP 도구, 리소스, 프롬프트 |
| [report-schema.ko.md](report-schema.ko.md) | `analyze --json` 출력의 JSON Schema |
| [extending-adapters.ko.md](extending-adapters.ko.md) | semantic adapter 작성 |
| [verification.ko.md](verification.ko.md) | 테스트 단계, bench, dogfood 검사, 문서 lint |
| [operations.ko.md](operations.ko.md) | 문제 해결과 운영 |

## 소스 체크아웃

Ariadne 체크아웃에는 TypeScript 소스, 테스트, bench fixture, `packages/code/skills/`의 에이전트 스킬도 들어 있습니다. 소스 체크아웃이 필요한 안내서는 본문에 그렇게 적어 둡니다.

[패키지 README](../README.ko.md)로 돌아가기.
