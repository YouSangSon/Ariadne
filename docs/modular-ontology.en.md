# Selectable modules and ontology

[한국어](modular-ontology.md)

Ariadne has one entrypoint and independent capability boundaries. Select only the dependencies a task needs; each module owns its data and rules. These boundaries serve coding as well as research, documentation and other agent tasks.

## Module selection

```sh
npm run setup -- --modules ontology
npm run verify -- --modules ontology
npm run setup -- --modules memory,ontology
npm run verify -- --modules memory,ontology
```

`setup`, `build`, `test` and `verify` accept `--modules name,name` or `--modules=name,name`. `core` is always included; omit the option for the complete product. Unknown, empty or duplicate names fail before any action runs. A selection applies to that invocation only; it is not an activation profile or an uninstaller. All source stays in the checkout, and only the selected memory and code dependencies are installed and built. No module changes global credentials.

| Boundary | Owns | Runtime requirements |
| --- | --- | --- |
| Core | Requirements, context budgets, shared file safety and launch coordination | Node.js |
| Memory | Durable memory, organization authorization, retrieval and its database schema | Its locked dependencies, PostgreSQL and a configured vector backend |
| Code | Code graph, impact analysis and local facts | Its locked dependencies and local SQLite data |
| Ontology | Authored vocabulary, explicit relations, provenance and review freshness | Node.js and explicitly selected local files |

Ontology runs without the memory or code package, and memory runs without ontology. Their source and storage formats are independent. `knowledge promote|index` is the separate wiki snapshot workflow; it never infers typed ontology relations from links.

## DDD and clean architecture

Domain-driven design (DDD) separates concepts with different rules and owners. Here memory, code and ontology are bounded contexts: a module never imports another context's internals or writes to its storage. The root launcher connects their public commands. The memory HTTP and MCP contracts and the code MCP contract stay with those packages; ontology adds no network API.

Within ontology, one versioned definition file is the aggregate. Term IDs are unique, relations must refer to terms in the same definition, and duplicate edges are invalid. Provenance is a source path plus a content hash. A review digest covers the complete definition and its observed sources. It records a local review, not authentication, approval authority or proof of factual correctness.

| Layer | Location | Allowed dependencies |
| --- | --- | --- |
| Domain | `modules/ontology/domain.mjs` | Pure vocabulary validation, lexical matching, review-state rules and shared secret-pattern detection |
| Application | `modules/ontology/application.mjs` | Domain rules and injected document-read, source-hash and hashing functions |
| File adapter | `modules/ontology/files.mjs` | Implements those functions with bounded local reads and SHA-256 |
| CLI composition | `modules/ontology/cli.mjs` | Parses arguments, connects the adapter to the application and scrubs output |

The domain and application never import filesystem, process, database or CLI code. Unit tests run the use cases through in-memory ports; integration tests use real temporary files. Another adapter can supply the same input contract without changing vocabulary rules, but it needs its own permission, failure and resource contracts.

The bounded file implementation lives in `core/infrastructure/project-files.mjs`; `lib/project-files.mjs` keeps the public entrypoint. Raw text is consumed only inside the ontology file adapter and is never exposed as a loop file tool. The full context boundaries and check scope are in the [architecture](architecture.en.md).

## Local ontology workflow

```sh
node bin/Ariadne.mjs ontology inspect --file modules/ontology/example.json
node bin/Ariadne.mjs ontology search --file modules/ontology/example.json --query memory --limit 5
```

From another directory, use the absolute launcher path. A relative `--file` resolves from the caller's directory; source paths resolve from the definition's directory. Put a project ontology at the project root to reference paths such as `docs/...`.

The [example definition](../modules/ontology/example.json) follows this format:

```json
{
  "schema_version": 1,
  "terms": [
    {
      "id": "memory",
      "name": "Memory",
      "description": "Reusable knowledge with its source and scope.",
      "synonyms": ["기억"],
      "sources": ["docs/memory.md"]
    }
  ],
  "relations": []
}
```

Leave out `reviewed_digest` until you review the definition, then add the 64-character lowercase digest returned by `inspect`. Each relation has `from`, `type`, `to` and `sources`. IDs and relation types use lowercase ASCII letters, digits, dots, underscores or hyphens, start with a letter or digit and are at most 64 characters. Names and synonyms may use any language. Unknown fields and invalid references fail instead of being ignored.

1. Write terms, synonyms, relations and their source paths. An empty source array is allowed but means an assertion without linked evidence.
2. Run `inspect`. Review the definition and the referenced source files yourself.
3. Only after that review, record the `digest` as `reviewed_digest`. Run `inspect` again; it reports `current` only while the same definition and source bytes remain.
4. Run `search` when assembling task context. Check `review_status`, `ambiguous` and truncation before using the results.

| Review status | Meaning at the time of the read |
| --- | --- |
| `unreviewed` | No digest was recorded |
| `current` | The recorded digest matches the observed definition and sources |
| `stale` | A definition or source change invalidated the recorded digest |

The digest covers a version, the validated definition without the recorded digest, and sorted source-path and hash pairs. JSON whitespace and object key order do not change it; array order and every source byte do. Every command rereads the named sources. There is no second canonical database, generated cache or stored ready flag. A missing or unreadable source fails the command. A definition cannot reference itself, including through a detected hardlink alias.

Search normalizes Unicode with NFKC and lowercase, then matches the complete query as a substring. Exact IDs, names and synonyms rank first, partial labels next and descriptions last; ties use ID order. When several terms share an exact label, the result is marked `ambiguous` even if the limit hides one of them. Search performs no embeddings, natural-language question answering, source-text extraction or transitive reasoning.

`--limit` defaults to 5 and accepts 1–20. It caps matching terms and incident relations separately; counts and truncation flags describe what was omitted. Relations may reference terms outside the matching list. Results include only the paths and hashes of referenced sources, never their bodies. A vocabulary match does not mean a question is answerable. No token savings or model-quality effect has been measured for this feature.

The definition and each UTF-8 source are limited to 1 MiB, with at most 32 unique sources, 1,000 terms and 5,000 relations. Each term has at most 10 synonyms; names and synonyms are limited to 200 characters, descriptions to 2,000 and queries to 256. These are character and row limits, not a tokenizer budget. The shared reader rejects path traversal, protected paths and symlinks. Secret-shaped structural IDs and paths are rejected; display text is scrubbed before JSON encoding. Work in a trusted, stable workspace: these reads are not an atomic multi-file snapshot or an OS sandbox against concurrent hostile writers.

## What was taken from NVIDIA auto-ontology

We reviewed [NVIDIA/auto-ontology](https://github.com/NVIDIA/auto-ontology). Ariadne independently implements a smaller local vocabulary workflow; NVIDIA source code, dependencies and services are not included.

| Upstream concept | Ariadne decision |
| --- | --- |
| Terms, synonyms and explicit relationships | Adopted as authored definitions with stable IDs and validated references |
| Human certification | Adapted to a digest bound to definitions and source bytes; no automatic certification |
| Answerability coverage | Keep lexical match counts and ambiguity; never present them as answerability |
| Schema ingestion, SQL attributes and SQL execution | Deferred: they need database authorization and execution contracts beyond this module |
| MCP and model-provider orchestration | Keep the existing Ariadne module contracts; add no service or provider configuration |
| Model interchange and export | Deferred until a contract exists that keeps provenance and review lossless |

Upstream can keep certification flags after a term's text changes (term updates in `auto_ontology/dal/terms.py`). Its coverage calculation counts retrieved entity matches (`auto_ontology/retrieval/entity_coverage/agents/coverage.py`). These two observations are why Ariadne binds review to a definition version and narrows its result claims. Any future import of upstream code must separately keep its license and notices.

## Design choices and verification

A persisted module profile and a Markdown compiler were considered. Both add installation-state recovery, parsing conventions and generated-state invalidation. Explicit selection and an authored JSON aggregate meet the current need with fewer states to keep consistent. Reviewing the whole definition at once is deliberately coarse: one change invalidates the review, in exchange for a clear rule. Per-assertion review can be added if real usage needs it.

The source-only gate (`node scripts/verify.mjs`) runs the core and ontology tests without memory or code dependencies. Selecting a package adds its gate; selecting code also adds the root code integration tests. The default `npm run verify` is the complete local product gate. PostgreSQL and pgvector, transformer and cross-module MCP checks run in dedicated CI jobs with disposable environments. Passing local source and package tests does not stand in for those integration results.

Selected behavior of the Node implementation is pinned by the [Node goldens](../contracts/ontology/node-v1/README.md) and the [file and CLI goldens](../contracts/ontology/files-cli-v1/README.md). The experimental Go executable also provides read-only `ontology inspect` and `ontology search`; see the [experimental Go and Rust runtimes](native-runtimes.en.md) for usage and scope.
