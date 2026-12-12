# 파일

- [골든 계약 fixture](contracts-and-goldens.md) - contracts/ 아래 영역별 계약이 무엇을 고정하는지, Node 원본을 실제 호출해 기대값을 만드는 생성 스크립트의 --check/--write 규칙, provenance 해시, Go·Rust 구현이 같은 결과를 내는지 검사하는 방식을 설명한다.
- [검증 게이트와 CI](verification-and-ci.md) - 코어 소스 검증(scripts/verify.mjs)의 단계, 전체 npm run verify가 더하는 패키지 검사, 루트 테스트 구성, 그리고 루트 .github/workflows의 각 작업(Verify, Memory integrations, Native contracts, Security, CodeQL)이 무엇을 검증하는지와 근거를 구분하는 원칙을 설명한다.
