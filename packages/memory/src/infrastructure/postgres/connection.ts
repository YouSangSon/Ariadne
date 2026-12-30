import { createRequire } from "node:module";
import type { Socket } from "node:net";

import { rootLogger } from "../observability/logger.js";

const require = createRequire(import.meta.url);

export type PgQueryRow = Record<string, unknown>;

export type PgQueryResult<TRow extends PgQueryRow = PgQueryRow> = {
  rows: TRow[];
};

export type PgQueryable = {
  query<TRow extends PgQueryRow = PgQueryRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResult<TRow>>;
};

export type PgPoolClient = PgQueryable & {
  release(error?: Error | boolean): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: "error", listener: (error: Error) => void): unknown;
  assertUsable?(): void;
};

export type PgPool = PgQueryable & {
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
};

type NodePostgresClient = Required<PgPoolClient> & {
  readyForQuery: boolean;
  connection: { stream: Socket };
};

type PgPoolConstructor = new (config: {
  connectionString: string;
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  keepAlive: boolean;
  keepAliveInitialDelayMillis?: number;
  statement_timeout?: number;
  lock_timeout?: number;
  idle_in_transaction_session_timeout?: number;
}) => PgPool & {
  on(event: "connect", listener: (client: NodePostgresClient) => void): unknown;
  on(event: "error", listener: () => void): unknown;
};

const { Pool: NodePostgresPool, Client: NodePostgresClientClass } = require("pg") as {
  Pool: PgPoolConstructor;
  Client: new (config: { connectionString: string }) => { host: string; ssl: unknown };
};

export type PgPoolOptions = {
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  // 0 turns each of these off. A limit without a value is off too.
  keepAliveInitialDelayMillis?: number;
  statementTimeoutMillis?: number;
  lockTimeoutMillis?: number;
  idleInTransactionTimeoutMillis?: number;
  queryTimeoutMillis?: number;
};

export type CreatePgPoolInput = {
  connectionString: string;
} & Partial<PgPoolOptions>;

export const DEFAULT_PG_POOL_OPTIONS = {
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  keepAliveInitialDelayMillis: 30_000,
} satisfies PgPoolOptions;

export function createPgPool(input: CreatePgPoolInput): PgPool {
  assertCreatePgPoolInput(input);
  const options = resolvePgPoolOptions(input);
  const { queryTimeoutMillis } = input;

  const pool = new NodePostgresPool({
    connectionString: input.connectionString.trim(),
    ...options,
    keepAlive: Boolean(options.keepAliveInitialDelayMillis),
    // Startup parameters: behind a pooler a SET would stay on a connection that other clients use next.
    statement_timeout: input.statementTimeoutMillis,
    lock_timeout: input.lockTimeoutMillis,
    idle_in_transaction_session_timeout: input.idleInTransactionTimeoutMillis,
  });
  // An "error" event without a listener ends the process. The pool listens only while a client is idle.
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      rootLogger.warn({ event: "postgres.connection_lost", err }, "PostgreSQL connection lost");
    });
    if (!queryTimeoutMillis) return;
    // After a silent network cut nothing answers, not even a cancel request. Without its connection
    // the query fails, a rollback behind it fails too, and the pool drops the client on release.
    const { stream } = client.connection;
    stream.setTimeout(queryTimeoutMillis);
    stream.on("timeout", () => {
      if (!client.readyForQuery) {
        stream.destroy(new Error(`PostgreSQL did not answer within ${queryTimeoutMillis} ms`));
      }
    });
  });
  pool.on("error", () => {});
  return pool;
}

/** Where a connection string leads, as the driver reads it. Opens no connection. */
export function postgresTarget(connectionString: string): { host: string; encrypted: boolean } {
  const { host, ssl } = new NodePostgresClientClass({ connectionString: connectionString.trim() });
  return { host, encrypted: Boolean(ssl) };
}

const INSUFFICIENT_PRIVILEGE = "42501";

/** Only the owner of the tables may change the schema, so the error of any other user names the command that does. */
export function explainMissingSchemaRights(error: unknown): unknown {
  if ((error as { code?: unknown } | null)?.code !== INSUFFICIENT_PRIVILEGE) return error;
  return new Error(
    `This database user may not prepare the schema that this build needs (${(error as Error).message}). ` +
      "Nothing was changed. Run `Ariadne memory migrate` (`npm run db:migrate`) with MIGRATION_DATABASE_URL set to the " +
      "user that owns the tables, check the rights in docs/security.md#database-user, and start again.",
    { cause: error },
  );
}

function assertCreatePgPoolInput(
  value: unknown,
): asserts value is CreatePgPoolInput {
  const candidate = assertObject(value, "pg pool input");
  assertNonBlankText(candidate.connectionString, "connectionString");
  assertOptionalPositiveSafeInteger(candidate.max, "max");
  assertOptionalPositiveSafeInteger(
    candidate.idleTimeoutMillis,
    "idleTimeoutMillis",
  );
  assertOptionalPositiveSafeInteger(
    candidate.connectionTimeoutMillis,
    "connectionTimeoutMillis",
  );
}

function resolvePgPoolOptions(input: CreatePgPoolInput): PgPoolOptions {
  return {
    max: input.max ?? DEFAULT_PG_POOL_OPTIONS.max,
    idleTimeoutMillis:
      input.idleTimeoutMillis ?? DEFAULT_PG_POOL_OPTIONS.idleTimeoutMillis,
    connectionTimeoutMillis:
      input.connectionTimeoutMillis ??
      DEFAULT_PG_POOL_OPTIONS.connectionTimeoutMillis,
    keepAliveInitialDelayMillis:
      input.keepAliveInitialDelayMillis ??
      DEFAULT_PG_POOL_OPTIONS.keepAliveInitialDelayMillis,
  };
}

function assertObject(
  value: unknown,
  fieldName: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertNonBlankText(
  value: unknown,
  fieldName: string,
): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
}

function assertOptionalPositiveSafeInteger(
  value: unknown,
  fieldName: string,
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive safe integer`);
  }
}
