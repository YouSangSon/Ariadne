# 파일

- [문맥 팩과 선택형 스킬](context-pack.md) - Ariadne context 명령이 활성 REQ·handoff·결정 기록으로 예산 안의 문맥 팩을 만드는 규칙(필수 항목 보존, 선택 항목 절단, 예산 초과 시 실패)과 스킬을 이름@sha256으로 고정해 싣는 방식, skills 카탈로그를 설명한다.
- [실행 기반 요소: API 전송·파일 도구·수동 인수인계](execution-foundations.md) - modules/loop가 제공하는 Chat Completions 호환 전송의 검증·한도·오류 분류, 세 가지 파일 도구 스키마, 보호 경로와 SHA 조건부 쓰기를 하는 프로젝트 파일 어댑터, 네이티브 CLI용 수동 인수인계 패킷을 설명한다. 이를 쓰는 자동 실행기는 없다.
- [REQ 문서와 실행 계약](requirements.md) - .harness/reqs/<slug>.yaml REQ 문서의 형식과 상태, 문맥용 부분 필드 파서와 엄격한 실행 계약 파서의 차이, 계약 해시와 소스 상태 해시가 포함·제외하는 입력, 파일·Git 어댑터의 안전 한도를 설명한다.
- [공통 규칙·스킬 미러·규칙 설치와 훅](rules-skills-hooks.md) - core/AGENTS.core.md 규칙 원본, skills 원본과 .claude/.agents 생성 미러의 생성·일치 검사, install-rules/uninstall 매니페스트, adapt 적용·제거, 선택형 훅(commit-message, handoff-check, session-start)과 커밋 REQ 불변식을 설명한다.
