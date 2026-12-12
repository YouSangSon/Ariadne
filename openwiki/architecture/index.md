# 파일

- [아키텍처 개요와 경계 검사](overview.md) - Ariadne가 한 체크아웃 안에서 업무 영역을 어떻게 나눠 소유하는지, 계층 의존 방향과 architecture-map.json 소유권 기록, 루트 경계 스캐너가 실제로 거절하는 의존을 설명한다.
- [루트 CLI와 제품 생명주기](root-cli.md) - bin/Ariadne.mjs가 하위 명령을 commandPlan으로 라우팅하는 방식과 setup/build/test/verify 생명주기 단계, 모듈 선택, 검증 시 환경 변수 제거, 자식 프로세스의 시그널·종료 코드 처리를 설명한다.
