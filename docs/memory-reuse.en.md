# Memory revalidation, correction impact and utility comparison

[한국어](memory-reuse.md)

Durable memory has three related features. You can attach a recheck method to a memory, find the records to review when a memory is corrected, and compare the results and cost of runs with and without one memory. A recheck description is not permission to run a tool. A registered relationship proves neither factual truth nor every real dependency.

The features live in the existing Memory and Evaluation areas. Context and Ontology never take over Memory's storage policy, and Memory alone is enough for revalidation and impact queries. Nothing is rechecked, corrected or promoted automatically.

## Design choices

| Option | Decision |
| --- | --- |
| Optional structured fields on existing memories | Adopted. Reuses the same organization, scope, write path and retention contracts |
| A separate local JSON ledger | Rejected. It creates a second source of truth beside the database and splits permission and recovery state |
| An independent evaluation history table and an automatic cleanup service | Rejected. It would need recheck execution, per-actor authentication and a long-term history policy |

Anthropic's article on [the components of agent memory](https://www.anthropic.com/research/components-of-agent-memory) separates raw records, memories and derived representations. Ariadne applies that separation without adopting automatic consolidation ("dreaming") or provider-specific services. The article's experimental numbers are not Ariadne results.

## 1. Keep a recheck method with the memory

`revalidation` holds how to recheck a memory plus its reported sources and dependencies. `update_memory` stores it optionally; sending `null` removes it. Existing memories and calls without this data keep working.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Input format version 1 |
| `recheck.method` | A sentence describing what to check. Not a shell command or tool call |
| `recheck.trigger` | A sentence describing when to check again |
| `recheck.boundContentDigest` | The identifier of the memory content this description is bound to |
| `sourceObservations` | Reported external references and content hashes. Not proof that the current source was read |
| `dependencies` | IDs and observed content hashes of other memories in the same organization and scope |
| `derivatives` | Owner, reference and hash of each summary, wiki page or context registered as depending on this memory |

A read returns two hashes. `contentDigest` identifies the memory ID, organization, scope, sourceId, kind, title, content and summary. `recordDigest` identifies that content plus the editable state such as revalidation data, tags, durability and importance. The hashes only compare content; they prove no ordering, permanent history or correctness.

To change or remove revalidation data, send the last `expectedRecordDigest` you read. The repository locks the row and compares the expected value in the same transaction. If another request changed only the recheck description, the old value never overwrites it, even when the body is identical.

When an existing call edits only the body, the old revalidation data and binding hash stay, and the next read reports that the binding no longer matches. Old evidence is never attached to new content automatically. The `content_hash` of an external source row is never used as the current source hash.

`bindingMatchesRecord` and `sourceCurrentness` are separate. Even when the body and description match, the current state of the external source is `unknown`. `basis` is `reported` and is never promoted to `verified`. This distinction appears in the JSON response and in the context markdown sent to models, and it counts toward the output budget.

String, array and total serialized sizes are bounded, and unknown fields are rejected. The existing secret checks apply to descriptions, paths and references. When rendered as Markdown, metadata is never treated as an execution instruction or a trusted link.

### Call sequence

1. Read the target memory's `contentDigest` and `recordDigest` from `list_memory` or a search result.
2. Send the structure below to `update_memory`, replacing the hash placeholders with the values you read. The HTTP route is `POST /v1/memory/update` and follows the existing authentication and organization rules.

```json
{
  "memoryId": 42,
  "expectedRecordDigest": "<recordDigest you read>",
  "revalidation": {
    "schemaVersion": 1,
    "recheck": {
      "method": "Check the endpoint value in the service configuration",
      "trigger": "After a configuration rollout or a connection failure",
      "boundContentDigest": "<contentDigest you read>"
    },
    "sourceObservations": [],
    "dependencies": [],
    "derivatives": []
  }
}
```

3. On an HTTP 409 conflict, read the record again and compare the changes. Do not keep retrying with the old expected value. Removal also needs `revalidation: null` and the latest `expectedRecordDigest`.
4. After a correction, send `{"scope":"project","projectKey":"my-project","changedMemoryIds":[42]}` to `inspect_memory_impact` or `POST /v1/memory/impact`, then review the memories and derivatives it returns. The tool does not update external material.

Revalidation JSON is limited to 32 KiB and 64 entries per array. `method` allows 4,096 characters; other descriptions and references allow 1,024. Content hashes are 64-character lowercase SHA-256. Changing the body and the description together needs a binding hash for the new body, so it is simpler to edit the body first, read it again, then attach the revalidation data.

## 2. Correction impact query

`inspect_memory_impact` walks registered relationships backward within the given organization and project or user scope. Its input is changed memory IDs or external source references. It returns multi-step impact and registered derivatives, but it never edits external artifacts or resumes work.

It reads the scope's records with one bounded SQL statement and traverses them in a pure function. Reading `limit + 1` records detects truncation, and a visited set ends cycles. It reads 100 records by default and at most 1,000, and returns at most 1,000 derivatives. Exceeding any limit sets the truncation flag.

| Status | Meaning |
| --- | --- |
| `registered_scan_complete` | Whether the registered list for this scope was read completely within the limit |
| `truncated` | Whether the registered list exceeded the limit |
| `unresolved_dependencies` | Dependencies that cannot be confirmed within the queried scope |
| `broader_review_required` | Whether a wider review that considers unregistered relationships is needed |

Coverage is always at the level of reported relationships. Reading the whole list never means every real dependency is known. An empty result means **no registered impact**; it does not mean the remaining checks or artifacts are safe to reuse.

Deleted or archived memories and unconfirmed external owners are not treated as active evidence. Memories in other organizations or scopes are never queried to explain an omission. A derivative reference does not confirm actual wiki access or the receiving model's current context.

## 3. Utility of a single memory

`Ariadne eval memory-ablation` is an offline comparison over runs that were already recorded. The baseline lacks the target memory; the selected condition adds that memory with a fixed content hash. Every other memory, protective instruction and setting must be identical. A mandatory memory cannot be the excluded target.

```sh
node bin/Ariadne.mjs eval memory-ablation --file evaluation/memory-ablation-example.json
```

The `eval compare` v1 contract is unchanged. A separate envelope checks the organization and scope, the target memory, each condition's selection and hash, and the planned cases, identities and attempt limits, then reuses the existing comparator. A condition hash identifies the shared configuration together with the memory selection; it is not just a code commit.

Planned cases missing from both sides are reported as missing. Cancellation or early stop does not force a retry; it leaves the comparison insufficient. All failure and retry usage is kept, and unmeasured cost never becomes 0. The cost of building, verifying and maintaining the memory is added once for the whole experiment and never split arbitrarily across conditions.

Plans and runs are reported data. A hash does not authenticate preregistration, model execution or check results. There is no automatic promotion or popularity score. The input format is in the [evaluation README](../evaluation/README.md).

## Storage, archive, recovery and compatibility

Migration `016_memory_revalidation.sql` adds an optional JSONB field to canonical memories and the archive. Existing rows stay without revalidation data. Full database dump backups include the field, and archive-and-restore flows keep it.

Compaction recovery assigns new memory IDs. Past descriptions and observations are preserved, but old bindings are not automatically treated as valid for the new ID. Old IDs referenced by other memories stay unresolved for a person to review. Impact queries cover canonical and soft-archived records; physically moved archive snapshots are not traversed.

When deploying, apply the migration before starting the new code. When rolling back, do not drop the new field right away. Older archive and restore writers can lose the new data, so never run writers of mixed versions together.

## Verification scope

| Case | Expected result | Layer |
| --- | --- | --- |
| MR1 store and read a recheck description | Content binding, reported observations and unconfirmed source currency | Domain, HTTP/MCP, PG |
| MR2 concurrent metadata-only edits | Overwrite with a stale recordDigest is rejected | PG |
| MR3 body edit through an existing call | Old metadata kept, binding mismatch reported | PG, context |
| MR4 direct, transitive and cyclic impact | Only registered impact in the same scope; cycles terminate | Domain, PG |
| MR5 other organization, missing data, truncation | Unresolved or wider-review flags without leaking information | API, PG |
| MR6 archive and restore | Data kept, new-ID binding mismatch, old dependency IDs unresolved | PG |
| MR7 malicious, secret or oversized metadata | Rejected at the boundary and never executed | Input, output |
| MR8 comparison differing in one memory | Conditions, tasks and hashes cross-checked; excluding a mandatory memory is rejected | Unit, CLI |
| MR9 missing runs, regressions, unmeasured cost | Insufficient stays insufficient; total cost counted once | Unit, CLI |

MR1, MR3, MR4, MR5 and MR7 are covered by the [revalidation domain and transport tests](../packages/memory/tests/revalidation/); MR2, MR3, MR5 and MR6 by the [PostgreSQL repository tests](../packages/memory/tests/store/memory-repository.test.ts). HTTP and MCP wiring is covered by the [HTTP server tests](../packages/memory/tests/app/server.test.ts) and the [MCP server tests](../packages/memory/tests/mcp/server.test.ts); MR8 and MR9 by the [memory comparison tests](../tests/memory-ablation.test.mjs) and the [product CLI tests](../tests/product-cli.test.mjs). The PostgreSQL tests run only where a real database is available. No real model utility experiment has been run.
