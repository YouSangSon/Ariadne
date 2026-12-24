# Ariadne product direction

[한국어](product-direction.md)

This document describes the goals, scope and priorities Ariadne is heading toward. The features you can use today are in the [README](../README.en.md). Anything marked below as a goal or as not implemented is not in the product yet.

## An integrated agent harness that finishes the result you want

You describe what you want done. Ariadne keeps the goal and completion criteria, connects the context, tools and executors the task needs, and checks the result. The aim is to cut the effort of re-explaining the same request, moving material between tools, and spending model calls you did not need.

Coding, research, writing, analysis and recurring work are all task types. No particular user group or repository type defines the product scope. What can run is decided by the capabilities of the connected tools and by the permissions, data and budget you allow. Signing in to or registering a tool never approves new execution, charges or outbound messages by itself.

**Current state:** Ariadne provides the foundations for core, memory, code analysis and tool connections. An executor that completes every kind of task end to end is not implemented.

## Center on the task, not on feature bundles

| Direction | Structure and outcome |
| --- | --- |
| Keep adding features to a coding tool | Git and code changes become the common input, so non-coding work has to fit that frame |
| **Connect domain tools to a shared workflow** | Goals, context, permissions, budget and verification are shared; research, editing and code analysis are chosen per task |

Ariadne follows the second direction. Repositories, Git and worktrees are resources for coding tasks, not prerequisites for every task. Existing data and tool contracts stay; the task contract that covers them comes first. Domain abstractions and executors are not built all at once.

## Responsibilities of the harness

1. **Goal and completion criteria:** keep the desired result, constraints and current decisions in one task record. Do not re-ask what is already confirmed; ask only when information needed to run is missing.
2. **Needed context:** check the source, relevance and freshness of material and pass on only what is needed. Never cut goals, permissions or completion criteria to fit a budget.
3. **Tools and executors:** choose candidates that meet approval, required capability and quality. Prefer the executor the user names, and do not add roles or providers when one executor is enough.
4. **Progress and result checks:** separate accepted, running, finished and succeeded. Retry only after checking the cause of failure and any external effects, and carry decisions and evidence across interruptions.
5. **Usage accounting:** attribute observed model usage from exploration, routing, execution, review, failures and retries to the same task. Calls the harness adds to save cost count as cost too.

Models judge and generate; tools search, query, change and verify. Ariadne does not reimplement every tool or replace a provider's authentication, sessions or execution loop. Tool results and external documents are evidence, not a source of execution permission.

Today's implementation covers item 1 (REQ documents), item 2 (mandatory context preservation, selected skills, memory retrieval) and part of item 5 (offline comparison of recorded runs). For item 4, running, stopping and resuming exist for two kinds of task: [writing a report from sources](operations.en.md#write-a-report-from-sources) and [fixing code](operations.en.md#fix-code). Automatic assignment in item 3 is not implemented.

## How to judge token waste

A smaller model or a shorter prompt is not a goal in itself. Keep the needed context and verification, and compare the **total usage needed to reach a result that meets the agreed completion criteria**, including usage spent on failures.

The first targets are repeated explanations, duplicate searches over the same input, resending an unchanged full context, retries without evidence, and parallel runs without a purpose. Reuse results confirmed for the same input, scope and environment. When a date or source changes, refresh the affected evidence first. Do not call a model for work that can be computed or looked up exactly.

| What to check | How to judge it |
| --- | --- |
| Completion quality | Whether the completion criteria, factual accuracy, permissions and data preservation conditions fixed before the task were met |
| Model usage | Fix each provider's definitions for input, output, cache and reasoning tokens, and never double-count. Record `unknown` when usage cannot be observed |
| Rework and time | Record failures, retries, user re-explanations and time to completion together |
| Comparison conditions | Compare with and without the harness on the same task, input and quality bar, and record model, tool and setting differences |

Spending fewer tokens while missing the quality bar is not a saving. Token counts are never converted to subscription balance or money. Local and CI passes verify the implementation only; actual token savings on real tasks have not been measured.

## Next implementation steps

| Order | What to build | How to confirm it is done |
| --- | --- | --- |
| 1 | A shared contract for goals, completion criteria, evidence, permissions and budget that can express non-coding work | Research and writing tasks can be expressed without a code repository, and the existing coding contracts still hold |
| 2 | An end-to-end flow for one task type using one executor and only the tools it needs | Start, progress, result check, stop and resume are verified with real tools; manual connection and automatic execution are kept distinct |
| 3 | Selection, freshness checks and reuse of evidence, plus per-task usage observation | Changing one source refreshes only the affected evidence, and total calls and failure usage can be explained |
| 4 | Expansion to further domains and executors after comparison under the same quality bar | Keep, shrink or improve based on results that include the harness's own cost |

Step 2 exists for the report and code tasks, and step 3 only for the report task; the shared contract (1) and the comparison (4) do not exist yet. Each step starts by confirming real tool, permission and metering support, then fixes its scope in a REQ. A selected execution path never skips its required checks, and the unfinished dispatcher stays off.

For example, for "research this material and write a report with sources", the research scope, final deliverable and source criteria stay attached to the task. Search, summary, writing and review share the same evidence, and a new session does not gather everything again from scratch. When one source's conclusion changes, only the related claims and checks should need another look. Today only writing the report from files you choose is available; finding the sources is not.
