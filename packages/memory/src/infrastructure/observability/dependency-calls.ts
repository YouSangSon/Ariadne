import type { EmbeddingProvider } from "../../application/ports/embedding-provider.js";
import type { VectorIndex } from "../../application/ports/vector-index.js";
import type { PgPool, PgQueryable, PgQueryRow } from "../postgres/connection.js";

export type DependencyCall = {
  dependency: "postgres" | "vector" | "embedding";
  outcome: "ok" | "error";
  durationSeconds: number;
};

type Observe = (call: DependencyCall) => void;

async function timed<T>(observe: Observe, dependency: DependencyCall["dependency"], call: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  let outcome: DependencyCall["outcome"] = "error";
  try {
    const result = await call();
    outcome = "ok";
    return result;
  } finally {
    observe({ dependency, outcome, durationSeconds: (performance.now() - startedAt) / 1000 });
  }
}

/** Reports every statement, also those of the connections that a write holds. */
export function timePool(pool: PgPool, observe: Observe): PgPool {
  const query = (target: PgQueryable) => <TRow extends PgQueryRow = PgQueryRow>(text: string, values?: readonly unknown[]) =>
    timed(observe, "postgres", () => target.query<TRow>(text, values));
  return {
    query: query(pool),
    end: () => pool.end(),
    async connect() {
      const client = await pool.connect();
      return {
        query: query(client),
        release: (error) => client.release(error),
        on: (event, listener) => client.on?.(event, listener),
        removeListener: (event, listener) => client.removeListener?.(event, listener),
        assertUsable: () => client.assertUsable?.(),
      };
    },
  };
}

export function timeVectorIndex(index: VectorIndex, observe: Observe): VectorIndex {
  const vector = <T>(call: () => Promise<T>) => timed(observe, "vector", call);
  return {
    ensureCollection: (...args) => vector(() => index.ensureCollection(...args)),
    upsert: (...args) => vector(() => index.upsert(...args)),
    query: (...args) => vector(() => index.query(...args)),
    delete: (...args) => vector(() => index.delete(...args)),
    deleteByRecordIds: (...args) => vector(() => index.deleteByRecordIds(...args)),
  };
}

export function timeEmbeddings(provider: EmbeddingProvider, observe: Observe): EmbeddingProvider {
  return {
    embed: (text) => timed(observe, "embedding", () => provider.embed(text)),
    embedBatch: (inputs) => timed(observe, "embedding", () => provider.embedBatch(inputs)),
    ...(provider.getChunkingTokenizer && { getChunkingTokenizer: () => provider.getChunkingTokenizer!() }),
  };
}
