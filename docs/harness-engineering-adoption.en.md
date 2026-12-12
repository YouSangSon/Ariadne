# Load only the skills you need and compare recorded runs

[한국어](harness-engineering-adoption.md)

Ariadne provides two features: selective loading, which puts only the local skills you choose into the context, and offline evaluation, which compares runs that were already recorded under matching conditions. It installs no external skills or repositories, activates no automatic executor, and keeps existing user instructions, permissions and required verification. The techniques come from the public repositories in the [sources](#sources-and-adoption-decisions) table below; the implementation is Ariadne's own.

## Usage

First list the names and descriptions in the target project's `skills/<name>/SKILL.md`:

```sh
node /path/to/Ariadne/bin/Ariadne.mjs skills --root /path/to/project
```

Copy the `selection` value from the output to put only the skills you need into the context. Replace `SELECTION` below with the returned `name@64-hex-sha256`:

```sh
node /path/to/Ariadne/bin/Ariadne.mjs context --root /path/to/project \
  --req my-task --skill SELECTION --budget standard
```

Repeat `--skill` to select several skills. Bodies of unselected skills are never read into the context. Pass `--req` when a requirements document exists. If a selected body changes, select it again; invalid options fail instead of being ignored. If the skill bodies and the mandatory requirements together exceed the budget, the command fails with empty stdout. It never truncates a skill's instructions.

Comparing recorded runs is a separate command:

```sh
node bin/Ariadne.mjs eval compare --file evaluation/comparison-example.json
```

The example is **synthetic data**. It shows CLI usage and aggregation rules only; it does not measure real model quality or token savings. A real comparison needs run and verification records for the same tasks and provider-observed usage. The input format is in the [evaluation README](../evaluation/README.md).

## Structure and rationale

Installing complete external skills mixes host-specific tools, models and approval rules, and adds context to read. A list of links alone makes users research and compare by hand again. So the features are independent local additions to the existing `modules/context` and `evaluation`. No new service, database or framework was added.

| Decision | Implementation | Reason and limits |
| --- | --- | --- |
| Skill discovery | `skillCatalog` returns metadata and a selection hash | Selects only the bodies needed. No automatic relevance ranking or recommendation accuracy is promised |
| Content pinning | `skillSelection` verifies the name and SHA-256 and shows the same read result | Detects changes after selection. A hash proves neither safety, copyright permission nor user approval |
| Context assembly | The full body goes into the existing mandatory budget of `buildPack` and `renderPack` | Goals, constraints and verification are kept. Character counts are not model tokens |
| Run comparison | `compareRuns` pairs the same case across both variants | Different inputs, models or environments, or missing records, are never mistaken for improvement. The truth of the records themselves is not authenticated |
| Cost judgment | Totals include failures, errors and retries | Missing usage never becomes 0. Without successes, cost per success is undefined |
| Permissions | Selected content is an untrusted reference | `allowed-tools`, model names and commands never change permissions or execution settings |

### Supported skill files

`modules/context/skills.mjs` reads only single-line plain or quoted strings for `name` and `description`. The folder name must match `name`. Duplicate required fields, aliases, anchors, block scalars and multi-line values are rejected. It is not a full YAML parser or a complete Agent Skills implementation, and other fields are never interpreted as execution settings.

The catalog checks at most 100 entries directly under `skills`. A skill is at most 64 KiB, and at most 20 can be selected. `scripts` and `references` are never read or run automatically. The list never prints bodies, but it reads file bytes internally to compute hashes. Secrets in descriptions and bodies are masked by the existing scrub rules; the hash identifies the original bytes before scrubbing.

The file adapter reuses `readProjectText`. It rejects static symlinks, protected paths, invalid UTF-8 and oversized files. It assumes a trusted local workspace and is not an OS sandbox against another process swapping ancestor directories at the same time. A change between listing and selecting is detected by the hash of the new read.

The installed rules also track `lib/skill-catalog.mjs` and the direct and indirect dependencies of context in the manifest. From an installation you can run `node <prefix>/lib/skill-catalog.mjs --root <project>` and the context command. Uninstalling never deletes user skills or other files.

### Trust boundary of run comparison

One `case_id` is one repetition of one task. Duplicate records for the same case and variant are rejected; repeated experiments use new `case_id`s. Each record's `attempts` include retries, and the last attempt's outcome is the reported final result. A pass needs the verification result's `evidence_sha256`, but that hash alone does not authenticate that verification actually ran.

Comparison conditions are the input, verifier and environment hashes, the model and the effort. Missing values never count as equal. If the two case sets differ or one variant mixes harness hashes, the comparison is ruled ineligible. Equal hashes mean conditions reported as equal; they are not causal proof that every variable other than the harness was controlled.

Errors, timeouts and undetermined results of known tasks stay in the cost and result denominators. Input tokens, output tokens and cost are independent observations. When any value of a metric is missing, the metric is `null` for the whole set and coverage reports the observed range. Usage follows the provider's input and output definitions; overlapping subfields such as cached or reasoning tokens are not added again. The output is a technical aggregate and guarantees no automatic winner, statistical superiority or actual savings rate.

## Verification

`tests/skill-catalog.test.mjs` checks skill listing, selection and context assembly; `tests/evaluation-compare.test.mjs` checks run comparison. Both run in `node scripts/verify.mjs`. Real model usage and real-world quality have not been evaluated.

## Sources and adoption decisions

We read the README and implementation or specification files of the repositories below and borrowed techniques only. No external code, skill bodies or list data are included. The license column reflects what was checked at review time and does not guarantee reuse rights for transitive dependencies or collected content. Star counts and list placement were not used as quality evidence.

| Repository | License | Files referenced and adoption decision |
| --- | --- | --- |
| [anthropics/skills](https://github.com/anthropics/skills) | Per skill (skill-creator is Apache-2.0) | `skills/skill-creator/SKILL.md`. Adopted staged reading (metadata → body → references) and baseline comparison. Does not assume every document skill has the same license |
| [obra/superpowers](https://github.com/obra/superpowers) | MIT | `skills/verification-before-completion/SKILL.md`. Keeps the rule that completion claims need execution evidence. Does not copy the policy of rerunning an already valid full check every time |
| [VoltAgent/awesome-agent-skills](https://github.com/VoltAgent/awesome-agent-skills) | MIT | `CONTRIBUTING.md`. A list of candidate links, used only for discovery; linked targets are checked separately for quality and permission |
| [agentsmd/agents.md](https://github.com/agentsmd/agents.md) | MIT | `components/FAQSection.tsx`. Respects the scope of the nearest instructions and user directions. Does not stretch documentation into enforced behavior on every host |
| [coleam00/context-engineering-intro](https://github.com/coleam00/context-engineering-intro) | MIT | `PRPs/templates/prp_base.md`. Goals, required material, completion criteria and verification stay in the existing REQ. No separate PRP source of truth is maintained |
| [PatrickJS/awesome-cursorrules](https://github.com/PatrickJS/awesome-cursorrules) | CC0-1.0 | `rules/anti-overengineering.mdc`. Referenced for selective use of rule content. Rules are not merged globally, and Cursor-specific globs are not enforced |
| [disler/claude-code-hooks-mastery](https://github.com/disler/claude-code-hooks-mastery) | Root LICENSE not found | `.claude/hooks/pre_tool_use.py`. Referenced only for the before, after and pre-compaction split. Allow-on-error handling and non-concurrent full log rewrites were not ported |
| [kenryu42/cc-safety-net](https://github.com/kenryu42/cc-safety-net) | MIT | `src/core/policy/merge.ts`. Referenced for optional policies that never weaken higher protection, and for analysis limits. Notes that tightenOnly defaults to false; no new shell analyzer was adopted |
| [VoltAgent/awesome-claude-code-subagents](https://github.com/VoltAgent/awesome-claude-code-subagents) | MIT | `categories/09-meta-orchestration/context-manager.md`. Referenced for per-role file ownership and input/output descriptions. Model and tool declarations are not turned into real permissions or features |
| [wshobson/agents](https://github.com/wshobson/agents) | MIT | `docs/plugin-eval.md`. Adopted the contract that separates static checks from task-execution verification. An experimental LLM judge is not used as quality certification |
| [davila7/claude-code-templates](https://github.com/davila7/claude-code-templates) | MIT (collected components checked separately) | `cli-tool/src/validation/validators/ProvenanceValidator.js`. Referenced for separating structural and provenance checks. Automatic installation and an outdated model allowlist were not imported |
| [anthropics/claude-quickstarts](https://github.com/anthropics/claude-quickstarts) | MIT | `managed-agents/daily-brief/agents/daily-brief/agent.md`. Referenced for telling unreadable material from empty material and updating progress only after confirmed delivery. A prompt example is not presented as an execution guarantee |
| [snarktank/ralph](https://github.com/snarktank/ralph) | MIT | `ralph.sh`. Keeps small work units and an external progress record. Rejects permission-bypass flags, unconditional loops and completion-string grep |
| [openai/symphony](https://github.com/openai/symphony) | Apache-2.0 | `elixir/lib/symphony_elixir/workflow_store.ex`. Referenced for the snapshot rule of replacing configuration only after validation. A distributed orchestrator was not adopted |
| [harbor-framework/harbor](https://github.com/harbor-framework/harbor) | Apache-2.0 | `src/harbor/models/trial/result.py`. Task checksum, verifier, failures and nullable usage informed run comparison. No Python framework or containers were added |
| [harbor-framework/terminal-bench](https://github.com/harbor-framework/terminal-bench) | Apache-2.0 | `tasks/heat-pump-warranty/tests/test_scoring.py`. Referenced for source priority and exact evidence-set checks in non-coding tasks. Public tasks, answers and the Docker stack were not copied |
| [QoderAI/better-harness](https://github.com/QoderAI/better-harness) | MIT | `packages/harness/src/experiment/axis.ts`. Adopted comparison eligibility over input, model and environment. Does not follow the aggregation that turns missing cost into 0; keeps `null` |
| [walkinglabs/learn-harness-engineering](https://github.com/walkinglabs/learn-harness-engineering) | MIT | `docs/en/lectures/lecture-13-loop-engineering/code/loop-state-template.md`. Referenced for success, failure, partial and manual-stop categories. The tutorial's mock answers and fixed confidence were excluded as evidence |
| [ai-boost/awesome-harness-engineering](https://github.com/ai-boost/awesome-harness-engineering) | CC0-1.0 | `templates/HARNESS_CHECKLIST.md`. Referenced for evaluation criteria and component-removal conditions. A link response check is not treated as feature verification |
| [hesreallyhim/awesome-claude-code](https://github.com/hesreallyhim/awesome-claude-code) | CC BY-NC-ND 4.0 | `resources/resource_utils.py`. Referenced only for last-checked and stale markers. List descriptions, data and code are not copied |

The Agent Skills [specification](https://agentskills.io/specification) is a reference for staged reading. Limiting metadata to single lines is Ariadne's own contract.
