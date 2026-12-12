# DESIGN

This file describes how the memory package measures whether stored memory
actually helps an agent. Runtime structure is in
[docs/architecture.md](docs/architecture.md), public compatibility is governed by
[CONTRACTS.md](CONTRACTS.md), and the thresholds are recorded in
[DECISIONS.md](DECISIONS.md#measure-product-value-before-claiming-it).

## User flow under test

1. Store project and user decisions through the public service surface with an
   explicit organization.
2. Start a later task with only its question and fixed experiment fixtures.
3. Retrieve memories and build a bounded context pack.
4. Complete the same task with memory off and on.
5. Compare task success, required-decision recall, input tokens, and failures.

## Retrieval evaluation

`tests/eval/retrieval.eval.test.ts` runs only with `RUN_EVAL=1` against real
Postgres and Qdrant.

- One versioned corpus (`tests/eval/fixtures/`) holds project memories, user
  memories, hard negatives, and organization-isolation decoys.
- Expected relevant memory IDs are fixed before the system runs. Retrieval code
  never constructs the answer key.
- The test uses the real default `transformers` + Qdrant factories and measures
  latency only after warm-up queries.
- It gates project and user retrieval at `k=5` with recall, reciprocal rank,
  and warmed p50/p95 latency. Cold start is reported separately.
- Project scope is a tie breaker, not a relevance boost; query evidence must be
  able to outrank unrelated metadata.
- Any organization leakage is an immediate failure, whatever the aggregate
  scores.

## Context and agent evaluation

The client A/B harness (`src/application/evaluation/`, tested in
`tests/eval/client-ab.test.ts`) compares an agent client with memory off and on.

- Retrieval and context-pack rendering are evaluated separately, so formatting
  cannot hide a ranking miss.
- Both conditions use the same pinned repository snapshot, task prompt, model,
  settings, tool permissions, and attempt limit.
- The answer key lists required decisions and forbidden contradictions. A run
  succeeds only when its task check passes and it includes every required
  decision.
- Input tokens are the client-reported counts when available. Context-pack size
  is also recorded with the model's tokenizer; character counts are diagnostic
  only.
- A smaller prompt with lower success or a missing required decision is a
  failure, not a saving.
- A free local preflight builds the context pack first. Running a paid client
  requires both `AKASHA_ALLOW_PAID_CLIENT_EVAL=1` and `--execute-paid`.

## Trust boundaries

- Public request and response contracts, organization isolation, secret
  rejection, and migration order never change for an evaluation shortcut.
- Operator UI messages reflect the returned results, including no-op updates
  and pending vector cleanup.
- Keyboard access, focus handling, readable errors, and status announcements
  are required even for the local-only UI.

## Evidence boundary

A product claim cites the command and result that support it. Each kind of
evidence covers only its own scope:

- Local integration does not establish real-client behavior.
- Real-client behavior does not establish deployment, backup recovery, or
  production performance.
- A check that needs an external service or credential that is not available is
  reported as not run, never as passed.

## Non-goals

- Repository symbol, reference, and call-graph indexing.
- New public tools or transport versions for the evaluation harness.
- External deployment, credential changes, or paid inference as part of the
  default test suite.
