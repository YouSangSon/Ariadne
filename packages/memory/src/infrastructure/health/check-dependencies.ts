// Lightweight dependency health probes. Each probe is independent and
// returns its own pass/fail so callers can surface a structured report.
// Valid probe failures are encoded in the result rather than thrown.

export type DependencyStatus = "ok" | "fail";

export type DependencyCheck = {
  name: string;
  status: DependencyStatus;
  message?: string;
  durationMs: number;
};

export type DependencyReport = {
  /** `degraded`: requests are answered, without what the failed dependency adds. */
  status: DependencyStatus | "degraded";
  checks: DependencyCheck[];
};

export type DependencyProbes = {
  postgres?: () => Promise<void>;
  qdrant?: () => Promise<void>;
  openai?: () => Promise<void>;
  schema?: () => Promise<void>;
};

type DependencyProbeName = keyof DependencyProbes;

type PostgresProbePool = {
  query: (sql: string) => Promise<unknown>;
};

type QdrantProbeInput = {
  url: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

type OpenAiProbeInput = {
  apiKey: string;
  /** The value of OPENAI_BASE_URL, which the embedding client uses too. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const KNOWN_DEPENDENCY_PROBES = new Set<DependencyProbeName>([
  "postgres",
  "qdrant",
  "openai",
  "schema",
]);

// Kubernetes stops waiting for a probe after 1 second unless it is told otherwise.
const PROBE_TIMEOUT_MS = 800;

export async function checkDependencies(
  probes: DependencyProbes,
): Promise<DependencyReport> {
  assertDependencyProbes(probes);

  const checks: DependencyCheck[] = [];

  await Promise.all(
    Object.entries(probes).map(async ([name, probe]) => {
      if (!probe) {
        return;
      }
      checks.push(await runProbe(name, probe));
    }),
  );

  // Sort for stable output across runs.
  checks.sort((a, b) => a.name.localeCompare(b.name));

  // Without Qdrant or OpenAI, memories are still saved and searched as text.
  const failed = checks.filter((check) => check.status === "fail");
  const status = failed.length === 0
    ? "ok"
    : failed.some(({ name }) => name === "postgres" || name === "schema") ? "fail" : "degraded";

  return { status, checks };
}

async function runProbe(
  name: string,
  probe: () => Promise<void>,
): Promise<DependencyCheck> {
  const start = process.hrtime.bigint();
  try {
    await probe();
    return { name, status: "ok", durationMs: elapsedMs(start) };
  } catch (error: unknown) {
    return {
      name,
      status: "fail",
      message: error instanceof Error ? error.message : String(error),
      durationMs: elapsedMs(start),
    };
  }
}

function elapsedMs(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1_000_000;
}

// Convenience builders that wrap a runtime client into a probe. Kept simple:
// each one issues a single tiny request that should succeed when the service
// is reachable and authenticated.

export function buildPostgresProbe(
  pool: PostgresProbePool,
  timeoutMs = PROBE_TIMEOUT_MS,
): () => Promise<void> {
  assertPostgresProbePool(pool);

  return () => answerWithin("postgres", timeoutMs, () => pool.query("SELECT 1"));
}

/** `open` opens the database for tool calls, which migrates an older schema and refuses a newer one. */
export function buildSchemaProbe(
  open: () => Promise<unknown>,
  timeoutMs = PROBE_TIMEOUT_MS,
): () => Promise<void> {
  return () => answerWithin("schema", timeoutMs, open);
}

async function answerWithin(name: string, timeoutMs: number, ask: () => Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} did not answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([ask(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function buildQdrantProbe(input: QdrantProbeInput): () => Promise<void> {
  assertQdrantProbeInput(input);

  return async () => {
    const f = input.fetch ?? fetch;
    const controller = new AbortController();
    const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await f(`${input.url.replace(/\/$/, "")}/healthz`, {
        method: "GET",
        headers: { "api-key": input.apiKey },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`qdrant /healthz returned ${response.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

// OpenAI probe is opt-in: a real embedding call costs quota. Default uses a
// lightweight `models` GET which is free. Caller can swap in a stricter
// embedding test if needed.
export function buildOpenAiProbe(input: OpenAiProbeInput): () => Promise<void> {
  assertOpenAiProbeInput(input);
  const baseUrl = (input.baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/$/, "");

  return async () => {
    const f = input.fetch ?? fetch;
    const controller = new AbortController();
    const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await f(`${baseUrl}/models`, {
        method: "GET",
        headers: { authorization: `Bearer ${input.apiKey}` },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`openai /models returned ${response.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

function assertDependencyProbes(
  value: unknown,
): asserts value is DependencyProbes {
  const candidate = assertObject(value, "dependency probes");

  for (const [name, probe] of Object.entries(candidate)) {
    if (!isKnownDependencyProbeName(name)) {
      throw new Error(`dependency probe "${name}" is not supported`);
    }
    if (probe !== undefined && typeof probe !== "function") {
      throw new Error(`dependencyProbes.${name} must be a function`);
    }
  }
}

function isKnownDependencyProbeName(name: string): name is DependencyProbeName {
  return KNOWN_DEPENDENCY_PROBES.has(name as DependencyProbeName);
}

function assertPostgresProbePool(
  value: unknown,
): asserts value is PostgresProbePool {
  const candidate = assertObject(value, "postgres probe pool");
  assertFunction(candidate.query, "postgres probe pool.query");
}

function assertQdrantProbeInput(
  value: unknown,
): asserts value is QdrantProbeInput {
  const candidate = assertObject(value, "qdrant probe input");
  assertNonBlankString(candidate.url, "qdrant probe input.url");
  assertNonBlankString(candidate.apiKey, "qdrant probe input.apiKey");
  assertOptionalFunction(candidate.fetch, "qdrant probe input.fetch");
  assertOptionalPositiveFiniteNumber(
    candidate.timeoutMs,
    "qdrant probe input.timeoutMs",
  );
}

function assertOpenAiProbeInput(
  value: unknown,
): asserts value is OpenAiProbeInput {
  const candidate = assertObject(value, "openai probe input");
  assertNonBlankString(candidate.apiKey, "openai probe input.apiKey");
  assertOptionalFunction(candidate.fetch, "openai probe input.fetch");
  assertOptionalPositiveFiniteNumber(
    candidate.timeoutMs,
    "openai probe input.timeoutMs",
  );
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

function assertFunction(value: unknown, fieldName: string): void {
  if (typeof value !== "function") {
    throw new Error(`${fieldName} must be a function`);
  }
}

function assertOptionalFunction(value: unknown, fieldName: string): void {
  if (value === undefined) {
    return;
  }
  assertFunction(value, fieldName);
}

function assertNonBlankString(
  value: unknown,
  fieldName: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
}

function assertOptionalPositiveFiniteNumber(
  value: unknown,
  fieldName: string,
): asserts value is number | undefined {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive finite number`);
  }
}
