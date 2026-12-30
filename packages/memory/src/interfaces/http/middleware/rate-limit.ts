import type { ToolRegistry } from "../../../application/contracts/tools.js";
import { CallerError } from "../../../domain/errors.js";
// In-memory token-bucket rate limiter, keyed by bearer token (or "anonymous"
// when auth is disabled). Single-process only — for multi-instance deploys
// swap to Redis or a shared store. Process restart resets all buckets.
// Buckets idle for one full refill window are swept because a later request
// would see the same full bucket as a newly-created entry.
//
// Token bucket: each key starts with `capacity` tokens. Each request consumes
// 1 token, and each message of an MCP batch counts as a request. Tokens refill at `capacity / windowMs` per ms. When a bucket hits
// 0, requests are 429'd until enough refill.

export type RateLimiterOptions = {
  capacity: number; // bucket size (also burst allowance)
  windowMs: number; // time to fully refill from empty
  now?: () => number; // injection point for tests
};

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number; // 0 when allowed, > 0 when denied
};

export type RateLimiter = {
  /** Takes `cost` tokens at once, or none when the bucket holds fewer. */
  check(key: string, cost?: number): RateLimitDecision;
  bucketCount?(): number;
};

type BucketState = {
  tokens: number;
  lastRefillMs: number;
};

export function createTokenBucketLimiter(
  options: RateLimiterOptions,
): RateLimiter {
  assertRateLimiterOptions(options);

  if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) {
    throw new Error("rate-limit capacity must be a positive integer");
  }
  if (options.windowMs <= 0 || !Number.isFinite(options.windowMs)) {
    throw new Error("rate-limit windowMs must be a positive finite number");
  }

  const buckets = new Map<string, BucketState>();
  const now = options.now ?? (() => Date.now());
  const refillRatePerMs = options.capacity / options.windowMs;
  let nextSweepMs = 0;

  return {
    check(key: string, cost = 1): RateLimitDecision {
      if (typeof key !== "string") {
        throw new Error("rate-limit key must be a string");
      }

      const t = now();
      if (!Number.isFinite(t)) {
        throw new Error("rate-limit now must return a finite number");
      }

      if (t >= nextSweepMs) {
        sweepStaleBuckets(buckets, t, options.windowMs);
        nextSweepMs = t + options.windowMs;
      }

      const existing = buckets.get(key);
      const bucket = existing ?? {
        tokens: options.capacity,
        lastRefillMs: t,
      };

      const elapsed = Math.max(0, t - bucket.lastRefillMs);
      const refilled = Math.min(
        options.capacity,
        bucket.tokens + elapsed * refillRatePerMs,
      );

      if (refilled >= cost) {
        const next: BucketState = {
          tokens: refilled - cost,
          lastRefillMs: t,
        };
        buckets.set(key, next);
        return {
          allowed: true,
          remaining: Math.floor(next.tokens),
          retryAfterMs: 0,
        };
      }

      // Not enough tokens. Persist the refill progress and compute when there
      // will be enough.
      const next: BucketState = {
        tokens: refilled,
        lastRefillMs: t,
      };
      buckets.set(key, next);
      const tokensNeeded = cost - refilled;
      const retryAfterMs = Math.ceil(tokensNeeded / refillRatePerMs);
      return { allowed: false, remaining: 0, retryAfterMs };
    },

    bucketCount() {
      return buckets.size;
    },
  };
}

export function assertRateLimitDecision(
  value: unknown,
): asserts value is RateLimitDecision {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new Error("rate-limit decision must be an object");
  }

  const candidate = value as Record<string, unknown>;
  if (typeof candidate.allowed !== "boolean") {
    throw new Error("rate-limit decision.allowed must be a boolean");
  }
  if (
    typeof candidate.remaining !== "number" ||
    !Number.isSafeInteger(candidate.remaining) ||
    candidate.remaining < 0
  ) {
    throw new Error(
      "rate-limit decision.remaining must be a non-negative integer",
    );
  }
  if (
    typeof candidate.retryAfterMs !== "number" ||
    !Number.isFinite(candidate.retryAfterMs) ||
    candidate.retryAfterMs < 0
  ) {
    throw new Error(
      "rate-limit decision.retryAfterMs must be a finite non-negative number",
    );
  }
}

function sweepStaleBuckets(
  buckets: Map<string, BucketState>,
  nowMs: number,
  windowMs: number,
): void {
  const staleAtOrBeforeMs = nowMs - windowMs;
  for (const [key, bucket] of buckets) {
    if (bucket.lastRefillMs <= staleAtOrBeforeMs) {
      buckets.delete(key);
    }
  }
}

function assertRateLimiterOptions(
  options: unknown,
): asserts options is RateLimiterOptions {
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new Error("rate-limit options must be an object");
  }

  const candidate = options as Record<string, unknown>;
  if (candidate.now !== undefined && typeof candidate.now !== "function") {
    throw new Error("rate-limit now must be a function when provided");
  }
}

// Reads per-minute rate from env. Returns null when unset (= no rate limiting).
export function loadRateLimitFromEnv(
  env: NodeJS.ProcessEnv,
): RateLimiterOptions | null {
  const raw = env.RATE_LIMIT_PER_MINUTE;
  if (!raw) {
    return null;
  }
  return {
    capacity: parsePositiveInteger(raw, "RATE_LIMIT_PER_MINUTE"),
    windowMs: 60_000,
  };
}

const DEFAULT_MAX_TOOL_CALLS_IN_PROGRESS = 200;

/** How many tool calls of all callers together may run at once. */
export function loadMaxToolCallsInProgress(env: NodeJS.ProcessEnv): number {
  const raw = env.MAX_TOOL_CALLS_IN_PROGRESS;
  return raw ? parsePositiveInteger(raw, "MAX_TOOL_CALLS_IN_PROGRESS") : DEFAULT_MAX_TOOL_CALLS_IN_PROGRESS;
}

/**
 * Counts work, not requests: a request without a token, or one that never finishes its body, takes no place,
 * and a tool that still runs after its client left keeps its place.
 */
export function limitToolCalls(
  registry: ToolRegistry,
  max: number,
  onRefused: (tool: string) => void,
): { registry: ToolRegistry; inProgress: () => number } {
  let running = 0;
  const limited = Object.fromEntries(
    Object.entries(registry).map(([tool, handler]) => [
      tool,
      async (input: unknown): Promise<unknown> => {
        if (running >= max) {
          onRefused(tool);
          throw new CallerError("the server is handling too many requests; try again", "busy");
        }
        running += 1;
        try {
          return await (handler as (input: unknown) => Promise<unknown>)(input);
        } finally {
          running -= 1;
        }
      },
    ]),
  ) as unknown as ToolRegistry;
  return { registry: limited, inProgress: () => running };
}

function parsePositiveInteger(raw: string, name: string): number {
  const normalized = raw.trim();
  const value = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}
