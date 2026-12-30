import type { PgQueryable } from "./connection.js";

export type BackgroundQueue = "ingest" | "compaction";
export type BackgroundQueueState = "pending" | "due" | "failed";

export type BackgroundQueueRows = {
  queue: BackgroundQueue;
  state: BackgroundQueueState;
  count: number;
  /** For due rows: how long the first of them has been waiting for a sweep. */
  oldestSeconds?: number;
};

export type BackgroundQueueBacklogSnapshot = {
  collectSuccess: boolean;
  rows: BackgroundQueueRows[];
};

export type BackgroundQueueMetricsCollector = {
  collect(now?: Date): Promise<BackgroundQueueBacklogSnapshot>;
};

type CountRow = {
  count: string | number | null;
  oldest_seconds?: string | number | null;
};

type QueueCounts = {
  pending: number;
  due: number;
  oldestDueSeconds?: number;
  failed: number;
};

export function createBackgroundQueueMetricsCollector(
  pool: PgQueryable,
): BackgroundQueueMetricsCollector {
  return {
    async collect(now = new Date()) {
      assertValidDate(now, "now");

      const collectedAt = now.toISOString();
      const [ingest, compaction] = await Promise.all([
        collectIngestBacklog(pool, collectedAt),
        collectCompactionBacklog(pool, collectedAt),
      ]);

      return {
        collectSuccess: true,
        rows: [
          ...mapQueueCounts("ingest", ingest),
          ...mapQueueCounts("compaction", compaction),
        ],
      };
    },
  };
}

async function collectIngestBacklog(
  pool: PgQueryable,
  nowIso: string,
): Promise<QueueCounts> {
  const [pending, due, failed] = await Promise.all([
    countRows(
      pool,
      `
        SELECT COUNT(*) AS count
        FROM ingest_jobs
        WHERE qdrant_status = 'pending'
      `,
    ),
    dueRows(
      pool,
      `
        SELECT COUNT(*) AS count,
          EXTRACT(EPOCH FROM $1::timestamptz - MIN(qdrant_next_retry_at)) AS oldest_seconds
        FROM ingest_jobs
        WHERE qdrant_status = 'pending'
          AND qdrant_next_retry_at IS NOT NULL
          AND qdrant_next_retry_at <= $1
      `,
      [nowIso],
    ),
    countRows(
      pool,
      `
        SELECT COUNT(*) AS count
        FROM ingest_jobs
        WHERE qdrant_status = 'failed'
      `,
    ),
  ]);

  return { pending, ...due, failed };
}

async function collectCompactionBacklog(
  pool: PgQueryable,
  nowIso: string,
): Promise<QueueCounts> {
  const [pending, due, failed] = await Promise.all([
    countRows(
      pool,
      `
        SELECT COUNT(*) AS count
        FROM memory_archive
        WHERE qdrant_status = 'pending'
          AND array_length(qdrant_point_ids, 1) > 0
      `,
    ),
    dueRows(
      pool,
      `
        SELECT COUNT(*) AS count,
          EXTRACT(EPOCH FROM $1::timestamptz - MIN(qdrant_next_retry_at)) AS oldest_seconds
        FROM memory_archive
        WHERE qdrant_status = 'pending'
          AND qdrant_next_retry_at IS NOT NULL
          AND qdrant_next_retry_at <= $1
          AND archived_at < $1::timestamptz - INTERVAL '60 seconds'
          AND array_length(qdrant_point_ids, 1) > 0
      `,
      [nowIso],
    ),
    countRows(
      pool,
      `
        SELECT COUNT(*) AS count
        FROM memory_archive
        WHERE qdrant_status = 'failed'
          AND array_length(qdrant_point_ids, 1) > 0
      `,
    ),
  ]);

  return { pending, ...due, failed };
}

function mapQueueCounts(
  queue: BackgroundQueue,
  row: QueueCounts,
): BackgroundQueueRows[] {
  return [
    { queue, state: "pending", count: toNonNegativeInteger(row.pending) },
    { queue, state: "due", count: toNonNegativeInteger(row.due), oldestSeconds: row.oldestDueSeconds },
    { queue, state: "failed", count: toNonNegativeInteger(row.failed) },
  ];
}

async function dueRows(
  pool: PgQueryable,
  sql: string,
  values: readonly unknown[],
): Promise<Pick<QueueCounts, "due" | "oldestDueSeconds">> {
  const row = (await pool.query<CountRow>(sql, values)).rows[0];
  return {
    due: toNonNegativeInteger(row?.count ?? 0),
    // Without a due row the minimum is null.
    ...(row?.oldest_seconds == null ? {} : { oldestDueSeconds: Number(row.oldest_seconds) }),
  };
}

async function countRows(
  pool: PgQueryable,
  sql: string,
  values: readonly unknown[] = [],
): Promise<number> {
  const result = await pool.query<CountRow>(sql, values);
  return toNonNegativeInteger(result.rows[0]?.count ?? 0);
}

function toNonNegativeInteger(value: unknown): number {
  if (value === null) {
    return 0;
  }

  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error(
      "background queue count must be a non-negative safe integer",
    );
  }
  if (typeof value === "string" && !/^[0-9]+$/.test(value)) {
    throw new Error(
      "background queue count must be a non-negative safe integer",
    );
  }
  const numberValue = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(numberValue) || numberValue < 0) {
    throw new Error(
      "background queue count must be a non-negative safe integer",
    );
  }
  return numberValue;
}

function assertValidDate(
  value: unknown,
  fieldName: string,
): asserts value is Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error(`${fieldName} must be a valid Date`);
  }
}
