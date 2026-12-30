# Parallax

[English](README.md) · **한국어**

Parallax는 [Ariadne](https://github.com/YouSangSon/Ariadne)의 코드 영향 분석 모듈입니다. 저장소를 로컬 SQLite 그래프로 인덱싱하고, 변경이 어떤 코드·테스트·문서·계약에 영향을 줄 수 있는지 근거와 함께 보여 줍니다. 코딩 에이전트는 MCP 서버로, 사람은 CLI와 로컬 UI로 같은 그래프를 봅니다.

이 패키지는 `package.json`에 `"private": true`로 표시되어 있으며 Ariadne 저장소 안에서만 배포됩니다. 명령 이름은 `parallax`이고, 데이터는 `<repo>/.parallax/`에 저장합니다. 이 디렉터리에는 인덱스뿐 아니라 에이전트 메모리도 들어 있으므로 지워도 되는 캐시가 아니라 사용자 데이터로 다뤄야 합니다.

아래 설치·사용 방법은 필요한 허가를 받은 경우에 적용됩니다. [라이선스](#라이선스)를 참고하세요.

## 설치

| 항목 | 요구 사항 |
| :--- | :--- |
| Node.js | 이 패키지는 `>=24.0.0`, Ariadne 루트는 `>=24.22.2`가 필요합니다. Parallax는 내장 `node:sqlite`를 쓰므로 experimental 경고가 나올 수 있습니다. |
| 분석할 저장소 | 로컬 읽기·쓰기 권한이 필요합니다. Parallax가 저장소 안에 `.parallax/`와 SQLite DB를 만듭니다. |
| 네트워크 | 인덱싱과 분석에는 필요하지 않습니다. 임베딩 모델 다운로드와 설정한 LLM provider는 직접 호출할 때만 네트워크를 씁니다. |

Ariadne 체크아웃에서 `code` 모듈을 설치합니다.

```bash
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne
npm run setup -- --modules code
```

명령은 분석할 저장소에서 실행합니다. Ariadne 런처는 `code <command>`를 Parallax CLI로 넘깁니다.

```bash
cd /path/to/target-repo
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
```

`parallax`를 바로 호출하려면 패키지를 한 번 링크합니다.

```bash
cd /path/to/Ariadne/packages/code
npm link
```

이 문서의 나머지 예시는 `parallax` 형태로 씁니다.

## 변경 분석

```bash
parallax init
parallax index
parallax analyze --changed src/auth/session.ts --depth 2
parallax analyze --base main --head HEAD
```

`analyze`는 `.parallax/reports/` 아래에 Markdown 보고서를 저장하고 요약을 출력합니다. `--json`을 주면 전체 보고서를 stdout으로만 출력하고 저장하지 않습니다. 출력 형식은 [보고서 JSON Schema](docs/report-schema.ko.md)를 따릅니다.

`analyze`는 영향받는 파일을 찾으면 종료 코드 `1`을 반환합니다. CI와 에이전트 hook이 영향 여부를 신호로 쓸 수 있게 한 동작입니다. `--fail-on proven|inferred|heuristic`은 영향받는 파일이 그 신뢰도에 이를 때만 실패하고, `--fail-on none`은 실패하지 않습니다.

clean Git 체크아웃에서 `parallax index`는 스캔한 입력과 선택한 Git 이력이 그대로면 이전 그래프를 재사용합니다. 이때도 파일 본문은 모두 읽습니다. 1 MB보다 큰 파일은 건너뛰고 coverage 경고로 알립니다. `--max-file-bytes <n>`으로 한도를 바꿀 수 있으며, 이 옵션을 주면 항상 전체 인덱싱을 합니다.

저장한 보고서는 로컬 UI에서 엽니다.

```bash
parallax ui
parallax ui --report <report-id> --port 3717
```

UI에는 로그인이 없습니다. `127.0.0.1`에서만 열리지만, 실행하는 동안 같은 컴퓨터의 모든 사용자가 인덱스와 보고서를 읽을 수 있습니다. 여러 사람이 함께 쓰는 컴퓨터에서는 실행하지 마세요.

UI는 선택한 영향 경로, 필터, 정책 프리셋을 URL에 남깁니다. 툴바에서 현재 화면을 JSON, 영향 경로 CSV, PNG/SVG 영향 맵으로 내보낼 수 있습니다.

같은 흐름을 MCP와 CI까지 이어서 보려면 [시작하기](docs/getting-started.ko.md)를 읽으세요.

## CI와 Git hook에서 쓰기

### GitHub Action

`packages/code/action.yml`은 composite action입니다. `parallax init`, `parallax index`, `parallax pr triage`를 차례로 실행해 SARIF 파일을 쓰고, triage 요약을 job summary에 덧붙입니다. SARIF 업로드는 워크플로에 남겨 두어 `security-events: write` 권한이 드러나게 합니다.

```yaml
permissions:
  contents: read
  security-events: write
steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 0
  # 여기서 parallax CLI를 설치합니다(아래 설명 참고).
  - uses: YouSangSon/Ariadne/packages/code@<ref>
    with:
      base: ${{ github.event.pull_request.base.sha }}
      head: ${{ github.event.pull_request.head.sha }}
      sarif-output: parallax.sarif
      sarif-category: parallax-pr
      fail-on: none
  - uses: github/codeql-action/upload-sarif@v4
    with:
      sarif_file: parallax.sarif
      category: parallax-pr
```

`<ref>`에는 Ariadne 태그나 커밋 SHA를 넣습니다. action은 `PATH`에 있는 `parallax` 명령을, 없으면 `node_modules/.bin`의 것을 실행하므로 이 단계 전에 CLI를 설치해야 합니다. 예를 들어 Ariadne를 체크아웃하고 `packages/code`에서 `npm ci && npm run build`를 실행한 뒤 `npm link`를 실행합니다. 이 단계를 빼면 action이 종료 코드 2로 실패합니다. npm의 `parallax` 패키지는 이 도구가 아니므로 `npx`를 쓰지 않습니다.

action에는 `changed`(쉼표로 구분한 파일 목록)나 `base`(필요하면 `head`도)를 넘깁니다. 그 밖의 입력은 `query`, `budget`, `sarif-output`, `sarif-category`, `fail-on`입니다. 결과가 있어도 업로드 단계가 실행되어야 하면 `fail-on: none`을 유지하고, job을 실패시키는 단계는 `parallax analyze --base <sha> --fail-on proven`처럼 따로 둡니다.

checkout 단계의 `fetch-depth: 0`은 그대로 둡니다. 이력이 없으면 Parallax가 base 커밋과 비교할 수 없어 종료 코드 2로 멈춥니다.

처음에는 `fail-on: none`으로 두고 한동안 보고서만 확인합니다. 그다음 `--fail-on proven`으로 막습니다. 영향 분석이 모든 의존 관계를 찾지는 못하므로, main 브랜치나 야간 작업에서 전체 테스트도 정기적으로 실행합니다.

### Git hook

```bash
parallax install-hook --hook pre-commit --fail-on proven
parallax install-hook --hook pre-push --fail-on proven
parallax install-hook --hook all --dry-run
```

설치 명령은 현재 Git hooks 디렉터리에만 쓰고 `core.hooksPath`를 따릅니다. Parallax가 만들지 않은 기존 hook은 `--force`를 주지 않으면 건너뜁니다. hook을 우회하려면 `PARALLAX_SKIP_HOOK=1`을 설정하거나 Git의 `--no-verify`를 씁니다.

## 인덱싱 대상

| 영역 | 범위 |
| :--- | :--- |
| TypeScript / JavaScript | parser 기반 import, 선언, class·interface 상속, 호출 지점, 타입이 있는 receiver |
| JVM / Spring Boot | endpoint, 선언, 설정, 테스트 근거 |
| Python / Go / Rust | 선언과 테스트 관계 중심의 경량 adapter |
| Markdown 작업 문서 | 정책, 제안서, PRD, 결정 문서를 코드와 연결 |
| 설정 / 인프라 | shell, YAML, JSON, TOML, Dockerfile, Makefile, Terraform, CODEOWNERS 등 |
| 패키지 manifest와 lockfile | `package.json`, `pom.xml`, `build.gradle(.kts)`, `go.mod`, `Cargo.toml`, `pyproject.toml`, 그리고 `package-lock.json`, `Cargo.lock`, `poetry.lock`의 전이 의존성 |
| SCIP | `parallax scip import`는 SCIP 인덱스의 definition·reference edge를 더하고, `parallax scip export`는 SCIP 호환 JSON을 씁니다 |

adapter마다 신뢰도와 알려진 한계를 보고합니다. 모든 관계는 출처 파일, 줄, 코드 조각을 근거로 남기고 `proven`, `inferred`, `heuristic`, `unknown` 중 하나로 표시합니다.

### 워크스페이스와 계약

워크스페이스에는 `.parallax/workspace.json`에 직접 허용한 로컬 저장소와 패키지 디렉터리만 등록합니다. Parallax는 이를 clone하거나 가져오지 않습니다. provider endpoint와 consumer 파일을 연결하고, OpenAPI·GraphQL·Protobuf·AsyncAPI·JSON Schema·Avro 변경을 `breaking`, `non-breaking`, `unknown`으로 분류합니다.

```bash
parallax workspace init --name platform --service api
parallax workspace add-repo ../web --name platform --service web
parallax workspace resolve-contracts --name platform --json
parallax workspace contract-diff --contract openapi.yaml --name platform --json
```

### 에이전트 메모리

에이전트는 결정과 관찰을 같은 DB에 내용 주소 기반 fact로 저장할 수 있습니다.

| 명령 | 역할 |
| :--- | :--- |
| `remember` / `retract` | entity에 대한 fact를 기록하거나 철회 |
| `forget` | fact와 그 글을 완전히 삭제 |
| `recall` | entity, attribute, 키워드, 의미 유사도로 fact 조회 |
| `branch` / `merge` | 데이터를 복사하지 않고 추론 흐름을 나누고 합침 |
| `trace` | fact의 출처 사슬을 따라감 |
| `profile` | entity의 코드 관계, 에이전트 fact, 요약을 한 번에 반환 |
| `reflect` | 지정한 LLM으로 오래된 fact를 요약. 호출할 때만 실행 |

```bash
parallax remember --entity src/auth/session.ts \
  --attribute decision --value "Allow JWT clock skew of 60s"
parallax recall --entity src/auth/session.ts
parallax profile --entity src/auth/session.ts
```

## MCP 서버

```bash
parallax mcp serve
parallax install-agent --dry-run
```

`mcp serve`는 stdio MCP 서버를 시작합니다. `install-agent`는 다른 항목을 건드리지 않고 클라이언트의 `mcpServers` 설정에 서버를 추가하며, `--dry-run`은 결과만 미리 보여 줍니다. Ariadne 런처로 실행하면 서버 이름이 `ariadne-code`로 등록됩니다.

서버는 영향 분석, context pack, 인덱스 검색, 읽기 전용 그래프 질의, 계약 diff, 에이전트 메모리 도구를 제공합니다. 그래프 export는 도구가 아니라 `parallax://reports/{reportId}/graph/{format}` 리소스입니다. 도구별 부작용과 워크플로 프롬프트는 [MCP 문서](docs/mcp.ko.md)에 있습니다.

## 안전 모델

| 원칙 | 의미 |
| :--- | :--- |
| 로컬 우선 | 인덱싱과 분석 데이터는 분석 대상 저장소의 `.parallax/`에만 저장 |
| 명시적 워크스페이스 | 저장소 간 분석은 직접 등록한 저장소와 디렉터리만 대상 |
| 비밀값 가림 | 알려진 형식의 비밀값은 저장하거나 출력하기 전에 가림. 알 수 없는 token 형식은 인식하지 못함 |
| 소스 수정 없음 | Parallax는 소스 파일을 고치지 않고 영향과 근거만 보고. MCP 분석 도구는 `.parallax/impact.db`에 context pack과 telemetry 행을 추가할 수 있고, 명시적 메모리 도구는 fact를 기록 |
| 재현 가능한 핵심 | 오프라인 fixture로 정적 영향 결과를 고정. 생성 ID, 시각, 모델 기반 메모리는 바이트 단위 재현 대상이 아님 |

전체 원칙은 [불변 조건](docs/invariants.ko.md)을 참고하세요.

## 한계

- 모든 언어를 타입 수준까지 분석하지는 않습니다. 보고서에서 adapter별 신뢰도와 알려진 한계를 확인하세요.
- GraphQL·Protobuf·AsyncAPI의 생성 클라이언트 사용 그래프와 Avro schema registry 해석은 구현되지 않았습니다.
- npm, Cargo, Poetry 외의 lockfile과 semver 범위 영향은 인덱싱하지 않습니다.
- MCP에는 Obsidian, GitHub, Jira 같은 외부 시스템으로 쓰는 기능이 없습니다.

## 개발

```bash
cd packages/code
npm run lint
npm test
npm run verify
```

`npm run verify`가 전체 검증입니다. 타입 검사, 문서 lint, schema와 fixture 검사, 설치 smoke, 단위 테스트, dogfood 테스트, 정확도 bench, 의존성 감사를 모두 실행합니다. 각 단계는 [검증 문서](docs/verification.ko.md)에, 작업 방식은 이 디렉터리의 `CONTRIBUTING.ko.md`에 있습니다.

## 문서

| 문서 | 내용 |
| :--- | :--- |
| [docs/README.ko.md](docs/README.ko.md) | 문서 목록 |
| [docs/getting-started.ko.md](docs/getting-started.ko.md) | 처음 실행: init, index, analyze, UI, MCP, CI |
| [docs/cli-reference.ko.md](docs/cli-reference.ko.md) | CLI 명령, 옵션, 종료 코드 |
| [docs/mcp.ko.md](docs/mcp.ko.md) | MCP 도구, 리소스, 프롬프트 |
| [docs/report-schema.ko.md](docs/report-schema.ko.md) | `analyze --json` 출력의 JSON Schema |
| [docs/architecture.ko.md](docs/architecture.ko.md) | 런타임 구조와 확장 지점 |
| [docs/extending-adapters.ko.md](docs/extending-adapters.ko.md) | semantic adapter 작성 |
| [docs/verification.ko.md](docs/verification.ko.md) | 테스트 단계, bench, dogfood 검사 |
| [docs/operations.ko.md](docs/operations.ko.md) | 문제 해결과 운영 |
| [docs/vision.ko.md](docs/vision.ko.md) · [docs/roadmap.ko.md](docs/roadmap.ko.md) | 방향과 예정 작업 |

## 라이선스

Copyright 2026 YouSangSon. Apache License 2.0으로 배포합니다. [LICENSE](LICENSE)의 조건을 지키면 자유롭게 사용·수정·재배포할 수 있습니다. 제3자 자료에는 각자의 라이선스가 적용됩니다.
