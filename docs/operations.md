# Ariadne 운영 가이드

[English](operations.en.md)

Ariadne를 설치하고, 대상 저장소와 에이전트 도구에 연결하고, 갱신·제거하는 절차를 정리한다. 기능 소개와 모듈 선택은 [README](../README.md), 내부 구조는 [아키텍처](architecture.md)에 있다.

## 준비

개발·검증 도구 버전은 저장소 루트의 `.tool-versions`가 정한다.

| 도구 | 버전 | 용도 |
| --- | --- | --- |
| Node.js | 24.22.2 | 제품 전체. `package.json`의 `engines`도 `>=24.22.2` |
| Go | 1.27.4 | 실험용 Go 런타임과 체크아웃용 Go 런처. CGO와 C 컴파일러 필요 |
| Rust | 1.93.0 | 실험용 Rust worker와 계산 실행 파일 |
| Python | 3.14.5 | native 적합성 시험 도구 |

asdf를 쓰면 `asdf install`로 준비한다. Node 제품만 쓸 때는 Go·Rust·Python이 필요 없다. 영속 메모리를 쓰려면 PostgreSQL과 벡터 저장소(Qdrant 또는 pgvector)가 추가로 필요하다. `packages/memory`의 Docker Compose 파일로 로컬에서 띄울 수 있다.

Codex CLI는 프로젝트를 신뢰(trusted)로 승인해야 그 프로젝트의 `.codex/config.toml`을 읽는다. 승인하지 않으면 프로젝트의 sandbox·훅 설정이 적용되지 않는다.

## 제품 설치

```sh
git clone https://github.com/YouSangSon/Ariadne.git
cd Ariadne
npm run setup
npm run verify
node bin/Ariadne.mjs --help
```

`setup`과 `verify`에 `--modules core,ontology,memory,code` 중 필요한 이름을 쉼표로 지정할 수 있다. `core`는 항상 포함된다. 선택은 저장되지 않으므로 다음 실행에도 같은 옵션을 준다. 선택을 바꿔도 이미 설치한 의존성이나 저장된 데이터는 지우지 않는다.

## 대상 저장소에서 실행

코드 분석·문맥·메모리 같은 실행 명령은 작업할 저장소에서 런처의 절대 경로로 실행한다. 런처는 호출한 위치를 작업 디렉터리로 유지한다. 설치·빌드·감사·백업 스크립트만 내부 패키지 디렉터리에서 실행된다.

```sh
cd /path/to/project
node /path/to/Ariadne/bin/Ariadne.mjs code init
node /path/to/Ariadne/bin/Ariadne.mjs code index
node /path/to/Ariadne/bin/Ariadne.mjs code analyze --changed src/example.ts --fail-on none
node /path/to/Ariadne/bin/Ariadne.mjs context --root . --req my-task
```

코드 명령은 대상 저장소의 `.parallax/`에 데이터와 설정을 둔다. 전체 명령은 `node /path/to/Ariadne/bin/Ariadne.mjs code --help`와 [코드 CLI 참조](../packages/code/docs/cli-reference.ko.md)에 있다.

## 자료로 보고서 만들기

`task`는 자료 파일을 읽고 근거 번호가 붙은 `report.md`를 만든다. 자료 내용은 모델 공급자에게 전송되고 유료 호출을 쓴다. 로그인된 Claude Code CLI가 필요하다.

```bash
node /path/to/Ariadne/bin/Ariadne.mjs task run --workspace ./report --goal "세 요금제의 비용 비교" \
  --source a.md --source b.md --source c.md --model claude-opus-5-6 --max-budget-usd 2
node /path/to/Ariadne/bin/Ariadne.mjs task status --workspace ./report
node /path/to/Ariadne/bin/Ariadne.mjs task stop --workspace ./report
node /path/to/Ariadne/bin/Ariadne.mjs task resume --workspace ./report
```

자료마다 사실을 뽑는 호출이 한 번, 보고서를 쓰는 호출이 한 번 있다. 모델에는 도구를 주지 않는다. 인용문이 자료 원문에 없거나, 근거 번호가 없는 문단이 있으면 완료하지 않는다. 이 검사는 문장이 가리키는 근거가 있는지만 본다. 문장이 근거에서 옳게 나왔는지, 본문에 따옴표로 옮긴 말이 원문과 같은지, 제목이 맞는지는 사람이 확인해야 한다. 표·코드 블록·HTML·이미지와 자료에 없는 링크가 든 보고서도 완료하지 않는다.

| 상태 | 뜻 |
| --- | --- |
| `running` | 다른 프로세스가 실행하고 있다 |
| `completed` | 보고서와 자료가 완료 시점과 같다 |
| `stale` | 완료한 뒤 자료나 보고서가 바뀌었다. `resume`은 바뀐 자료와 그 영향을 받는 보고서만 다시 만든다. 보고서를 직접 고친 내용은 덮어쓴다 |
| `stopped`, `blocked` | 사용자가 멈췄거나, 검사·예산·모델 오류로 멈췄다. `resume`으로 이어 간다. 이전에 완료한 `report.md`가 있으면 지우지 않으므로 지금 자료와 다를 수 있다 |
| `unknown` | 결과를 남기지 못하고 끝난 호출이 있다. `resume`은 그 모델 프로세스가 살아 있으면 거절한다 |
| `interrupted` | 호출 사이에 끝났다. `resume`으로 이어 간다 |

`status`는 실행 중이 아닐 때 다음 `resume`이 부를 단계와 이유를 `next_calls`에 보여 준다. 모델은 부르지 않는다. 비용을 승인하기 전에 이 목록을 본다.

```json
"next_calls": [
  { "step": "source 2", "reason": "the source changed" },
  { "step": "report", "reason": "depends on source 2" }
]
```

목록은 최대 횟수다. 다시 뽑은 사실이 전과 같거나 중간에 멈추면 더 적게 부른다. `status`를 본 뒤 자료를 고치면 목록도 달라지므로 다시 확인한다. `resume`은 시작할 때 자료를 한 번에 읽고 같은 목록을 출력한 뒤 바로 호출한다. 실행 중에 바뀐 자료는 그 실행에 반영하지 않고 `stale`로 알린다. 남은 예산은 목록에 반영하지 않으므로, 예산을 다 썼으면 `resume`에 더 큰 `--max-budget-usd`를 줘야 목록대로 부른다. 자료를 읽을 수 없거나, 복사한 폴더이거나, 이전 모델 프로세스가 살아 있으면 `next_calls` 대신 `next_blocked`에 이유가 나온다.

`--max-budget-usd`는 작업 전체의 상한이고, 호출마다 단계 수로 나눈 몫까지만 쓴다. 비용을 확인하지 못한 호출은 그 몫을 모두 쓴 것으로 계산하고 `unknown_calls`에 센다. 상한은 CLI가 집행하므로 마지막 응답 때문에 조금 넘을 수 있다. 호출 한 번은 5분까지다. `--timeout-seconds`로 바꾸며(최대 3600), `resume`도 그 값을 쓴다. 복사하거나 다른 사람에게 받은 작업 폴더는 `resume`할 수 없다. 기록에 적힌 자료 경로를 그대로 읽어 전송하지 않기 위해서다. 백업에서 복원한 폴더도 거절될 수 있으며, 그때는 `run`으로 새로 시작한다. 기록은 `<workspace>/.ariadne-task/`에 남으며 자료에서 뽑은 문장이 들어 있다.

## 코드 고치기

`task run --repo`는 저장소를 복사해 모델에게 고치게 하고, 바뀐 내용을 또 다른 새 사본에 옮겨 검사한다. 통과하면 `change.patch`를 남긴다. 원본 저장소는 바꾸지 않으며 적용은 사람이 한다. 모델이 여는 파일은 모델 공급자에게 전송되고 유료 호출을 쓴다.

```bash
npm install -g @anthropic-ai/sandbox-runtime@0.0.84
node /path/to/Ariadne/bin/Ariadne.mjs task run --workspace ./fix --repo ../my-app \
  --goal "빈 이름이면 오류를 돌려주기" --check "npm test" --include node_modules \
  --model claude-opus-5-6 --max-budget-usd 2
git -C "$(git -C ../my-app rev-parse --show-toplevel)" apply "$PWD/fix/change.patch"
```

- **복사하는 것:** `HEAD` 커밋과 `--include`로 적은 경로뿐이다. 커밋하지 않은 변경은 들어가지 않으며, 있으면 개수를 알려 준다. 하위 모듈이 있는 저장소는 지원하지 않는다.
- **저장소 맨 위가 아닌 폴더:** `--repo ../my-app/packages/app`처럼 적어도 저장소 전체를 복사한다. 검사는 저장소 맨 위에서 돌고, `--include`·`--protect`·`--allow-change` 경로도 맨 위를 기준으로 적는다.
- **완료 조건:** 모델의 말이 아니라 새 사본에서 돌린 `--check`의 종료 코드로 정한다. `node_modules` 같은 `--include` 경로는 모델이 쓰던 것이 아니라 처음 복사한 것을 쓴다.
- **허락 없이는 patch에 넣지 않는 것:** `package.json`, lockfile, 시험 설정처럼 검사 방법을 정하는 파일과 `--check`에 경로를 적은 파일이다. patch를 적용하거나 push하면 샌드박스 밖에서 효과를 내는 파일도 넣지 않는다. 검사가 실행해 보지 않는 파일이기 때문이다.
  - CI: `.github/`, `.gitlab-ci.yml`, `.circleci/`, `Jenkinsfile`, `azure-pipelines.yml`
  - Git hook: `.husky/`, `.githooks/`, `.pre-commit-config.yaml`, `lefthook.yml`
  - 편집기: `.vscode/`, `.idea/`, `.devcontainer/`
  - 에이전트: `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, `.cursor/`, `.mcp.json`

  모델이 바꾸면 그 부분을 되돌리고, 경로를 이유로 적어 `blocked`로 끝낸다. 꼭 바꿔야 하는 작업이면 `--allow-change .github/workflows`처럼 경로를 허락한다. 처음에 줘도 되고 `resume`에 줘도 된다. `--protect test`는 지킬 경로를 더한다. 이런 목록은 완전할 수 없으므로 patch를 읽고 적용한다.
- **절대 넣지 않는 것:** 링크와 안쪽 저장소다.
- **`--allow-change`로도 열리지 않는 것:** Claude Code에는 따로 정해 둔 [보호 경로](https://code.claude.com/docs/en/permission-modes#protected-paths)가 있고, 여기서 허락해도 모델의 수정을 거절한다. `.husky/`, `.pre-commit-config.yaml`, `lefthook.yml`, `.npmrc`, `.vscode/`, `.claude/`, `.mcp.json`이 그 목록에 있다. 이런 파일은 직접 고친다.
- **적용:** 결과와 `status`의 `apply`가 전체 경로를 적은 적용 명령이며, 어느 폴더에서나 실행된다. 저장소 맨 위가 아닌 폴더에서 `git apply`만 실행하지 않는다. Git은 [그 폴더 밖의 파일을](https://git-scm.com/docs/git-apply) 오류 없이 빼놓는다.
- **재개:** `run`과 `resume`은 한 번에 모델을 최대 한 번 부른다. 중간에 죽었으면 `resume`이 남은 변경을 새 사본으로 옮기고, 결과를 모르는 명령의 목록을 모델에게 주어 이어서 할지 판단하게 한다. 검사 중에 죽었거나 검사의 샌드박스가 뜨지 못했으면 모델을 부르지 않고 다시 검사한다. 단, 그 검사가 실패하면 모델을 부른다. 변경을 저장하지 못하면 모델이 쓰던 폴더를 지우지 않고 `blocked`로 끝내며, 원인을 고치고 그 폴더에서 나온 뒤 `resume`하면 모델을 부르지 않고 다시 저장한다. `status`의 `next_calls`에 이유가 나온다.
- **비용:** 호출 한 번은 남은 예산의 절반까지만 쓴다. 비용을 확인하지 못한 호출은 그 몫을 모두 쓴 것으로 계산한다.
- **시간:** 모델 호출과 검사는 각각 30분까지다. `--timeout-seconds`로 바꾼다(최대 3600). `resume`은 새 값을 주지 않으면 그 값을 그대로 쓴다.
- **출력과 디스크:** 모델 호출이나 검사가 64 MiB 넘게 출력하면 멈추고, 그 로그는 끝의 1 MiB만 남긴다. 이유는 `status`에 나온다. 바뀐 코드의 검사에서 이런 일이 생기면 `resume`은 같은 검사를 다시 돌리지 않고 모델에게 이유를 알린다. 모델이나 검사가 만드는 파일의 크기는 제한하지 않지만, 작업 폴더가 있는 디스크의 빈 공간이 1 GiB보다 적어지면 멈춘다. 공간을 비우고 `resume`하면 멈춘 단계만 다시 한다. 사본을 지우자 공간이 돌아오면 검사가 스스로 디스크를 채운 것이므로 실패한 검사로 센다. 임시 폴더는 `/tmp` 아래에 있다. 그곳이 다른 디스크이면 빈 공간을 살피지 않는다. patch는 256 MiB까지 담으며, 그보다 큰 변경은 저장하지 못한다.

검사가 통과했다는 것이 목표를 이뤘다는 증명은 아니다. 결과의 `check_before`가 `passed`면 고치기 전에도 통과하던 검사이므로, 기존 동작을 깨지 않았다는 것만 알 수 있다. 모델은 시험 파일이나 시험이 부르는 코드를 고쳐 검사를 통과시킬 수도 있다. `tests_changed`와 patch를 읽고 적용한다.

모델의 명령과 검사는 샌드박스에서 돈다. 홈, 원본 저장소, 다른 시도의 폴더를 읽지 못하고, 자기 폴더와 임시 폴더에만 쓰며, 외부 네트워크가 막힌다.

- **로컬 서비스에는 접속할 수 있다.** 서버를 띄우는 시험이 흔해서 열어 두었다. 비밀번호 없는 로컬 DB가 떠 있으면 모델이 쓴 코드가 읽거나 지울 수 있으므로, 그런 서비스는 끄고 실행한다.
- 모델이 띄워 둔 서버가 검사에 대신 답하지 않도록, 그 시도의 폴더에서 돌고 있는 프로세스를 검사 전에 끝낸다. 터미널에서 연 프로세스는 끝내지 않고 멈춰서 알린다. `ariadne-copies/`를 편집기로 열어 두면 편집기가 끝날 수 있다. `lsof`로 찾으므로 `lsof`가 없거나 다른 폴더로 옮겨 간 프로세스는 남을 수 있다.
- 홈에 설치한 도구는 실행 중인 Node와 그 전역 패키지를 빼고 읽지 못한다. conda처럼 공유 라이브러리를 함께 쓰는 Node도 실행되지 않을 수 있다. 그런 도구가 필요한 검사는 고치기 전 검사부터 실패한다.
- 악의적인 저장소를 막는 경계는 아니다. 모델의 실수와 검사 우회를 막는 장치다.
- macOS에서 확인했다. Linux에서는 실제 샌드박스로 확인하지 않았다. `PATH`에 `srt` 0.0.84가 있으면 `node --test tests/change-task.test.mjs`가 실제 샌드박스에서도 확인한다. 검사가 홈과 저장소를 읽거나, 자기 폴더 밖에 쓰거나, 외부 네트워크에 접속하면 실패하는 시험이다. `srt`가 없으면 이 시험을 건너뛴다.

상태는 보고서 작업과 같다. `unknown`이면 `resume`이 남은 모델 프로세스를 끝내고 이어 간다. `stale`은 완료한 뒤 `change.patch`가 바뀌었다는 뜻이고, `resume`이 검사한 patch로 되돌린다. 기록과 모델의 명령 로그는 `<workspace>/.ariadne-task/`에 남는다. 사본은 `<workspace>/ariadne-copies/`에 만들고 다 쓰면 지운다. 중간에 죽어서 남은 사본은 `resume`이 지운다.

## 메모리 서비스

1. `packages/memory/.env.example`을 Ariadne 루트의 `.env`로 복사하고 DB·벡터·토큰 값을 채운다. `.env`는 Git에서 제외된다.
2. PostgreSQL과 벡터 저장소를 준비한다. 배포 방법은 [메모리 배포 문서](../packages/memory/docs/deployment.ko.md)에 있다.
3. 스키마를 적용하고 서버를 시작한다.

```sh
node --env-file=.env bin/Ariadne.mjs memory migrate
node --env-file=.env bin/Ariadne.mjs memory serve
```

환경 변수 전체 목록과 기본값은 [메모리 설정](../packages/memory/docs/configuration.ko.md)에 있다. 기본 임베딩 공급자 `transformers`는 로컬에서 실행하며 첫 사용 때 모델 가중치를 내려받는다. `local` 공급자는 의미 검색 품질이 없는 결정론적 테스트용이다. `openai`는 유료이며 명시적으로 선택해야 한다. setup은 이를 고르거나 API 키를 만들지 않는다.

대상 저장소에 메모리 연동 파일을 만들려면 `memory init`을 실행한다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs memory init --project my-project --organization-id personal
```

이 명령은 대상 저장소의 `.akasha/`에 MCP 서버 래퍼와 세션 시작·종료 훅 스크립트를 만든다. 래퍼는 이 Ariadne 설치와 루트 `.env`를 가리키고, 상대 경로 읽기는 대상 저장소를 기준으로 한다. 자격 증명은 실행할 때 읽으며 생성한 설정 파일에 값을 넣지 않는다.

## 회사 네트워크와 외부 접속 주소

제품이 직접 접속하는 외부 주소다. PostgreSQL·Qdrant·게이트웨이로 직접 지정한 주소는 여기에 더해진다.

| 언제 | 주소 | 보내는 내용 |
| --- | --- | --- |
| `git clone`, `git pull` | `github.com` | 소스 요청 |
| `npm run setup`, `srt` 설치 | `registry.npmjs.org` | 패키지 이름과 버전 |
| `npm run verify` | `registry.npmjs.org` | 취약점 확인용 패키지 이름과 버전 |
| `task` | Claude Code가 쓰는 주소. 주로 `api.anthropic.com` | 목표와 자료, 또는 모델이 연 파일 |
| 메모리, `EMBEDDING_PROVIDER=transformers`(기본값) | 처음 쓸 때 `huggingface.co`와 그곳이 넘겨 주는 다운로드 주소 | 모델 이름. 본문은 컴퓨터 밖으로 나가지 않는다 |
| Docker Compose로 메모리를 쓸 때 | 이미지는 `registry-1.docker.io`, `auth.docker.io`와 [Docker의 다운로드 주소](https://docs.docker.com/desktop/setup/allow-list/). 서비스 이미지를 만들 때는 `deb.debian.org`와 `registry.npmjs.org` | 이미지와 패키지의 이름과 버전 |
| 메모리, `EMBEDDING_PROVIDER=openai` | `api.openai.com` | 메모리 본문과 검색어 |
| `code reflect`에서 `anthropic:`·`openai:` 모델을 고른 경우 | `api.anthropic.com` 또는 `api.openai.com` | 요약할 사실. 비밀값은 가린다. 기본값은 이 컴퓨터의 Ollama다 |

로그인과 사용 통계를 포함한 Claude Code의 주소는 [Claude Code 문서](https://code.claude.com/docs/en/network-config#network-access-requirements)에 있다.

**프록시 뒤에서 `task` 쓰기.** `task`를 실행하는 셸에 변수를 설정한다. 모델 프로그램만 이 값을 받는다. `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`(소문자도 가능), `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CERT_STORE`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`(키 파일의 경로), `ANTHROPIC_BASE_URL`이다.

- API 키, 토큰, 클라이언트 키의 암호는 넘기지 않는다. 대신 Claude Code에 로그인한다. 별도 토큰이 필요한 게이트웨이는 `task`에서 쓸 수 없다.
- `ANTHROPIC_BASE_URL`을 설정하면 모델 요청과 그 안의 자료가 그 주소로 간다. Claude Code 로그인 정보를 맡겨도 되는 주소만 쓴다.
- 검사는 이 변수를 받지 않는다. `--repo` 작업에서는 모델이 실행한 명령이 읽을 수 있으므로 프록시 주소와 `ANTHROPIC_BASE_URL`에 비밀번호를 넣지 않는다.
- 회사 프록시의 주소를 직접 쓴다. 이 컴퓨터에서 듣는 프록시(`127.0.0.1`)를 쓰면 모델이 실행한 명령과 검사도 그 프록시에 요청할 수 있다. 둘 다 로컬 서비스에 접속할 수 있으므로 외부 네트워크가 열린다.

**프록시 뒤에서 다른 명령 쓰기.** `npm`과 `git`은 각자의 프록시 설정을 읽는다. 메모리 서비스와 `code reflect`에서는 [`NODE_USE_ENV_PROXY=1`](https://nodejs.org/api/cli.html#node_use_env_proxy1)을 줘야 Node.js가 프록시 변수를 쓴다. 로컬 서비스는 `localhost,127.0.0.1`처럼 `NO_PROXY`에 넣는다. 회사 인증서는 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`으로 지정한다.

**인터넷 없이 쓰기.** 인터넷이 되는 컴퓨터에서 메모리 서비스를 한 번 실행해 모델을 내려받고, `packages/memory/node_modules/@huggingface/transformers/.cache`를 다른 컴퓨터의 같은 위치로 복사한다. `npm run setup`은 이 폴더를 다시 설치하므로 그 뒤에는 캐시도 다시 복사한다. Docker Compose를 쓰면 [인터넷 없이 설치하기](../packages/memory/docs/deployment.ko.md#인터넷-없이-설치하기)를 따른다.

## 에이전트 클라이언트 연결

MCP 클라이언트에는 같은 Ariadne 설치를 가리키는 항목 두 개를 등록할 수 있다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs code mcp serve
node --env-file=/path/to/Ariadne/.env /path/to/Ariadne/bin/Ariadne.mjs memory mcp
```

코드 MCP의 작업 디렉터리는 대상 저장소로 둔다. `code install-agent`와 `code install-hook`은 MCP 설정과 Git 훅을 만든다. 런처가 실행 파일(`bin/code.mjs`)과 기본 이름 `ariadne-code`를 채워 넣으며, `--command`와 `--name`을 직접 주면 그 값을 쓴다.

```sh
node /path/to/Ariadne/bin/Ariadne.mjs code install-agent --dry-run
```

어떤 설치 명령도 전역 에이전트 자격 증명을 수정하지 않는다.

## 공통 규칙과 스킬 배포

공통 규칙(`core/AGENTS.core.md`)과 스킬을 설치 경로에 복사한다. 같은 명령을 다시 실행하면 바뀐 파일만 쓴다. 설치 경로에 있던 다른 파일이나 설치 뒤 고친 파일은 덮어쓰지 않고, 목록을 보여 준 뒤 아무것도 바꾸지 않고 끝낸다.

```sh
node scripts/install.mjs                  # 또는 node bin/Ariadne.mjs install-rules
node scripts/install.mjs --prefix /path/to/prefix
```

기본 설치 경로는 `~/.harness`이며 `~/.claude`와 `~/.codex`는 건드리지 않는다. 전역 지침까지 연결하려면 `--global-pointer`를 명시한다.

```sh
node scripts/install.mjs --global-pointer
# ~/.claude/CLAUDE.md  마커 블록 안에 @~/.harness/core/AGENTS.core.md 한 줄
# ~/.codex/AGENTS.md   마커 블록 안에 코어 규칙 사본 (Codex는 import 문법이 없다)
# 기존 파일은 ~/.harness/backup/에 백업한다. uninstall은 설치 뒤 바뀌지 않은 파일만 백업으로 되돌린다
```

Claude Code와 Codex는 `~/.harness/skills`를 읽지 않는다. 다른 프로젝트에서 스킬을 쓰려면 생성한 미러를 그 프로젝트에 복사한다. 이름이 같은 스킬이 있으면 덮어쓰므로 먼저 확인하고, 갱신할 때도 다시 복사한다.

```sh
mkdir -p /path/to/project/.claude/skills /path/to/project/.agents/skills
cp -R .claude/skills/. /path/to/project/.claude/skills/   # Claude Code
cp -R .agents/skills/. /path/to/project/.agents/skills/   # Codex
```

## 프로젝트에 적용

스킬 다섯 개가 작업 흐름을 나눠 맡는다. 원본은 `skills/`에 있고 `.claude/skills/`와 `.agents/skills/`는 생성한 미러다.

| 스킬 | 역할 |
| --- | --- |
| `adapt` | 프로젝트의 검증 명령을 찾아 `AGENTS.md` 마커 블록과 `CLAUDE.md`(`@AGENTS.md`)를 만든다 |
| `req-capture` | 요구를 `.harness/reqs/<slug>.yaml`로 정리한다. `ready_for_routing`이 되기 전에는 구현하지 않는다 |
| `route` | `ready_for_routing` REQ의 분류에 따라 실행 경로를 정한다 |
| `context` | REQ와 선택한 스킬로 예산 안의 문맥 팩을 만든다 |
| `handoff` | 세션을 마칠 때 `.harness/handoff/LATEST.md`에 진행 상태를 남긴다 |

`adapt` 스킬은 내부적으로 다음 스크립트를 실행한다. 직접 실행해도 된다. 다시 실행해도 결과가 같으므로 갱신에도 같은 명령을 쓴다.

```sh
node /path/to/Ariadne/scripts/adapt-apply.mjs --target /path/to/project --verify-cmd "npm test"
```

모든 커밋 메시지에는 `REQ: <slug>` 또는 `REQ: none (<사유>)` 줄이 있어야 한다. `node scripts/verify.mjs`의 `commit-req-invariant` 단계가 최근 커밋 20개를 검사한다. Dependabot 서명 줄이 있는 커밋은 예외다.

## 훅 (선택)

`samples/settings.claude.json`과 `samples/hooks.codex.toml`은 직접 복사해 켜는 견본이다. 자동으로 설치되지 않는다. 견본의 경로는 Ariadne 체크아웃 기준이므로 다른 저장소에서는 절대 경로로 바꾼다.

| 훅 | 동작 |
| --- | --- |
| `hooks/commit-message.mjs` | Bash 도구 실행 전에 REQ 줄이 없는 커밋 명령을 막는다. git hook을 끄는 `-n`·`--no-verify`도 막는다. 따옴표로 이어 붙이거나 줄여 쓴 형태, 그 플래그가 될 수 있는 셸 확장, 구문을 끝까지 읽지 못한 git commit 명령도 포함한다. `-c`·`--config-env`·`GIT_CONFIG_*`·`git config`로 `core.hooksPath`를 바꾸는 커밋, `bash -c`·`eval`·`alias`·`trap`·`env -S`가 다시 읽는 문자열, 산술식이나 `PS4`가 실행할 수 있는 대입 값과 `printf -v` 값 속 `$(…)`·`` `…` ``, heredoc·`<<<`·`/dev/stdin`으로 셸에 넘긴 명령, `$(…)`와 bash 5.3의 `${ …; }`·`${|…;}` 안의 명령, `-c alias.*`로 만든 별칭도 막는다. `--no-verify` 글자는 명령 어디에 있어도 막는다. 다만 명령이 `cd`·`echo`·`grep`과 설정을 바꾸지 않는 `git`만 실행하고 출력을 파이프나 파일로 보내지 않으면, `echo`·`grep` 인자와 git commit 메시지 값 속 글자는 막지 않는다. 그 밖의 부분에 `$`, `` ` ``, `(`가 있으면 확장이나 함수가 그 글자를 다시 쓸 수 있으므로 이 예외를 적용하지 않는다. 파이프나 `<(…)`로 셸에 넘겨 내용을 알 수 없는 명령은 git commit이 보이면 막는다. 공백으로 나뉘거나 명령으로 다시 읽히는 변수 값, `read`·heredoc으로 넣은 값, 스크립트 파일 내용, `python -c`처럼 다른 프로그램이 실행하는 문자열 속 `-n`과 줄임형, 이전 명령이나 설정 파일에 남긴 설정은 보지 않는다(exit 2) |
| `hooks/handoff-check.mjs` | 세션 종료 때 인수인계 기록 상태를 stdout의 JSON `systemMessage`로 사용자에게 알린다. 항상 exit 0 |
| `hooks/session-start.mjs` | `~/.harness/manifest.json`의 설치 버전과 저장소의 `VERSION`(`modules/integration/domain.mjs`)을 비교한다. 다르면 규칙 재설치를 권하는 안내를 stdout으로 출력해 모델 문맥에 넣는다. 호스트는 이 훅의 stderr를 버린다. 항상 exit 0 |

훅은 조기 경보다. 입력이 깨지면 통과시키며, 결정은 모두 `.harness/audit.jsonl`에 남긴다. 이 파일은 Git이 무시하며, 기록 전에 비밀값을 가린다. 최종 강제 지점은 `node scripts/verify.mjs`와 CI다.

### 규칙마다 다른 강제 수준

같은 규칙이라도 어디서 막는지에 따라 믿을 수 있는 정도가 다르다. 아래는 Ariadne 저장소에서 확인한 수준이다. 다른 저장소에서는 그곳의 CI와 브랜치 보호를 따로 설정해야 한다.

| 규칙 | 안내 | 훅 (켰을 때만, 우회 가능) | CI (PR 머지 전 필수) |
| --- | --- | --- | --- |
| 커밋에 REQ 줄 | `AGENTS.md` | `commit-message`가 막음 | `verify`가 최근 커밋 20개 검사 |
| `--no-verify` 금지 | — | `commit-message`가 막음 | 없음. CI는 사용 여부를 알 수 없다 |
| 영역 경계와 소스 소유권 | `AGENTS.md` | — | `verify`의 경계 테스트 |
| 비밀값을 커밋하지 않음 | `AGENTS.md` | — | gitleaks. 이미 push한 뒤에 찾는다. GitHub push protection은 알려진 형식의 일부를 push 전에 막는다 |
| 알려진 취약 의존성 | — | — | 의존성 audit. `packages/code`와 `packages/memory`의 npm만 보고 Go·Rust는 보지 않는다 |
| 인수인계 기록 | `handoff` 스킬 | `handoff-check`가 알리기만 함 | — |
| 한국어·영어 문서 함께 수정 | `AGENTS.md` | — | 없음 |

`task`의 인용문·근거 번호 검사와 호출 예산은 이 표와 별개로 실행할 때마다 프로그램이 적용한다. 호출 한 번의 비용 상한은 Claude Code CLI가 집행한다. 코드 수정 작업의 폴더 제한은 CLI와 `srt`의 샌드박스가, 완료 판정은 프로그램이 한다.

## 갱신

```sh
cd /path/to/Ariadne
git pull
npm run setup
node scripts/verify.mjs
node scripts/install.mjs
```

설치 버전은 `manifest.json`과 프로젝트 `AGENTS.md`의 마커(`<!-- harness:begin v0.1.0 -->`)에 기록된다. `install.mjs`는 `--global-pointer` 없이 실행해도 전에 넣은 전역 마커 블록을 함께 갱신하고, 새 버전에서 빠진 파일을 지운다. 사용자가 지운 블록은 되살리지 않고, 블록 안을 고쳤으면 갱신하지 않고 알린다. 전역 규칙은 블록 밖에 쓴다. 파일 해시를 기록하지 않던 이전 설치본에서는 고친 파일을 구분하지 못한다. 그래서 처음 갱신할 때 바꾸거나 지울 파일을 모두 설치 경로의 `backup/files/`에 복사하고 목록을 보여 준다. 그곳에 다른 내용의 사본이 이미 있으면 덮어쓰지 않고 `backup/files.2/`처럼 새 폴더에 남긴다. 이때 전역 블록 안을 고친 내용은 덮어쓰므로 먼저 옮긴다. 설치 경로를 둘 이상 쓰면 Codex 전역 블록은 내용이 같아 어느 설치본의 것인지 구분하지 못한다.

각 프로젝트에서 `adapt-apply.mjs --target <프로젝트>`를 다시 실행하면 마커 블록이 새 버전으로 바뀐다. `--verify-cmd`를 생략하면 저장된 검증 명령을 유지한다.

### 이전 버전으로 돌아가기

갱신하기 전에 커밋(`git rev-parse HEAD`)을 적어 두고, 메모리 DB와 `.parallax`를 [백업](#데이터-보존과-복구)한다. 돌아가는 순서는 다음과 같다.

1. 메모리 서비스와 worker, Ariadne를 쓰는 에이전트 세션을 멈춘다.
2. 그 커밋으로 돌아가 다시 빌드한다.

   ```sh
   cd /path/to/Ariadne
   git checkout <commit>
   npm run setup
   node scripts/verify.mjs
   ```

3. 공통 규칙을 설치했다면 `node scripts/install.mjs`를 다시 실행한다. 프로젝트마다 `adapt-apply.mjs`도 다시 실행한다.
4. 데이터를 확인한다. 새 버전이 형식을 바꿨을 수 있고, 되돌려 주는 기능은 없다.

| 데이터 | 이전 버전의 동작 | 이어 가는 방법 |
| --- | --- | --- |
| 메모리 DB | `memory migrate`가 더 새로운 스키마를 거절하고 두 버전을 알려 준다 | 갱신 전에 만든 백업을 [복원](../packages/memory/docs/deployment.ko.md#재해-복구)한다. 그 뒤에 저장한 메모리는 새 DB에만 있다 |
| `.parallax/impact.db` | 더 새로운 스키마에는 쓰기를 거절하고 두 버전을 알려 준다 | [업그레이드 전에 만든 복사본](../packages/code/docs/operations.ko.md#스키마-업그레이드-전-복사본)을 쓴다 |
| `task` 폴더 | 버전 번호가 더 높은 기록을 거절하고 아무것도 바꾸지 않는다 | 새 버전에서 작업을 마치거나 새로 시작한다 |

`git switch main`으로 최신 버전에 돌아온다.

## 종료 코드

| 코드 | 뜻 |
| --- | --- |
| `0` | 성공 |
| `1` | 실행했지만 성공이 아니다. 검사가 실패했거나, 작업을 끝내지 못했거나, 파일을 쓰지 못했다 |
| `2` | 잘못 썼거나 시작하지 못했다. 모르는 명령이나 옵션, 빠진 값, 빌드 없음, 낮은 Node.js 버전 |
| `128` + 시그널 번호 | 실행한 명령이 시그널로 끝났다 |

실패한 명령은 이유를 stderr에 쓴다. 다음 명령은 다르다.

| 명령 | 차이 |
| --- | --- |
| `setup`, `verify` | `npm`이 실패하면 그 종료 코드를 그대로 전한다. `npm`이 없으면 Node.js 오류 내용과 함께 `1`로 끝난다 |
| `code` | `analyze`가 영향받는 파일을 찾아도 `1`이다. 오류는 모두 `2`다. [코드 CLI 참조](../packages/code/docs/cli-reference.ko.md)를 본다 |
| `ontology`, `eval`, `skills` | 오류는 모두 `2`다 |
| `context` | 잘못된 옵션을 포함해 오류는 `1`이다. `--root`가 폴더가 아니면 `2`다. 모르는 `--budget`은 `standard`로 읽는다 |
| `task` | `blocked`·`stopped`·`stale`로 끝나면 `1`, 실행을 거절하면 `2`다 |

## 공개 인터페이스와 버전

아직 출시한 버전이 없다. 첫 출시부터 버전 번호는 [Semantic Versioning](https://semver.org/lang/ko/)을 따른다. 주 버전이 0인 동안에는 어느 출시에서나 호환되지 않는 변경이 있을 수 있다. 그런 변경과 해야 할 일은 변경 기록에 적는다.

공개 인터페이스는 다음과 같다.

- `node bin/Ariadne.mjs --help`에 나오는 명령과 옵션, 위의 종료 코드
- `task`, `eval`, `ontology`, `skills`가 출력하는 JSON의 필드
- 코드 분석의 [명령](../packages/code/docs/cli-reference.ko.md), [MCP 도구](../packages/code/docs/mcp.ko.md), [보고서 형식](../packages/code/docs/report-schema.ko.md)
- 메모리 서비스의 [HTTP·MCP 계약](../packages/memory/CONTRACTS.md)과 [환경 변수](../packages/memory/docs/configuration.ko.md)

나머지는 어느 버전에서나 바뀔 수 있다. 메시지 문구, 소스에서 직접 import하는 파일, `runtime/`, `contracts/`, DB·`.ariadne-task/`·`manifest.json`의 형식이 그렇다.

## 제거

| 범위 | 명령 | 결과 |
| --- | --- | --- |
| 설치 경로 | `node scripts/uninstall.mjs` | manifest에 기록한 파일을 지운다. 설치 뒤 고친 파일은 남기고 목록을 보여 준다. `--global-pointer`가 넣은 마커 블록만 걷어내며, 블록 밖에 쓴 내용은 남긴다. 블록 안을 고쳤으면 블록도 남기고 알린다. 백업은 블록 밖이 그대로일 때만 되돌린다. 파일 해시가 없는 이전 설치본에서는 고친 파일도 지운다 |
| 프로젝트 | `node scripts/adapt-remove.mjs --target /path/to/project` | 마커 블록, `CLAUDE.md`의 `@AGENTS.md` 줄, 생성 파일을 지운다. 설치 뒤 고친 내용은 남기고, 백업은 블록 밖이 그대로일 때만 되돌린다. 사용자 파일과 `.harness/reqs/`는 남는다 |

프로젝트 제거 뒤 `git status`가 깨끗하면 정상이다.

## 비밀 정보와 기록

- 비밀 값은 프로젝트의 `.env`에만 둔다. 저장소와 전역 설정에는 두지 않는다.
- `.ariadne/private/`, `.harness/handoff/`, `.env`, 실행 데이터는 Git에서 제외한다. 이미 커밋된 비밀은 ignore 규칙으로 지워지지 않는다.
- `.harness/reqs/`와 `.harness/decisions.md`는 커밋할 수 있다. 인수인계 기록은 로컬 전용이다.
- 인수인계와 볼트 승격은 비밀 패턴을 가린(scrub) 텍스트만 쓴다.
- 루트 비밀 스캔은 Gitleaks 기본 규칙을 쓴다. `.gitleaks.toml`의 예외는 정확한 파일 경로와 검토한 합성 값이 둘 다 맞아야 적용된다.

## 데이터 보존과 복구

- PostgreSQL·Qdrant·백업 볼륨은 소스 폴더 밖에 있다. Compose 파일을 쓰기 전에 기존 Compose 프로젝트·볼륨·DB·컬렉션을 확인하고, 확인한 프로젝트 이름을 `-p`로 명시한다. 정상 동작하는 빈 DB는 데이터가 옮겨졌다는 근거가 아니다.
- `.parallax/impact.db`는 캐시가 아니다. 사실·트랜잭션·브랜치 기록이 들어 있다. 사용 중인 DB를 다른 DB로 덮어쓰지 않는다.
- 메모리 백업은 `memory backup-create`, `memory backup-verify`, `memory restore-smoke`로 다룬다. 절차는 [자체 호스팅 운영](../packages/memory/docs/self-hosted-operations.ko.md)에 있다.

## 로컬 UI와 설정 파일 동시성

- 코드 분석 웹 UI의 소스 파일 미리보기는 꺼져 있다. `/source`는 경로를 열지 않고 HTTP 410을 반환한다. UI는 인덱싱한 코드 조각·경로·줄 번호를 보여 주며, 전체 파일은 로컬 편집기에서 연다.
- 프로젝트 초기화는 설정 파일을 배타적으로 만든다.
- MCP 설치기는 대상 파일 기준으로 잠그고, 일반 symlink와 권한 비트를 보존하며, 감지한 동시 수정을 원자적 교체 전에 거절한다. 끊어진 symlink는 실패로 처리한다. 원자적 교체는 inode를 바꾸므로 hardlink 별칭과 플랫폼 ACL은 보존하지 않는다. 같은 잠금 규칙을 따르지 않는 writer는 마지막 검사와 경쟁할 수 있다.

## 의존성 갱신 PR

`.github/dependabot.yml`은 매주 npm(`packages/memory`, `packages/code`), Go(`runtime/go`), Cargo(`runtime/rust`), GitHub Actions의 갱신 PR을 연다. 메모리 서비스의 컨테이너 이미지는 직접 올린다. minor와 patch는 생태계별 PR 하나로 묶고 major는 따로 연다. 고정된 계약에 닿는 PR은 아래 단계를 같은 PR에서 마친다.

- **모든 갱신 PR:** Verify의 `commit-req-invariant`는 `Signed-off-by: dependabot[bot] <support@github.com>` 줄이 있는 커밋을 `REQ:` 줄 없이 통과시킨다. 봇 커밋은 고치지 않는다. 같은 PR에 사람이 더하는 커밋에는 `REQ:` 줄을 둔다. Verify는 main의 최근 커밋 20개도 읽으므로 squash merge 메시지에 서명 줄을 남기거나 `REQ: none (dependency update)`를 넣는다. GitHub의 Update branch 버튼은 REQ 줄 없는 merge 커밋을 만들어 Verify를 실패시키므로 쓰지 않는다. 봇 커밋만 있는 PR은 `@dependabot rebase` 댓글로, 사람 커밋을 더한 PR은 직접 rebase해 `--force-with-lease`로 push한다.
- **Memory npm:** `packages/memory/package-lock.json`의 SHA-256이 Memory 골든 `http`·`mcp`·`oauth`의 출처 정보에 들어 있어 Verify가 실패한다. 세 생성기를 `--check`로 실행해 차이가 해시 한 줄뿐이면 `--write`로 갱신한다. 다른 줄도 바뀌었다면 Node 동작이 바뀐 것이므로 Go 구현과 해당 README를 함께 검토한다. 명령은 `contracts/memory/*-node-v1/README.md`에 있다.
- **Go:** `golang.org/x/text`가 바뀌면 `contracts/ontology/unicode-17/license-provenance.json`의 버전 URL도 함께 고친다. 새 버전의 라이선스 본문이 기록한 해시와 같은지 먼저 확인한다. URL이 맞지 않으면 Go 테스트가 실패한다.
- **이미지:** 갱신 PR은 Dockerfile이나 Compose 파일만 바꾼다. 같은 PR에서 `.github/workflows/memory.yml`의 같은 이미지도 바꿔 배포하는 버전을 CI가 시험하게 한다. Qdrant는 `@qdrant/js-client-rest`와 함께 올린다. PostgreSQL의 새 주 버전은 이전 버전의 데이터 폴더를 읽지 못하므로 [데이터를 먼저 옮긴다](https://www.postgresql.org/docs/current/upgrading.html).
- **보안 갱신:** 취약점 alert와 보안 갱신 PR은 저장소 설정에서 Dependabot alerts와 security updates를 켜야 열린다. 이 파일은 정기 버전 갱신만 정한다.

## 여러 세션을 함께 쓸 때

- 세션을 끝내기 전에 커밋한다. 되돌리기 어려운 작업 전에는 WIP 커밋을 남긴다. 커밋하지 않은 변경은 reflog로도 복구되지 않는다.
- 커밋 전에 `git rev-parse --show-toplevel`로 작업 중인 저장소를 확인한다.
- Claude Code와 Codex를 오갈 때는 WIP 커밋으로 경계를 남기고, 같은 브랜치의 커밋하지 않은 상태를 두 도구가 공유하지 않게 한다.
- Codex 세션 여러 개가 설정을 공유하지 않게 하려면 세션마다 `CODEX_HOME`을 따로 지정한다.
- worktree에 gitignore된 `.env` 같은 파일이 필요하면 `.worktreeinclude`로 가져온다.
- 동시에 진행하는 REQ 수는 변경을 검토할 수 있는 사람 수 이하로 둔다.
