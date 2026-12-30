#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from '../lib/command.mjs'
import { commandPlan } from '../core/domain/product.mjs'
import { scrub } from '../lib/scrub.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const memory = join(root, 'packages/memory')
const [command, ...args] = process.argv.slice(2)
const help = `Ariadne — integrated agent harness

  Ariadne setup [--modules list]       Install and build selected modules (default: all)
  Ariadne verify [--modules list]      Verify selected modules (default: all)
                                     Modules: core,memory,code,ontology (core is always included)
  Ariadne context [--root path] [--req slug] [--budget brief|standard|deep]
                  [--skill slug@sha256 ...]
  Ariadne skills [--root path]        List local skill metadata and pinned selections
  Ariadne task run|status|stop|resume  Write a cited report, or a checked patch for a repository, with paid model calls (--help)
  Ariadne eval compare --file path [--root path]  Compare recorded runs offline
  Ariadne eval memory-ablation --file path [--root path]  Compare with/without one memory
  Ariadne code <command>               Code impact, local facts, MCP and UI (--help)
  Ariadne ontology <command>           Ontology operations (--help)
  Ariadne memory init --project key [--task text] [--out-dir path] [--force] [scope]
  Ariadne memory pack --project key --task text [--max-output-bytes n] [scope]
  Ariadne memory remember --project key --kind kind (--content text | --content-file path) [scope]
  Ariadne memory reindex (--project key [scope] | --all)
  Ariadne memory index-check (--organization-id id | --all) [--repair]
                                     Compares the vectors with the database; --repair fixes them
  Ariadne memory queue (--organization-id id | --all) [--requeue]
                                     Lists failed index jobs; --requeue makes them due again
  Ariadne memory retention --older-than <N>d (--organization-id id | --all) [--only kind] [--apply]
                                     Counts old audit and context rows; --apply deletes them
  Ariadne memory export --organization-id id [--user id]
                                     Writes the stored data to stdout as JSON Lines
  Ariadne memory erase --organization-id id (--memory id | --project key | --user id | --all) [--apply]
                                     Shows what it would remove for good; --apply removes it
                                     [scope] is [--user id] [--organization-id id]
  Ariadne memory serve|worker|mcp|migrate|backup-create|backup-verify|restore-smoke
                                     No options; settings come from environment variables
  Ariadne knowledge promote|index --vault path --project name
  Ariadne install-rules [--prefix path] [--global-pointer]
  Ariadne --version

Run from your target project. task calls a model only with the --model and budget you give it;
code reflect calls its configured model (local Ollama by default).
Memory configuration: node --env-file=/path/to/Ariadne/.env /path/to/Ariadne/bin/Ariadne.mjs memory ...
`

function built(path, module) {
  if (!existsSync(path)) throw new Error(`Build missing. Run Ariadne setup --modules ${module} in the Ariadne checkout first.`)
  return path
}
async function main() {
  const { version, engines } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const needed = engines.node.slice(2)
  if (process.versions.node.localeCompare(needed, 'en', { numeric: true }) < 0) throw new Error(`Node.js ${needed} or newer is required, found ${process.versions.node}`)
  if (['--version', '-v'].includes(command)) { console.log(version); return 0 }
  // These commands have no usage text of their own.
  if (['setup', 'verify', 'context', 'skills', 'eval', 'knowledge'].includes(command) && args.some((arg) => ['--help', '-h'].includes(arg))) { console.log(help); return 0 }
  if (command === 'install-rules' && args.some((arg) => /^--root(=|$)/.test(arg))) throw new Error('install-rules always installs from this checkout; --root is not accepted')
  const target = ['context', 'skills'].includes(command) && args[args.indexOf('--root') + 1]
  if (target && args.includes('--root') && !statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--root is not a folder: ${target}`)
  const plan = commandPlan(command, args, join(root, 'bin/code.mjs'))
  if (plan.kind === 'help') { console.log(help); return 0 }
  const path = plan.module ? built(join(root, plan.path), plan.module) : join(root, plan.path)
  if (plan.kind === 'memory-init') {
    const { runCli } = await import(path)
    console.log(await runCli(plan.args, { runtimeDir: memory, envFile: join(root, '.env') }))
    return 0
  }
  const forwarded = plan.installRoot ? ['--root', root, ...plan.args] : plan.args
  return runCommand(plan.command === 'node' ? process.execPath : plan.command, [path, ...forwarded], plan.cwd === undefined ? {} : { cwd: join(root, plan.cwd) })
}

try { process.exitCode = await main() }
catch (error) { console.error(`Ariadne: ${scrub(error.message).text}`); process.exitCode = 2 }
