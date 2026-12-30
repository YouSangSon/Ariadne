# Parallax — 운영 Runbook

[English](operations.md) · **한국어**

Parallax가 현재 작업트리와 다르게 동작하거나, MCP 설정이 실패하거나, 로컬 데이터베이스가 없거나, CI가 실패할 때 이 runbook을 사용한다. Parallax의 운영 상태는 `.parallax/impact.db`에 저장된다. source file은 그대로 저장소에 남는다.

## 첫 확인

대상 저장소 루트에서 다음 명령을 실행한다.

```bash
parallax doctor
npm run lint
npm test
```

`parallax doctor`는 가장 빠른 health report다. 데이터베이스 파일, schema version, 최신 index, coverage, adapter run, vector 상태, context telemetry를 확인한다.

## 데이터베이스가 없을 때

증상:

- `parallax doctor`가 `database_missing`을 보고한다.
- MCP tool이 `.parallax/impact.db`가 없다는 오류를 반환한다.

해결:

```bash
parallax init
parallax index
parallax doctor
```

다시 index하면 저장소에서 나온 데이터만 복구된다. 기억한 fact, memory branch, reflection은 데이터베이스에만 있다. 데이터베이스가 삭제됐다면 `init`을 실행하기 전에 [백업](#memory-백업)에서 복원한다.

## Index가 stale일 때

증상:

- `analyze`나 `pr triage`가 최신 index가 다른 git commit에서 만들어졌다고 경고한다.
- `analyze`나 `pr triage`가 index 이후 working tree dirty state가 바뀌었다고 경고한다.
- changed file이 최신 index에 없다.
- index 이후에 추가되거나 바뀐 파일이 `Impact unknown`으로 표시된다.

경고만으로는 gate가 실패하지 않는다. 마지막 두 경우는 변경의 영향을 받는 파일을 놓칠 수 있어 gate가 실패한다.

해결:

```bash
parallax index
parallax analyze --base main --head HEAD --json
```

경고가 남아 있으면 `git status --short`를 실행하고, generated file, renamed file, ignored file이 index 이후 바뀌었는지 확인한다.

## Coverage가 skipped일 때

증상:

- `doctor`가 `coverage_skipped_paths`를 보고한다.
- UI Analysis Trust 패널에 coverage gap이 보인다.
- `parallax://coverage/latest`에 skipped row가 있다.

해결:

1. `parallax doctor` 또는 UI에서 skipped path와 reason을 확인한다.
2. reason이 `could not be read`이면 파일이나 디렉터리 권한을 고치고 다시 index한다. `nested too deeply`이면 그 파일과 그 파일을 import하는 파일의 relation이 불완전하다.
3. 파일이 의도적으로 너무 크다면 gap을 문서화하고 유지한다.
4. 파일을 index해야 한다면 더 큰 limit으로 다시 실행한다.

```bash
parallax index --max-file-bytes 2000000
```

Git hook에는 환경 변수 `PARALLAX_MAX_FILE_BYTES=2000000`을 설정한다.

Vendored file이나 generated file에 limit을 무작정 올리지 않는다. 가능하면 ignore rule에 넣거나 indexed tree 밖에 둔다.

## Adapter가 실패할 때

증상:

- `doctor`가 `failed` adapter run을 보여준다.
- `analyze`가 `adapterInsights`에 adapter error를 보여준다.

해결:

1. Adapter `errorSummary`를 읽는다.
2. 가능한 가장 작은 repository fixture로 재현한다.
3. Adapter behavior를 바꾸기 전에 `tests/` 아래에 테스트를 추가한다.
4. 다음 명령을 실행한다.

```bash
npm run check
npm test
npm run test:dogfood
npm run bench
```

Engine change는 unit test가 통과해도 실제 graph가 깨질 수 있으므로 dogfood와 bench가 필요하다.

## MCP 설정이 실패할 때

증상:

- MCP client가 `parallax mcp serve`를 시작하지 못한다.
- Client에서 tool이 보이지 않는다.
- Server가 잘못된 저장소에서 시작된다.

해결:

1. CLI가 실행되는지 확인한다.

```bash
parallax --help
```

2. 작업 디렉터리가 대상 저장소 루트인지 확인한다.
3. 다음을 실행한다.

```bash
parallax init
parallax index
parallax mcp serve
```

4. MCP server를 client에 stdio command로 등록한다. 에이전트가 수정할 저장소 루트를 그대로 사용한다.

MCP는 source file을 수정하지 않는다. analysis/search/context 호출은 `.parallax/impact.db`에 context-pack 또는 tool telemetry row를 저장할 수 있고, MCP resource read는 resource-access telemetry row를 저장할 수 있다.

## Node 24 SQLite warning

증상:

- Node가 `node:sqlite` experimental warning을 출력한다.

의미:

Parallax는 Node.js 24 built-in SQLite를 의도적으로 사용한다. 현재 Node release에서는 이 warning이 예상되며 데이터 손실을 뜻하지 않는다.

조치:

- Node.js를 `>=24.0.0`으로 유지한다.
- CI의 machine parsing을 깨뜨리는 경우가 아니라면 warning을 억제하지 않는다.

## Workspace catalog 문제

증상:

- Cross-repo contract resolution이 link를 반환하지 않는다.
- Repository path가 거부된다.
- Workspace가 예상과 다른 service를 보여준다.

해결:

```bash
parallax workspace list --json
parallax workspace init --name platform --service api --force
parallax workspace add-repo ../web --name platform --service web
parallax workspace resolve-contracts --name platform --json
```

Workspace entry는 명시적인 local path다. Parallax는 저장소를 clone하지 않고, 사용자가 등록하지 않은 path를 scan하지 않는다.

## CI 실패 triage

CI는 `npm ci` 뒤에 aggregate gate인 `npm run verify`를 실행한다. Source checkout에서 `npm run verify`를 먼저 재현한 다음, log의 첫 실패 subcommand로 범위를 좁힌다.

| 실패 command | 보통 의미 | 첫 조치 |
| :--- | :--- | :--- |
| `npm run verify` | release sub-gate 중 하나가 실패함 | 로컬에서 다시 실행한 뒤, 아래의 첫 실패 subcommand 항목으로 이동한다. |
| `npm run audit:dependencies` | High/critical finding, count/exit status 불일치, 잘못된 JSON 또는 command/network 실패 | Raw 진단은 로컬에서 `npm audit --audit-level=high --json`으로 확인하고 dependency를 수정/갱신한 뒤 gate를 다시 실행한다. |
| `npm run lint` | Typecheck 또는 docs lint 실패 | 로컬에서 명령을 실행하고 첫 번째 보고 파일부터 고친다. |
| `npm run build` | TypeScript compile output 실패 | `npm run check`를 실행하고 type 또는 module error를 고친다. |
| `npm test` | 빠른 unit/integration suite 실패 | 이름이 나온 test file을 로컬에서 재현한다. |
| `npm run test:dogfood` | 실제 self-index graph 회귀 | indexer/adapters/analyzer/store 변경을 먼저 본다. |
| `npm run bench` | Accuracy 또는 retrieval 회귀 | bench report를 비교하고 의도한 behavior 변경일 때만 expectation을 갱신한다. |
| `npm run test:install-smoke` | packaged CLI가 실행되지 않음 | `npm run build && node dist/src/cli.js --help`를 실행한다. |

## Memory 백업

`.parallax/impact.db`에는 다시 만들 수 없는 fact가 들어 있다. 다음 명령은 MCP 서버가 실행 중이어도 일관된 복사본을 만든다. 대상 파일은 아직 없어야 한다.

```bash
node -e "new (require('node:sqlite').DatabaseSync)('.parallax/impact.db').exec(\"VACUUM INTO 'parallax-backup.db'\")"
```

사용 중인 `impact.db`를 `cp`로 복사하지 않는다. 최근 쓰기가 아직 `impact.db-wal`에 있을 수 있다. 복사본은 `.parallax` 밖에 두고 버전 관리에 넣지 않는다.

복원할 때는 데이터베이스를 쓰는 프로세스를 모두 멈추고, 현재 `.parallax`를 다른 이름으로 옮긴 뒤 `parallax init`을 실행한다. 그다음 백업을 `.parallax/impact.db`에 덮어쓰고 `parallax index`를 실행한다.

### 스키마 업그레이드 전 복사본

새 버전으로 처음 쓸 때 데이터베이스가 새 schema로 바뀔 수 있다. Parallax는 그 전에 이전 데이터베이스의 복사본을 `.parallax/impact.v17.db`처럼 같은 폴더에 남기고 위치를 출력한다.

- 복사본에는 `impact.db`가 쓰는 만큼의 디스크 여유 공간이 필요하다. 복사에 실패하면 업그레이드를 시작하지 않고 아무것도 바꾸지 않으며, 오류에 이유를 적는다. 읽기만 하는 명령은 계속 동작한다.
- 먼저 만든 복사본은 덮어쓰지 않는다. 다음 복사본에는 `impact.v17.2.db`처럼 번호를 붙인다.
- Parallax는 복사본을 지우지 않는다. 필요 없어지면 직접 삭제한다.
- 업그레이드하는 동안 다른 명령은 최대 10초 기다린 뒤 `database is locked`로 실패할 수 있다. 다시 실행한다.

이전 버전으로 돌아가려면 데이터베이스를 쓰는 프로세스를 모두 멈춘다. `impact.db`, `impact.db-wal`, `impact.db-shm`을 `.parallax` 밖으로 옮긴 뒤(뒤의 두 파일은 없을 수 있다) `impact.v17.db`를 `impact.db`로 복사한다. 업그레이드한 뒤에 기억한 fact는 새 데이터베이스에만 있다.

## 데이터베이스가 손상됐을 때

증상:

- `parallax doctor`가 `database_damaged`를 보고하고 종료 코드 1로 끝난다.
- 다른 명령이 `database disk image is malformed`나 `file is not a database`로 실패한다.

기억한 fact가 아직 남아 있을 수 있으므로 파일을 지우지 않는다. 데이터베이스를 쓰는 프로세스를 모두 멈춘다. 백업이 있으면 [Memory 백업](#memory-백업)의 절차로 복원한다.

백업이 없으면 손상된 파일을 옮겨 두고, 아직 읽을 수 있는 내용을 건진 다음 새 데이터베이스를 만든다. `sqlite3` 명령줄 도구가 필요하다.

```bash
mkdir .parallax/damaged &&
  mv .parallax/impact.db* .parallax/damaged/ &&
  sqlite3 .parallax/damaged/impact.db .recover | sqlite3 .parallax/damaged/recovered.db &&
  parallax init &&
  parallax index
```

코드 그래프는 다시 온전하다. 기억한 fact는 아직 새 데이터베이스에 없으므로 `parallax recall`이 비어 있어도 잃은 것이 아니다. 읽을 수 있었던 fact를 파일로 뽑는다.

```bash
sqlite3 -json .parallax/damaged/recovered.db "
  SELECT entity_id, attribute, value_blob FROM facts
  WHERE op = 'assert' AND tx_id NOT IN (SELECT id FROM transactions WHERE index_run_id IS NOT NULL)
" > facts.json
```

`no such table: facts`가 나오거나 파일이 비어 있으면, 주인을 알 수 없는 행을 모은 표에 있을 수 있다.

```bash
sqlite3 -json .parallax/damaged/recovered.db "
  SELECT c1 AS entity_id, c2 AS attribute, c3 AS value_blob FROM lost_and_found WHERE c4 = 'assert'
" > facts.json
```

`facts.json`을 훑어본다. 철회한 fact나, `index`가 스스로 찾는 `imports` 같은 관계도 들어 있을 수 있다. 원하지 않는 것을 지운 뒤 나머지를 `main` branch에 저장한다.

```bash
node -e "
  for (const fact of JSON.parse(require('fs').readFileSync('facts.json')))
    require('child_process').execFileSync('parallax', ['remember', '--entity', fact.entity_id, '--attribute', fact.attribute, '--value', fact.value_blob])
"
```

손상된 페이지 자체에 있던 fact는 잃는다. `parallax recall` 결과가 예상과 맞는지 확인한 뒤에 `.parallax/damaged`와 `facts.json`을 지운다. 작업공간 등록과 설정은 `.parallax`의 다른 파일에 있어 그대로 남는다.

## 더 새로운 버전이 쓴 데이터베이스

더 새로운 Parallax가 데이터베이스를 업그레이드했으면 `parallax doctor`가 `schema_newer`를 보고한다. 이 버전은 그 데이터베이스에 쓰지 않는다. 읽기만 하는 명령은 동작하지만 결과가 불완전할 수 있어 경고를 출력한다. 더 새로운 버전을 쓰거나 [스키마 업그레이드 전 복사본](#스키마-업그레이드-전-복사본)의 절차로 되돌린다.

## 데이터베이스 크기

index run은 직전 run의 행을 대체하므로 `impact.db`의 크기는 run 횟수가 아니라 저장소와 메모리의 크기를 따른다. 두 가지는 남는다. 삭제된 파일을 분석할 때 필요한, 그 파일이 있던 마지막 run과 기억한 fact의 이력이다.

지운 행의 공간은 다시 쓰지만 파일이 저절로 작아지지는 않는다. 이전 버전에서 커진 데이터베이스는 줄일 수 있다. 데이터베이스를 쓰는 프로세스를 모두 멈춘 뒤 실행한다.

```bash
node -e "new (require('node:sqlite').DatabaseSync)('.parallax/impact.db').exec('VACUUM')"
parallax index
```

## 복구 규칙

확신이 없으면 새로 index하되 기존 디렉터리를 보관한다. 백업이 없다면 그 안의 fact가 유일한 사본이다.

```bash
mv .parallax .parallax.old
parallax init
parallax index
parallax doctor
```

`.parallax.old`의 fact가 필요 없음을 확인한 뒤에만 삭제한다.
