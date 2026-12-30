import path from "node:path";
import {
  DEFAULT_PG_POOL_OPTIONS,
  postgresTarget,
  type PgPoolOptions,
} from "../postgres/connection.js";

export type ResolveServiceConfigInput = {
  env?: NodeJS.ProcessEnv;
};

export type ServiceConfig = {
  host: string;
  port: number;
  databaseUrl: string;
  postgres: {
    pool: PgPoolOptions;
  };
  remoteCallTimeoutMs: number;
  vectorBackend: "qdrant" | "pgvector";
  qdrant: {
    url: string;
    apiKey: string;
    collectionName: string;
  };
  openai: {
    apiKey: string;
  };
  embedding: {
    provider: "openai" | "local" | "transformers";
    model: string;
    dimensions: number;
    version: "v1";
    chunkTargetTokens: 800;
    chunkOverlapTokens: 120;
  };
  backups: {
    directory: string;
    targetHost?: string;
    encryptionKeyFile?: string;
  };
};

export function resolveServiceConfig(
  input: ResolveServiceConfigInput = {},
): ServiceConfig {
  const env = input.env ?? process.env;
  const host = envString(env.HOST, "HOST") ?? "127.0.0.1";
  const port = parsePort(env.PORT);
  const databaseUrl = resolveDatabaseUrl(env);
  const postgresPool = { ...resolvePostgresPoolConfig(env), ...resolvePostgresTimeLimits(env) };

  const { vectorBackend, provider, dimensions } = resolveVectorSettings(env);

  const openAiApiKey =
    provider === "openai"
      ? requireEnv(env.OPENAI_API_KEY, "OPENAI_API_KEY")
      : envString(env.OPENAI_API_KEY, "OPENAI_API_KEY") ?? "";

  const model =
    provider === "openai"
      ? envOrDefault(
          env.OPENAI_EMBEDDING_MODEL,
          "OPENAI_EMBEDDING_MODEL",
          "text-embedding-3-small",
        )
      : provider === "transformers"
        ? envOrDefault(
            env.TRANSFORMERS_EMBEDDING_MODEL,
            "TRANSFORMERS_EMBEDDING_MODEL",
            "Xenova/all-MiniLM-L6-v2",
          )
        : envOrDefault(
            env.EMBEDDING_MODEL,
            "EMBEDDING_MODEL",
            "local-deterministic-v1",
          );
  const qdrantCollectionName = envOrDefault(
    env.QDRANT_COLLECTION_NAME,
    "QDRANT_COLLECTION_NAME",
    "memory_chunks_v1",
  );

  // Qdrant credentials are only required when qdrant is the active backend.
  const qdrant = vectorBackend === "qdrant"
    ? {
        url: requireEnv(env.QDRANT_URL, "QDRANT_URL"),
        apiKey: requireEnv(env.QDRANT_API_KEY, "QDRANT_API_KEY"),
        collectionName: qdrantCollectionName,
      }
    : {
        url: envString(env.QDRANT_URL, "QDRANT_URL") ?? "",
        apiKey: envString(env.QDRANT_API_KEY, "QDRANT_API_KEY") ?? "",
        collectionName: qdrantCollectionName,
      };
  const backupDirectory = envOrDefault(
    env.BACKUP_DIR,
    "BACKUP_DIR",
    path.join(process.cwd(), ".developer-memory-os", "backups"),
  );
  const backupTargetHost =
    env.BACKUP_TARGET_HOST === ""
      ? undefined
      : optionalEnv(env.BACKUP_TARGET_HOST, "BACKUP_TARGET_HOST");

  return {
    host,
    port,
    databaseUrl,
    remoteCallTimeoutMs: parseMillisecondsOption(env.REMOTE_CALL_TIMEOUT_MS, "REMOTE_CALL_TIMEOUT_MS", 10_000, 1, 600_000),
    postgres: {
      pool: postgresPool,
    },
    vectorBackend,
    qdrant,
    openai: {
      apiKey: openAiApiKey,
    },
    embedding: {
      provider,
      model,
      dimensions,
      version: "v1",
      chunkTargetTokens: 800,
      chunkOverlapTokens: 120,
    },
    backups: {
      directory: backupDirectory,
      targetHost: backupTargetHost,
      encryptionKeyFile: optionalEnv(
        env.BACKUP_ENCRYPTION_KEY_FILE,
        "BACKUP_ENCRYPTION_KEY_FILE",
      ),
    },
  };
}

// EMBEDDING_PROVIDER selects which embedding factory wires up.
//   "openai"       — historical default, requires OPENAI_API_KEY, paid.
//   "local"        — deterministic SHA-256 stub for dev/CI/air-gapped use;
//                    NOT semantically meaningful, plumbing tests only.
//   "transformers" — free local ONNX inference via the installed
//                    @huggingface/transformers package. Default model
//                    Xenova/all-MiniLM-L6-v2, 384-dim. First call downloads
//                    ~22MB to HF cache.
// VECTOR_BACKEND selects the vector-search adapter.
//   "qdrant"   — default; requires QDRANT_URL + QDRANT_API_KEY.
//   "pgvector" — Postgres-only deploy; reuses the existing PG pool.
export function resolveVectorSettings(
  env: NodeJS.ProcessEnv,
): Pick<ServiceConfig, "vectorBackend"> & Pick<ServiceConfig["embedding"], "provider" | "dimensions"> {
  const vectorBackendRaw = (
    envString(env.VECTOR_BACKEND, "VECTOR_BACKEND") ?? "qdrant"
  ).toLowerCase();
  if (vectorBackendRaw !== "qdrant" && vectorBackendRaw !== "pgvector") {
    throw new Error(
      `Unsupported VECTOR_BACKEND: ${vectorBackendRaw} (expected "qdrant" or "pgvector")`,
    );
  }
  const vectorBackend: "qdrant" | "pgvector" = vectorBackendRaw;

  const providerRaw = (
    envString(env.EMBEDDING_PROVIDER, "EMBEDDING_PROVIDER") ?? "transformers"
  ).toLowerCase();
  if (
    providerRaw !== "openai" &&
    providerRaw !== "local" &&
    providerRaw !== "transformers"
  ) {
    throw new Error(
      `Unsupported EMBEDDING_PROVIDER: ${providerRaw} (expected "openai", "local", or "transformers")`,
    );
  }
  const provider: "openai" | "local" | "transformers" = providerRaw;
  const dimensions = provider === "openai" ? 1536 : parsePositiveInt(env.EMBEDDING_DIMENSIONS, 384);
  return { vectorBackend, provider, dimensions };
}

/** One warning for each store on another machine that would get memories and its password without encryption. */
export function plainTextConnections(input: { databaseUrl: string; qdrantUrl?: string }): string[] {
  const warnings: string[] = [];
  const postgres = postgresTarget(input.databaseUrl);
  if (!postgres.encrypted && isRemoteHost(postgres.host)) {
    warnings.push(
      `The connection to PostgreSQL on ${postgres.host} is not encrypted. Add ?sslmode=verify-full to its URL, see docs/configuration.md#encrypted-connections.`,
    );
  }
  const qdrant = input.qdrantUrl ? new URL(input.qdrantUrl.trim()) : undefined;
  if (qdrant?.protocol === "http:" && isRemoteHost(qdrant.hostname)) {
    warnings.push(
      `The connection to Qdrant on ${qdrant.hostname} is not encrypted. Use an https URL, see docs/configuration.md#encrypted-connections.`,
    );
  }
  return warnings;
}

// A socket path, this machine, or a name without a dot, which only the network of the containers resolves.
function isRemoteHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (name.startsWith("/") || name === "::1" || /^127(?:\.\d+){3}$/.test(name)) return false;
  return name !== "host.docker.internal" && !name.endsWith(".localhost") && /[.:]/.test(name);
}

// Without the time limits below: migrations and reindex may run and wait for minutes.
export function resolvePostgresPoolConfig(
  env: NodeJS.ProcessEnv,
): PgPoolOptions {
  const candidate = assertObject(env, "postgres pool env");

  return {
    max: parsePositiveIntOption(
      candidate.PG_POOL_MAX,
      "PG_POOL_MAX",
      DEFAULT_PG_POOL_OPTIONS.max,
    ),
    idleTimeoutMillis: parsePositiveIntOption(
      candidate.PG_IDLE_TIMEOUT_MS,
      "PG_IDLE_TIMEOUT_MS",
      DEFAULT_PG_POOL_OPTIONS.idleTimeoutMillis,
    ),
    connectionTimeoutMillis: parsePositiveIntOption(
      candidate.PG_CONNECT_TIMEOUT_MS,
      "PG_CONNECT_TIMEOUT_MS",
      DEFAULT_PG_POOL_OPTIONS.connectionTimeoutMillis,
    ),
    keepAliveInitialDelayMillis: parseMillisecondsOption(
      candidate.PG_KEEPALIVE_DELAY_MS,
      "PG_KEEPALIVE_DELAY_MS",
      DEFAULT_PG_POOL_OPTIONS.keepAliveInitialDelayMillis,
    ),
  };
}

function resolvePostgresTimeLimits(env: NodeJS.ProcessEnv): Partial<PgPoolOptions> {
  const statementTimeoutMillis = parseMillisecondsOption(
    env.PG_STATEMENT_TIMEOUT_MS,
    "PG_STATEMENT_TIMEOUT_MS",
    30_000,
  );
  return {
    statementTimeoutMillis,
    lockTimeoutMillis: parseMillisecondsOption(env.PG_LOCK_TIMEOUT_MS, "PG_LOCK_TIMEOUT_MS", 10_000),
    idleInTransactionTimeoutMillis: parseMillisecondsOption(
      env.PG_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      "PG_IDLE_IN_TRANSACTION_TIMEOUT_MS",
      60_000,
    ),
    // Later than the statement limit: a statement that PostgreSQL cancels does not cost its connection.
    queryTimeoutMillis: parseMillisecondsOption(
      env.PG_QUERY_TIMEOUT_MS,
      "PG_QUERY_TIMEOUT_MS",
      (statementTimeoutMillis || 30_000) + 5_000,
    ),
  };
}

function envString(value: unknown, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`Invalid ${name}: expected string`);
  }
  return value;
}

function requireEnv(value: unknown, name: string): string {
  const raw = envString(value, name);
  if (!raw || raw.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return raw;
}

function envOrDefault(
  value: unknown,
  name: string,
  fallback: string,
): string {
  const raw = envString(value, name);
  if (raw === undefined) {
    return fallback;
  }
  if (raw.trim().length === 0) {
    throw new Error(`Invalid ${name}: expected non-empty string`);
  }
  return raw;
}

function optionalEnv(
  value: unknown,
  name: string,
): string | undefined {
  const raw = envString(value, name);
  if (raw === undefined) {
    return undefined;
  }
  if (raw.trim().length === 0) {
    throw new Error(`Invalid ${name}: expected non-empty string`);
  }
  return raw;
}

function parsePort(value: unknown): number {
  const raw = envString(value, "PORT") ?? "8787";
  let port: number;
  try {
    port = parsePlainDecimalPositiveInt(raw);
  } catch (_err: unknown) {
    throw new Error(`Invalid PORT: ${raw}`);
  }

  if (port > 65_535) {
    throw new Error(`Invalid PORT: ${raw}`);
  }

  return port;
}

function parsePositiveInt(
  value: unknown,
  fallback: number,
): number {
  const raw = envString(value, "EMBEDDING_DIMENSIONS");
  if (raw === undefined) {
    return fallback;
  }
  try {
    return parsePlainDecimalPositiveInt(raw);
  } catch (_err: unknown) {
    throw new Error(`expected positive integer, got "${raw}"`);
  }
}

function parsePositiveIntOption(
  value: unknown,
  name: string,
  fallback: number,
): number {
  const raw = envString(value, name);
  if (raw === undefined) {
    return fallback;
  }
  try {
    return parsePlainDecimalPositiveInt(raw);
  } catch (_err: unknown) {
    throw new Error(`Invalid ${name}: expected positive integer, got "${raw}"`);
  }
}

// 0 turns a PostgreSQL limit off. PostgreSQL settings and Node.js timers both end at 2147483647.
function parseMillisecondsOption(value: unknown, name: string, fallback: number, min = 0, max = 2_147_483_647): number {
  const raw = envString(value, name);
  if (raw === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new Error(`Invalid ${name}: expected a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return Number(raw);
}

function parsePlainDecimalPositiveInt(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error("expected plain decimal integer");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("expected positive safe integer");
  }
  return parsed;
}

function resolveDatabaseUrl(env: NodeJS.ProcessEnv): string {
  if (env.DATABASE_URL !== undefined) {
    return requireEnv(env.DATABASE_URL, "DATABASE_URL");
  }

  return `postgres://${requireEnv(env.POSTGRES_USER, "POSTGRES_USER")}:${requireEnv(env.POSTGRES_PASSWORD, "POSTGRES_PASSWORD")}@postgres:5432/${requireEnv(env.POSTGRES_DB, "POSTGRES_DB")}`;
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
