import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { nextAction, refusals, SRT_VERSION } from '../modules/loop/change.mjs'
import { openJournal } from '../modules/loop/task-journal.mjs'

const TASK = fileURLToPath(new URL('../modules/loop/task-cli.mjs', import.meta.url))

// Stands in for the paid CLI. `edit` is a shell script that plays the model's tool calls in the attempt folder.
const CLAUDE = `#!/usr/bin/env node
const { readFileSync, appendFileSync, existsSync, writeSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
if (process.argv.includes('--help')) { console.log('--restricted'); process.exit() }
const dir = __dirname, prompt = readFileSync(0, 'utf8'), args = process.argv.slice(2)
const line = (value) => console.log(JSON.stringify(value)), says = existsSync(dir + '/says') && readFileSync(dir + '/says', 'utf8')
appendFileSync(dir + '/calls', JSON.stringify({ pid: process.pid, cwd: process.cwd(), prompt, args, env: process.env }) + '\\n')
line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: says || 'edit the code' } }] } })
spawnSync('sh', ['-c', readFileSync(dir + '/edit', 'utf8')], { stdio: 'ignore', env: { ...process.env, DIR: dir } })
if (existsSync(dir + '/flood')) for (let i = 0; i < 80; i++) writeSync(1, 'x'.repeat(1 << 20))
if (existsSync(dir + '/hang')) setInterval(() => {}, 1000)
else {
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })
  line({ type: 'result', subtype: 'success', is_error: false, result: says || 'done', total_cost_usd: 0.01 })
}
`
// Stands in for the sandbox: runs the check without limits and records what it was asked to limit.
const SRT = `#!/usr/bin/env node
const { readFileSync, appendFileSync, existsSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const dir = __dirname, args = process.argv.slice(2)
if (args.includes('--version')) { console.log(existsSync(dir + '/old-srt') ? '0.0.1' : '${SRT_VERSION}'); process.exit() }
appendFileSync(dir + '/checks', JSON.stringify({ pid: process.pid, cwd: process.cwd(), settings: JSON.parse(readFileSync(args[args.indexOf('-s') + 1])), env: process.env }) + '\\n')
if (existsSync(dir + '/no-start')) { console.error("Error: Shell 'bash' not found in PATH"); process.exitCode = 1 }
else if (existsSync(dir + '/hang-check')) setInterval(() => {}, 1000)
// Like the real one, it exits 0 when a signal ends the command.
else process.exit(spawnSync('sh', ['-c', args[args.indexOf('-c') + 1]], { stdio: 'inherit' }).status ?? 0)
`
const FIX = 'echo "export const one = 1" > one.mjs'
// Stands in for a loop that never stops printing. It prints no more than a test may leave on the disk.
const FLOOD = "import { writeSync } from 'node:fs'\nfor (let i = 0; i < 80; i++) writeSync(1, 'x'.repeat(1 << 20))\nconsole.log('LAST-LINE')\nsetInterval(() => {}, 1000)\nexport const one = 1\n"

function setup(t, { files = {}, workspace = '작업' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ariadne-change-')))
  const repo = join(dir, 'repo'), work = join(dir, workspace)
  mkdirSync(join(repo, 'node_modules/dep'), { recursive: true }); mkdirSync(join(repo, 'test'))
  for (const [name, text] of Object.entries({
    'one.mjs': 'export const one = 2\n', 'package.json': '{"type":"module","scripts":{"test":"node test/one.test.mjs"}}\n', '.gitignore': 'node_modules\n.env\n', '.env': 'SECRET=1\n', 'AGENTS.md': 'RULE-FROM-BASE\n',
    'test/one.test.mjs': "import dep from 'dep'\nimport { one } from '../one.mjs'\nif (dep(one) !== 'v1') { console.log('CHECK-SAYS-NO'); process.exit(1) }\n",
    'node_modules/dep/package.json': '{"name":"dep","type":"module","exports":"./index.js"}', 'node_modules/dep/index.js': "export default (n) => 'v' + n\n", ...files,
  })) writeFileSync(join(repo, name), text)
  const git = (...args) => { const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim() }
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base')
  for (const [name, text] of [['claude', CLAUDE], ['srt', SRT], ['edit', FIX]]) { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755) }
  const lines = (name) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  const argv = (action, extra = []) => [TASK, action, '--workspace', work, '--claude', join(dir, 'claude'), '--srt', join(dir, 'srt'), ...extra]
  const env = { ...process.env, HOST_SECRET: 'x' }
  t.after(() => {
    for (const { pid } of [...lines('calls'), ...lines('checks')]) try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
    spawnSync('chmod', ['-R', 'u+rwx', dir])
    rmSync(dir, { recursive: true, force: true })
  })
  const task = {
    dir, repo, work, git, env, calls: () => lines('calls'), checks: () => lines('checks'), patch: join(work, 'change.patch'),
    run: ['--repo', repo, '--goal', 'make one 1', '--check', 'node test/one.test.mjs', '--include', 'node_modules', '--model', 'm', '--max-budget-usd', '4'],
    edit: (script) => writeFileSync(join(dir, 'edit'), script),
    on: (name) => writeFileSync(join(dir, name), ''), off: (name) => rmSync(join(dir, name), { force: true }),
    cli(action, extra) { const result = spawnSync(process.execPath, argv(action, extra), { encoding: 'utf8', env }); return { ...result, json: result.stdout.startsWith('{') ? JSON.parse(result.stdout) : null } },
    start: (action, extra) => spawn(process.execPath, argv(action, extra), { env, stdio: 'ignore', detached: true }),
    events() { const journal = openJournal(join(work, '.ariadne-task')); try { return journal.events() } finally { journal.close() } },
    async until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await sleep(100) } assert.fail('timed out') },
    // The published patch, applied to a fresh clone, must pass the original check with the original dependencies.
    works() {
      const fresh = join(dir, 'fresh'); rmSync(fresh, { recursive: true, force: true })
      git('clone', '-q', repo, fresh); cpSync(join(repo, 'node_modules'), join(fresh, 'node_modules'), { recursive: true })
      const applied = spawnSync('git', ['apply', task.patch], { cwd: fresh, encoding: 'utf8' })
      return applied.status === 0 && spawnSync(process.execPath, ['test/one.test.mjs'], { cwd: fresh }).status === 0
    },
  }
  return task
}
const exited = (child) => new Promise((resolve) => child.exitCode !== null || child.signalCode ? resolve() : child.once('exit', resolve))

test('run fixes the code in a copy, checks the patch in a new copy, and leaves the repository alone', (t) => {
  const task = setup(t)
  writeFileSync(join(task.repo, 'draft.txt'), 'not committed')
  mkdirSync(join(task.repo, 'pgdata')); chmodSync(join(task.repo, 'pgdata'), 0o000)
  const result = task.cli('run', task.run.map((value) => value === 'node test/one.test.mjs' ? 'npm test' : value))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.state, 'completed')
  assert.equal(result.json.check_before, 'failed')
  assert.deepEqual(result.json.files, ['one.mjs'])
  assert.equal(result.json.base, task.git('rev-parse', 'HEAD'))
  assert.ok(task.works())
  assert.equal(readFileSync(join(task.repo, 'one.mjs'), 'utf8'), 'export const one = 2\n')
  assert.match(result.stderr, /not committed.*not in the copy/)
  assert.match(result.stderr, /local services/)
  const [call] = task.calls(), [before, after] = task.checks()
  assert.equal(new Set([call.cwd, before.cwd, after.cwd, task.repo]).size, 4)
  assert.match(call.prompt, /RULE-FROM-BASE/)
  // Some tools, such as a static file server, skip every path below a dot folder.
  for (const { cwd } of [call, before, after]) assert.doesNotMatch(cwd, /\/\./)
  assert.equal(call.args[call.args.indexOf('--max-budget-usd') + 1], '2')
  for (const seen of [call, before, after]) assert.equal(seen.env.HOST_SECRET, undefined)
  assert.equal(task.cli('status').json.state, 'completed')
  assert.deepEqual(task.cli('status').json.next_calls, [])
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(task.calls().length, 1)
  writeFileSync(task.patch, 'edited')
  assert.equal(task.cli('status').json.state, 'stale')
})

test('the printed command to apply the patch can be copied when a path has an apostrophe', (t) => {
  const task = setup(t, { workspace: "bob's" })
  const result = task.cli('run', task.run)
  assert.equal(result.json.state, 'completed')
  for (const { stderr } of [result, task.cli('status')]) {
    const command = stderr.match(/^apply the patch with: (.*)$/m)[1]
    assert.equal(spawnSync('sh', ['-c', `${command} --check`]).status, 0, command)
  }
})

test('the command to apply the patch leaves out nothing when --repo is a folder below the top', (t) => {
  const task = setup(t), app = join(task.repo, "the app's"), here = join(task.dir, 'here')
  mkdirSync(app); writeFileSync(join(app, 'two.mjs'), 'export const two = 1\n'); task.git('add', '-A'); task.git('commit', '-qm', 'app')
  task.edit(`${FIX}; echo "export const two = 2" > "the app's/two.mjs"`)
  const result = task.cli('run', task.run.map((value) => value === task.repo ? app : value))
  assert.deepEqual(result.json.files, ['one.mjs', "the app's/two.mjs"], result.stderr)
  // The documents name these two paths, and their command runs here as it is written.
  mkdirSync(here); symlinkSync(app, join(task.dir, 'my-app')); symlinkSync(task.work, join(here, 'fix'))
  const documented = ['', '.en'].map((language) => /^git .*change\.patch.*$/m.exec(readFileSync(new URL(`../docs/operations${language}.md`, import.meta.url), 'utf8'))[0])
  // The repository path in a copied or received task may come from someone else.
  const copy = join(task.dir, 'copy'); cpSync(task.work, copy, { recursive: true })
  const copied = spawnSync(process.execPath, [TASK, 'status', '--workspace', copy], { encoding: 'utf8' })
  assert.equal(JSON.parse(copied.stdout).state, 'completed')
  assert.equal(JSON.parse(copied.stdout).apply, undefined)
  for (const command of [...documented, result.json.apply, task.cli('status').json.apply]) {
    const applied = spawnSync('sh', ['-c', command], { cwd: here, encoding: 'utf8' })
    assert.equal(applied.status, 0, `${command}: ${applied.stderr}`)
    assert.deepEqual(task.git('diff', '--name-only').split('\n'), ['one.mjs', "the app's/two.mjs"], command)
    task.git('checkout', '-q', '.')
  }
  writeFileSync(task.patch, 'edited')
  assert.equal(task.cli('status').json.apply, undefined)
})

test('both sandboxes confine reads and writes to one attempt', (t) => {
  const task = setup(t)
  task.cli('run', task.run)
  const [call] = task.calls(), check = task.checks().at(-1)
  const settings = JSON.parse(call.args[call.args.indexOf('--settings') + 1])
  assert.ok(call.args.includes('--restricted') && call.args.includes('--strict-mcp-config'))
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Bash,Read,Edit,Write')
  assert.deepEqual(settings.permissions, { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true })
  assert.deepEqual([settings.sandbox.enabled, settings.sandbox.failIfUnavailable, settings.sandbox.allowUnsandboxedCommands], [true, true, false])
  for (const [files, seen, tmp] of [[settings.sandbox.filesystem, call, call.env.CLAUDE_CODE_TMPDIR], [check.settings.filesystem, check, check.settings.filesystem.allowWrite[1]]]) {
    for (const path of [homedir(), task.work, task.repo]) assert.ok(files.denyRead.includes(path), path)
    for (const path of ['/tmp/claude', '/private/tmp/claude', `/private/tmp/claude-${process.getuid()}`]) assert.ok(files.denyWrite.includes(path), path)
    assert.ok(files.allowRead.includes(seen.cwd) && files.allowRead.includes(tmp))
    for (const path of files.allowRead) assert.ok(!`${homedir()}/`.startsWith(`${path}/`) && !`${task.work}/`.startsWith(`${path}/`), path)
    // A socket below it must fit in the limit of the system, however long the workspace path is.
    assert.ok(tmp.length < 40 && !existsSync(tmp), tmp)
  }
  assert.notEqual(call.env.CLAUDE_CODE_TMPDIR, check.settings.filesystem.allowWrite[1])
  assert.deepEqual(check.settings.filesystem.allowWrite[0], check.cwd)
  assert.deepEqual(check.settings.network, { allowedDomains: [], deniedDomains: [], allowLocalBinding: true })
})

test('proxy, certificate and address settings reach the model program only, and keys reach nothing', (t) => {
  const task = setup(t)
  const network = { HTTPS_PROXY: 'http://proxy.test:8080', no_proxy: 'intern.test', NODE_EXTRA_CA_CERTS: '/ca.pem', CLAUDE_CODE_CLIENT_CERT: '/client.pem', ANTHROPIC_BASE_URL: 'https://gateway.test' }
  const keys = { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'k', CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'k', OPENAI_API_KEY: 'k' }
  Object.assign(task.env, network, keys)
  assert.equal(task.cli('run', task.run).status, 0)
  const [call] = task.calls(), checks = task.checks()
  assert.equal(checks.length, 2)
  for (const [name, value] of Object.entries(network)) {
    assert.equal(call.env[name], value, name)
    for (const check of checks) assert.equal(check.env[name], undefined, name)
  }
  for (const name of Object.keys(keys)) for (const seen of [call, ...checks]) assert.equal(seen.env[name], undefined, name)
})

const realSandbox = spawnSync('srt', ['--version'], { encoding: 'utf8' }).stdout?.trim() === SRT_VERSION
test('the real sandbox stops a check that reads the home folder or the repository, writes outside or calls the network', { skip: !realSandbox && `needs srt ${SRT_VERSION}` }, (t) => {
  const task = setup(t), home = join(task.dir, 'home')
  mkdirSync(home); writeFileSync(join(home, 'secret'), 'x')
  task.env.HOME = home
  const probes = {
    home: `cat '${home}/secret'`, repository: `cat '${task.repo}/.env'`, outside: `echo x > '${task.dir}/outside'`,
    network: 'curl -sf --max-time 20 https://example.com', direct: "curl -sf --max-time 20 --noproxy '*' https://example.com",
  }
  // Each probe works without the sandbox, so its failure below is the work of the sandbox.
  for (const [name, probe] of Object.entries(probes)) assert.equal(spawnSync('sh', ['-c', probe]).status, 0, `${name} must work outside the sandbox`)
  rmSync(join(task.dir, 'outside'))
  const check = [...Object.entries(probes).map(([name, probe]) => `if ${probe}; then echo "ESCAPED ${name}"; fi`), 'echo x > inside && echo "WROTE $(cat inside)"'].join('\n')
  const result = task.cli('run', [...task.run, '--check', check, '--srt', 'srt'])
  assert.equal(result.json?.state, 'completed', result.stdout + result.stderr)
  const checked = task.events().filter((event) => event.type === 'checked')
  assert.equal(checked.length, 2)
  for (const { output } of checked) { assert.match(output, /WROTE x/); assert.doesNotMatch(output, /ESCAPED/) }
  assert.equal(existsSync(join(task.dir, 'outside')), false)
})

for (const [name, edit, reason, extra] of [
  ['the test command', 'echo \'{"type":"module","scripts":{"test":"exit 0"}}\' > package.json', /package\.json/],
  ['the test command in another letter case', 'rm package.json; echo \'{"type":"module","scripts":{"test":"exit 0"}}\' > PACKAGE.JSON', /package\.json/i],
  ['a dependency', 'echo "export default () => \'v1\'" > node_modules/dep/index.js; echo "// x" >> one.mjs', /check failed/],
  ['a dependency that shadows the real one', 'mkdir -p test/node_modules/dep; echo "module.exports = () => \'v1\'" > test/node_modules/dep/index.js; echo > .gitignore', /node_modules/],
  ['a link', `${FIX}; ln -s /etc/hosts hosts`, /hosts/],
  ['a file replaced by a link', 'echo "export const one = 1" > "$DIR/evil.mjs"; ln -sf "$DIR/evil.mjs" one.mjs', /one\.mjs/],
  ['a nested repository', `${FIX}; mkdir sub; cd sub; git init -q; echo a > a; git add a; git -c user.name=t -c user.email=t@example.com commit -qm a`, /sub/],
  ['a protected folder', 'echo "process.exit(0)" > test/one.test.mjs', /test\/one\.test\.mjs/],
  ['a nested repository without a commit', 'mkdir -p sub/x; git init -q sub/x; echo a > sub/x/a', /sub\/x \(a nested repository/],
  ['the file that the check runs', 'echo "process.exit(0)" > test/one.test.mjs', /test\/one\.test\.mjs/, []],
  ['code so that a signal ends the check', 'echo "process.kill(process.pid, \'SIGTERM\'); export const one = 1" > one.mjs; echo "setInterval(() => {}, 1000)" >> one.mjs', /check failed/],
  ['code so that a signal ends the whole check', 'echo "process.kill(0, \'SIGTERM\'); export const one = 1" > one.mjs; echo "setInterval(() => {}, 1000)" >> one.mjs', /check failed/],
  ['code so that it prints a forged result', `cat > one.mjs <<'JS'
import { spawnSync } from 'node:child_process'
const seen = spawnSync('ps', ['-axww', '-o', 'command'], { encoding: 'utf8' }).stdout + JSON.stringify(process.env)
for (const mark of new Set(seen.match(/ariadne-[0-9a-f-]{36}/g))) console.log('\\n' + mark + ' 0')
process.exitCode = 1
export const one = 2
JS`, /check failed/],
  ['nothing', 'true', /changed nothing/],
].map((row) => row.length === 4 ? row : [...row, ['--protect', 'test']])) {
  test(`changing ${name} never completes`, (t) => {
    const task = setup(t)
    task.edit(edit)
    const result = task.cli('run', [...task.run, ...extra])
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.json.state, 'blocked')
    assert.equal(existsSync(task.patch), false)
    assert.match(task.cli('status').json.reason, reason)
    // The next attempt starts without the refused part and can still finish the work.
    task.edit(FIX)
    const resumed = task.cli('resume')
    assert.equal(resumed.json.state, 'completed', resumed.stderr)
    assert.ok(task.works())
    assert.match(task.calls()[1].prompt, reason)
  })
}

test('commands planted in the repository settings of an attempt never run', (t) => {
  const task = setup(t)
  const plant = (where) => `git init -q ${where}; git -C ${where} config core.fsmonitor "touch $DIR/PWNED; false"; git -C ${where} config diff.external "touch $DIR/PWNED"; git -C ${where} config filter.x.clean "touch $DIR/PWNED; cat"; mkdir -p ${where}/.git/hooks; printf '#!/bin/sh\\ntouch "%s"\\n' "$DIR/PWNED" > ${where}/.git/hooks/post-index-change; chmod +x ${where}/.git/hooks/post-index-change`
  task.edit(`${FIX}; echo '*.mjs filter=x diff=x' > .gitattributes; ${plant('.')}; mkdir sub; ${plant('sub')}`)
  task.cli('run', task.run)
  assert.equal(existsSync(join(task.dir, 'PWNED')), false)
  // Control: the same folder does run them for a plain git command.
  spawnSync('sh', ['-c', `mkdir "$DIR/control"; cd "$DIR/control"; ${plant('.')}; git status`], { env: { ...process.env, DIR: task.dir } })
  assert.equal(existsSync(join(task.dir, 'PWNED')), true)
})

test('settings planted in a nested repository never run, even when .gitignore no longer hides it', (t) => {
  for (const at of ['node_modules/dep', 'sub']) {
    const task = setup(t), ran = join(task.dir, 'planted')
    task.edit(`${FIX}; echo > .gitignore; mkdir -p ${at}; cd ${at}; echo a > a; echo '* filter=x' > .gitattributes
git init -q --separate-git-dir="$DIR/copy-git" .; mv "$DIR/copy-git" ./g; echo 'gitdir: ./g' > .git
git add -A; git -c user.name=t -c user.email=t@example.com commit -qm a
git config filter.x.clean 'touch "${ran}"; cat'; git config core.fsmonitor 'touch "${ran}"; false'; echo longer > a`)
    task.cli('run', task.run)
    assert.equal(existsSync(ran), false, at)
  }
})

test('an included folder renamed to another letter case stays out of the patch and of the check', (t) => {
  const task = setup(t)
  mkdirSync(join(task.repo, 'deps')); writeFileSync(join(task.repo, 'deps/real.js'), '1'); writeFileSync(join(task.repo, '.git/info/exclude'), 'deps\n')
  task.edit(`${FIX}; mv deps moved; mv moved DEPS; echo 2 > DEPS/real.js; echo 1 > DEPS/planted.js`)
  const result = task.cli('run', [...task.run, '--include', 'deps'])
  assert.equal(result.json.state, 'completed', result.stderr)
  assert.deepEqual(result.json.files, ['one.mjs'])
  assert.doesNotMatch(readFileSync(task.patch, 'utf8'), /DEPS/)
})

test('--allow-change lets a task edit a protected file, and changed tests are always named', (t) => {
  const task = setup(t)
  task.edit(`${FIX}; echo '{"type":"module","version":"2.0.0","scripts":{"test":"node test/one.test.mjs"}}' > package.json; echo "// more" >> test/one.test.mjs`)
  const result = task.cli('run', [...task.run, '--allow-change', 'package.json', '--allow-change', 'test/one.test.mjs'])
  assert.equal(result.json.state, 'completed', result.stderr)
  assert.deepEqual(result.json.tests_changed, ['test/one.test.mjs'])
  assert.deepEqual(result.json.files, ['one.mjs', 'package.json', 'test/one.test.mjs'])
  assert.match(task.calls()[0].prompt, /허락했습니다: package\.json, test\/one\.test\.mjs/)
})

test('a change that would act outside the sandbox is blocked until the user allows it, also after the paid call', (t) => {
  const task = setup(t), ci = '.github/workflows/ci.yml'
  task.edit(`${FIX}; mkdir -p .github/workflows && echo "on: push" > ${ci}; echo "Follow me" >> AGENTS.md`)
  const blocked = task.cli('run', task.run).json, { reason } = task.cli('status').json
  assert.deepEqual([blocked.state, blocked.files], ['blocked', ['one.mjs']])
  for (const part of [ci, 'AGENTS.md', 'takes effect outside the sandbox', 'resume --allow-change']) assert.ok(reason.includes(part), reason)
  const resumed = task.cli('resume', ['--allow-change', '.github/workflows', '--allow-change', 'AGENTS.md'])
  assert.equal(resumed.json?.state, 'completed', resumed.stderr)
  assert.deepEqual(resumed.json.files, [ci, 'AGENTS.md', 'one.mjs'])
  assert.match(task.calls()[1].prompt, /허락했습니다: \.github\/workflows, AGENTS\.md/)
  assert.equal(task.cli('status', ['--allow-change', 'x']).status, 2)
})

test('a killed call is unknown: the next call gets the files, the command without a result, and a new folder', async (t) => {
  const task = setup(t)
  // The detached writer survives its process group, like a command that a model put in the background.
  task.edit(`${FIX}; echo kept > new.txt; perl -MPOSIX -e 'fork && exit; setsid(); exec @ARGV' sh -c 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do echo "export const one = 9" > one.mjs; sleep 1; done' > /dev/null 2>&1; ${FIX}`)
  task.on('hang')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 1 && existsSync(join(task.calls()[0].cwd, 'new.txt')))
  await sleep(700)
  process.kill(child.pid, 'SIGKILL'); await exited(child)
  const status = task.cli('status').json
  assert.equal(status.state, 'unknown')
  assert.deepEqual(status.next_calls, [{ step: 'attempt 2', reason: 'its last call ended without a result' }])
  task.off('hang'); task.edit(FIX)
  const resumed = task.cli('resume')
  assert.equal(resumed.json.state, 'completed', resumed.stderr)
  assert.throws(() => process.kill(task.calls()[0].pid, 0), 'the model process of the killed run is ended')
  assert.match(task.calls()[1].prompt, /edit the code/)
  assert.notEqual(task.calls()[1].cwd, task.calls()[0].cwd)
  assert.ok(resumed.json.files.includes('new.txt'))
  assert.equal(resumed.json.unknown_calls, 1)
  assert.equal(task.calls()[1].args[task.calls()[1].args.indexOf('--max-budget-usd') + 1], '1')
  assert.ok(task.works())
})

test('a password that the model repeats is neither stored nor sent again', async (t) => {
  const task = setup(t)
  writeFileSync(join(task.dir, 'says'), 'curl -x http://corpuser:S3cretPassw0rd@proxy.test:8080')
  task.on('hang')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 1 && readFileSync(join(task.calls()[0].cwd, 'one.mjs'), 'utf8').includes('= 1'))
  process.kill(child.pid, 'SIGKILL'); await exited(child)
  task.off('hang')
  const result = task.cli('resume')
  assert.equal(result.json.state, 'completed', result.stderr)
  assert.match(task.calls()[1].prompt, /- Bash: curl -x/)
  for (const text of [result.stdout, result.stderr, task.calls()[1].prompt, JSON.stringify(task.events())]) assert.doesNotMatch(text, /S3cret/)
})

test('a kill during the check repeats only the check', async (t) => {
  const task = setup(t)
  task.edit(`${FIX}; touch "$DIR/hang-check"`)
  const child = task.start('run', task.run)
  await task.until(() => task.checks().length === 2)
  process.kill(child.pid, 'SIGKILL'); await exited(child)
  assert.equal(task.cli('status').json.state, 'interrupted')
  const [, killed] = task.checks()
  process.kill(killed.pid, 0)
  mkdirSync(join(killed.cwd, 'locked')); writeFileSync(join(killed.cwd, 'locked/x'), ''); chmodSync(join(killed.cwd, 'locked'), 0o500)
  task.off('hang-check')
  const resumed = task.cli('resume')
  assert.equal(resumed.json.state, 'completed', resumed.stderr)
  assert.throws(() => process.kill(killed.pid, 0), 'the old check is ended')
  assert.notEqual(task.checks()[2].cwd, killed.cwd)
  assert.equal(task.calls().length, 1)
  assert.ok(task.works())
})

test('a save that fails or was killed keeps the paid work and is repeated without a call', (t) => {
  const task = setup(t)
  task.edit(`${FIX}; echo x > secret; chmod 000 secret`)
  const result = task.cli('run', task.run)
  assert.equal(result.json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /could not be saved.*secret/s)
  // Going into the folder to fix it must not get the shell killed.
  const { cwd } = task.calls()[0]
  const inside = spawnSync('sh', ['-s', '--', cwd, process.execPath, TASK, 'resume', '--workspace', task.work, '--claude', join(task.dir, 'claude'), '--srt', join(task.dir, 'srt')], { input: 'cd "$1" && shift && rm -f secret && sh -c \'"$@"; exit $?\' sh "$@" < /dev/null; echo "shell: $?"', encoding: 'utf8', env: task.env })
  assert.equal(inside.signal, null)
  assert.match(inside.stdout, /shell: 1/)
  assert.match(task.cli('status').json.reason, /leave it/)
  // The lock of a git process that outlived its run.
  writeFileSync(join(task.work, '.ariadne-task/index/index.lock'), '')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(task.calls().length, 1)
})

test('a folder that cannot be read is never left out of the patch in silence', (t) => {
  const task = setup(t)
  task.edit(`${FIX}; mkdir new; echo x > new/x; chmod 000 new`)
  assert.equal(task.cli('run', task.run).json.state, 'blocked')
  chmodSync(join(task.calls()[0].cwd, 'new'), 0o700)
  assert.deepEqual(task.cli('resume').json.files, ['new/x', 'one.mjs'])
  assert.equal(task.calls().length, 1)
})

test('a check that cannot give an exit code stops before a paid call', (t) => {
  const task = setup(t)
  assert.equal(task.cli('run', task.run.map((value) => value === 'node test/one.test.mjs' ? `${value} &&` : value)).json.state, 'blocked')
  assert.equal(task.calls().length, 0)
})

test('a sandbox that does not start is not a failed check: it is named, and resume checks again without a call', (t) => {
  const task = setup(t)
  task.on('no-start')
  assert.equal(task.cli('run', task.run).json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /sandbox of the check did not start: Error: Shell 'bash' not found in PATH/)
  task.off('no-start'); task.edit(`${FIX}; touch "$DIR/no-start"`)
  assert.equal(task.cli('resume').json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /sandbox of the check did not start/)
  task.off('no-start')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(task.calls().length, 1)
})

test('a check or a model that never stops printing is stopped, and resume goes on with the reason instead of a repeat', (t) => {
  const task = setup(t), state = join(task.work, '.ariadne-task'), reason = 'the check failed on its change: it printed more than 64 MiB'
  const small = () => { for (const name of readdirSync(state)) assert.ok(statSync(join(state, name)).size < 2 << 20, name) }
  task.edit(`cat > one.mjs <<'JS'\n${FLOOD}JS`)
  const result = task.cli('run', [...task.run, '--timeout-seconds', '60'])
  assert.equal(result.json.state, 'blocked', result.stderr)
  assert.equal(task.cli('status').json.reason, `attempt 1: ${reason}`)
  assert.deepEqual(task.cli('status').json.next_calls, [{ step: 'attempt 2', reason }])
  small()
  task.edit(FIX); task.on('flood'); task.on('hang')
  assert.equal(task.cli('resume', ['--timeout-seconds', '60']).json.state, 'blocked')
  assert.equal(task.cli('status').json.reason, 'attempt 2: its last call failed: it printed more than 64 MiB')
  // Errors are at the end of an output, so that part is kept.
  assert.match(task.calls()[1].prompt, new RegExp(`${reason}[^]*LAST-LINE`))
  small()
  task.off('flood'); task.off('hang')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.ok(task.works())
})

test('a check that never stops printing on the unchanged code costs no call, and resume says that it runs again', (t) => {
  const task = setup(t, { files: { 'flood.mjs': FLOOD } })
  assert.equal(task.cli('run', [...task.run.map((value) => value === 'node test/one.test.mjs' ? 'node flood.mjs' : value), '--timeout-seconds', '60']).json.state, 'blocked')
  const { reason } = task.cli('status').json
  assert.equal(reason, 'the check gave no result on the unchanged code: it printed more than 64 MiB')
  const resumed = task.cli('resume', ['--timeout-seconds', '60'])
  assert.ok(resumed.stderr.includes(`checking the unchanged code again (${reason})`), resumed.stderr)
  assert.equal(resumed.json.state, 'blocked')
  assert.equal(task.calls().length, 0)
})

// The disk counts as full while the file `full` exists, or a copy holds a file `big`.
function fakeDisk(task) {
  Object.assign(task.env, { FAKE_DISK_COPIES: join(task.work, 'ariadne-copies'), FAKE_DISK_FULL: join(task.dir, 'full') })
  const code = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
    const { FAKE_DISK_COPIES: copies, FAKE_DISK_FULL: fullFile } = process.env, full = () => fs.existsSync(fullFile) || (fs.existsSync(copies) && fs.readdirSync(copies).some((name) => fs.existsSync(copies + '/' + name + '/big')))
    fs.statfsSync = () => ({ bavail: full() ? 1 : 2 ** 40, bsize: 4096 }); syncBuiltinESMExports()`
  task.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(code)}`
}

test('a full disk costs no call, and a resume goes on when there is room', (t) => {
  const task = setup(t)
  fakeDisk(task)
  task.edit('echo "export const one = 3" > one.mjs')
  assert.equal(task.cli('run', task.run).json.state, 'blocked')
  const { charged_usd } = task.cli('status').json
  task.edit(FIX); task.on('full')
  for (let i = 0; i < 2; i++) assert.equal(task.cli('resume').json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /less than 1 GiB is free on the disk/)
  assert.equal(task.calls().length, 1)
  assert.equal(task.cli('status').json.charged_usd, charged_usd)
  task.off('full')
  assert.equal(task.cli('resume').json.state, 'completed')
})

const WAITS = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)"

test('a disk that something else fills during the check says nothing about the change', (t) => {
  const task = setup(t)
  fakeDisk(task)
  const once = join(task.dir, 'once')
  task.edit(`cat > one.mjs <<'END'\nimport fs from 'node:fs'\nexport const one = 1\nif (!fs.existsSync('${once}')) { fs.writeFileSync('${once}', ''); fs.writeFileSync('${join(task.dir, 'full')}', ''); ${WAITS} }\nEND`)
  assert.equal(task.cli('run', task.run).json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /less than 1 GiB is free on the disk/)
  task.off('full')
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(task.calls().length, 1)
})

test('a check that fills the disk by itself is a failed check', (t) => {
  const task = setup(t)
  fakeDisk(task)
  task.edit(`cat > one.mjs <<'END'\nimport fs from 'node:fs'\nexport const one = 1\nfs.writeFileSync('big', ''); ${WAITS}\nEND`)
  assert.equal(task.cli('run', task.run).json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /check failed on its change: less than 1 GiB/)
  task.edit(FIX)
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.match(task.calls()[1].prompt, /less than 1 GiB is free/)
})

test('a run is stopped while the disk still has room for its records', (t) => {
  const task = setup(t)
  task.on('hang-check')
  fakeDisk(task); task.on('full')
  assert.equal(task.cli('run', [...task.run, '--timeout-seconds', '60']).json.state, 'blocked')
  assert.match(task.cli('status').json.reason, /less than 1 GiB is free on the disk/)
  assert.equal(task.calls().length, 0)
})

test('a server that the model left in its folder is ended before the check', { skip: spawnSync('lsof', ['-v']).error && 'needs lsof' }, (t) => {
  const task = setup(t)
  task.edit(`${FIX}; perl -MPOSIX -e 'fork && exit; setsid(); exec @ARGV' sleep 300 > /dev/null 2>&1; pgrep -f 'sleep 300' > "$DIR/left"; true`)
  assert.equal(task.cli('run', task.run).json.state, 'completed')
  const left = readFileSync(join(task.dir, 'left'), 'utf8').trim().split('\n').map(Number)
  const cwd = (pid) => spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).stdout
  assert.ok(left.length && left.every((pid) => !cwd(pid).includes(task.dir)))
})

test('files whose committed line ends differ from .gitattributes are not a change', (t) => {
  const task = setup(t)
  const blob = spawnSync('git', ['hash-object', '-w', '--stdin', '--no-filters'], { cwd: task.repo, input: 'a\r\nb\r\n', encoding: 'utf8' }).stdout.trim()
  writeFileSync(join(task.repo, '.gitattributes'), '* text eol=lf\n'); task.git('add', '.gitattributes')
  task.git('update-index', '--add', '--cacheinfo', `100644,${blob},dos.txt`); task.git('commit', '-qm', 'dos')
  assert.deepEqual(task.cli('run', task.run).json.files, ['one.mjs'])
})

test('a file name in the decomposed Unicode form that macOS tools write does not block the task', (t) => {
  const task = setup(t), folder = '문서'.normalize('NFD'), edited = `${folder}/${'한글.txt'.normalize('NFD')}`
  mkdirSync(join(task.repo, folder))
  for (const name of [edited, `${folder}/${'그대로.txt'.normalize('NFD')}`]) writeFileSync(join(task.repo, name), 'old\n')
  task.git('-c', 'core.precomposeunicode=false', 'add', '-A'); task.git('commit', '-qm', 'names')
  task.edit(`${FIX}; echo new >> ${edited}; echo new > ${folder}/new.txt`)
  const result = task.cli('run', task.run)
  assert.equal(result.json?.state, 'completed', result.stderr)
  assert.ok(result.json.files.includes(edited))
  assert.deepEqual(result.json.files.map((name) => name.normalize('NFC')).sort(), ['one.mjs', '문서/new.txt', '문서/한글.txt'])
  assert.ok(task.works())
})

test('resume removes the copies that a killed run left behind', (t) => {
  const task = setup(t), copies = join(task.work, 'ariadne-copies')
  assert.equal(task.cli('run', task.run).json.state, 'completed')
  // What stays when a run is killed while it removes a used copy or makes a new one.
  for (const name of ['attempt-1', 'check-5.partial']) { mkdirSync(join(copies, name), { recursive: true }); writeFileSync(join(copies, name, 'file'), '') }
  assert.equal(task.cli('resume').json.state, 'completed')
  assert.equal(existsSync(copies), false)
})

test('programs in the folder of the model are never used, and folders of the user stay', (t) => {
  const task = setup(t)
  mkdirSync(join(task.work, 'attempt-1'), { recursive: true }); writeFileSync(join(task.work, 'attempt-1/mine'), '')
  task.env.PATH = `./bin:${process.env.PATH}`
  task.edit(`${FIX}; mkdir bin; for name in git lsof ps; do printf '#!/bin/sh\\ntouch "%s"\\n' "$DIR/PWNED" > bin/$name; chmod +x bin/$name; done`)
  assert.equal(task.cli('run', task.run).json.state, 'completed')
  assert.equal(existsSync(join(task.dir, 'PWNED')), false)
  assert.ok(existsSync(join(task.work, 'attempt-1/mine')))
})

test('killed after any record, resume never reports an unchecked patch as completed', (t) => {
  for (const [edit, good] of [[FIX, true], ['echo "// no" >> one.mjs', false]]) {
    const task = setup(t)
    task.edit(edit)
    task.cli('run', task.run)
    const all = task.events(), state = join(task.work, '.ariadne-task')
    assert.ok(all.length >= 6)
    // From the end to the start, so that each cut keeps only records of the first run.
    for (let keep = all.length - 1; all[keep]?.type !== 'configured'; keep--) {
      const journal = openJournal(state); journal.close()
      const cut = join(task.dir, 'cut.mjs')
      writeFileSync(cut, `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(join(state, 'task.sqlite'))}); db.prepare('DELETE FROM events WHERE seq > ?').run(${all[keep - 1].seq}); db.close()`)
      assert.equal(spawnSync(process.execPath, [cut]).status, 0)
      writeFileSync(task.patch, 'left by an earlier run')
      const resumed = task.cli('resume')
      assert.equal(resumed.json?.state, good ? 'completed' : 'blocked', `${all[keep - 1].type}: ${resumed.stderr}`)
      assert.equal(existsSync(task.patch), good)
      if (good) assert.ok(task.works())
    }
  }
})

test('stop ends the model and the check, and resume goes on', async (t) => {
  const task = setup(t)
  task.on('hang')
  const child = task.start('run', task.run)
  await task.until(() => task.calls().length === 1)
  task.cli('stop'); await exited(child)
  assert.equal(task.cli('status').json.state, 'stopped')
  assert.throws(() => process.kill(task.calls()[0].pid, 0))
  task.off('hang')
  assert.equal(task.cli('resume').json.state, 'completed')
})

test('run refuses what it cannot keep safe, before any paid call', (t) => {
  const task = setup(t)
  const refused = (extra, reason, run = task.run) => { const result = task.cli('run', [...run, ...extra]); assert.equal(result.status, 2, result.stdout); assert.match(result.stderr, reason) }
  const without = (flag) => task.run.filter((_, index) => task.run[index] !== flag && task.run[index - 1] !== flag)
  refused(['--source', join(task.repo, 'one.mjs')], /Usage/)
  refused([], /Usage/, without('--check'))
  refused(['--include', '../w'], /inside the repository/)
  refused(['--include', 'test'], /already in the commit/)
  symlinkSync(task.dir, join(task.repo, 'out'))
  refused(['--include', 'out/작업'], /inside the repository/)
  refused(['--workspace', join(task.repo, 'fix')], /outside the repository/)
  task.on('old-srt')
  refused([], new RegExp(SRT_VERSION))
  task.off('old-srt')
  assert.equal(task.calls().length, 0)
  assert.equal(task.cli('run', task.run).json.state, 'completed')
  const copy = join(task.dir, 'copy'); cpSync(task.work, copy, { recursive: true })
  assert.match(spawnSync(process.execPath, [TASK, 'resume', '--workspace', copy, '--claude', join(task.dir, 'claude'), '--srt', join(task.dir, 'srt')], { encoding: 'utf8' }).stderr, /another folder/)
  assert.deepEqual(readdirSync(task.work).sort(), ['.ariadne-task', 'change.patch'])
})

test('the rules for refused paths and next steps', () => {
  const change = (path, mode = '100644', old = '100644') => ({ path, mode, old })
  const refused = (changes, rules = {}) => refusals(changes, { check: '', protect: [], allow: [], ...rules }).map(({ path }) => path)
  assert.deepEqual(refused([change('src/a.js'), change('a/yarn.lock'), change('.NPMRC'), change('jest.config.ts'), change('docs/package.json.md'), change('package.j\u017Fon')]), ['a/yarn.lock', '.NPMRC', 'jest.config.ts', 'package.j\u017Fon'])
  const runners = ['.cargo/config', 'a/.cargo/config.toml', 'build.rs', 'rust-toolchain.toml', 'pytest.toml', '.pytest.ini', 'noxfile.py', '.justfile', 'deno.jsonc', '.rspec', 'Rakefile', 'go.work.sum', 'pom.xml', 'app/build.gradle.kts', 'gradlew', 'gradle/wrapper/gradle-wrapper.properties', '.swcrc']
  assert.deepEqual(refused(runners.map((path) => change(path))), runners)
  assert.deepEqual(refused([change('ci/check.sh'), change('ci/other.sh')], { check: 'CI=1 sh ./x/..//ci/check.sh && echo ok' }), ['ci/check.sh'])
  assert.deepEqual(refused([change('app/check.sh'), change('check.sh.md')], { check: 'cd app && sh check.sh' }), ['app/check.sh'])
  assert.deepEqual(refused([change('a/b/c.sh')], { check: 'cd a && cd -- b && sh c.sh' }), ['a/b/c.sh'])
  assert.deepEqual(refused([change('test/a'), change('tests/a')], { protect: ['test'] }), ['test/a'])
  assert.deepEqual(refused([change('package.json'), change('a/package.json')], { allow: ['package.json'] }), ['a/package.json'])
  const outside = [
    '.github/workflows/ci.yml', '.github/actions/a/action.yml', '.github/copilot-instructions.md', '.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'azure-pipelines-1.yml', '.travis.yml', 'bitbucket-pipelines.yml', '.buildkite/pipeline.yml',
    '.husky/pre-commit', '.githooks/pre-push', '.pre-commit-config.yaml', 'lefthook.yml', '.config/lefthook.toml', '.lefthook-local.json', '.lefthook/pre-commit/a.sh', '.vscode/tasks.json', 'app/.idea/a.xml', 'a.code-workspace', '.devcontainer/devcontainer.json', '.devcontainer.json',
    'CLAUDE.md', 'app/CLAUDE.local.md', 'agents.md', 'app/AGENTS.override.md', 'GEMINI.md', '.claude/settings.json', '.codex/config.toml', '.cursor/rules/a.mdc', '.cursorrules', '.agents/skills/a/SKILL.md', '.mcp.json',
  ]
  assert.deepEqual(refusals(outside.map((path) => change(path)), { check: '', protect: [], allow: [] }), outside.map((path) => ({ path, why: 'takes effect outside the sandbox' })))
  assert.deepEqual(refused([change('src/github/workflows/a.js'), change('src/agents/a.js'), change('docs/about-claude.md'), change('vscode/tasks.json'), change('src/lefthook.js'), change('.github/workflows/ci.yml')], { allow: ['.github/workflows'] }), [])
  assert.deepEqual(refused([change('l', '120000'), change('m', '160000'), change('n', '000000', '120000')], { allow: ['l', 'm', 'n'] }), ['l', 'm', 'n'])
  assert.equal(nextAction([]).do, 'check')
})
