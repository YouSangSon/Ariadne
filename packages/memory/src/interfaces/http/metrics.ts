import type { ToolMetrics } from "../../application/ports/tool-runtime.js";
import type {
  SweeperRowOutcome,
  SweeperTickObservation,
  SweeperTickStatus,
  SweeperWorker,
} from "../../application/ports/sweeper-metrics.js";
import type {
  DependencyReport,
  DependencyStatus,
} from "../../infrastructure/health/check-dependencies.js";
import type { DependencyCall } from "../../infrastructure/observability/dependency-calls.js";
import type {
  BackgroundQueue,
  BackgroundQueueBacklogSnapshot,
  BackgroundQueueState,
} from "../../infrastructure/postgres/background-queue-metrics.js";

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4";

export type HttpRequestObservation = {
  method: string | undefined;
  route: string;
  statusCode: number;
  durationSeconds: number;
};

export type MetricsRegistry = ToolMetrics & {
  observeHttpRequest(observation: HttpRequestObservation): void;
  observeDependencyCall(call: DependencyCall): void;
  observeSweeperTick(observation: SweeperTickObservation): void;
  setDependencyReport(report: DependencyReport): void;
  render(backlog?: BackgroundQueueBacklogSnapshot, toolCallsInProgress?: number): string;
};

type Histogram = {
  count: number;
  durationSecondsSum: number;
  /** Observations up to each limit, cumulative. */
  buckets: number[];
};

type HttpMetricSample = Histogram & {
  method: string;
  route: string;
  status: string;
};

type DependencyCallSample = Histogram & Pick<DependencyCall, "dependency" | "outcome">;

// The limits that OpenTelemetry recommends for http.server.request.duration and db.client.operation.duration.
const REQUEST_LIMITS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
const DEPENDENCY_LIMITS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10];

type SweeperTickSample = {
  worker: string;
  status: string;
  count: number;
  durationSecondsSum: number;
};

type SweeperRowSample = {
  worker: string;
  outcome: string;
  count: number;
};

type BackgroundQueueSample = {
  queue: BackgroundQueue;
  state: BackgroundQueueState;
  count: number;
};

const KNOWN_METHODS = new Set([
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
]);

const KNOWN_SWEEPER_ROW_OUTCOMES = new Set<SweeperRowOutcome>([
  "scanned",
  "cleaned",
  "completed",
  "retried",
  "failed",
]);

const KNOWN_SWEEPER_WORKERS = new Set<SweeperWorker>([
  "compaction",
  "ingest",
]);

const KNOWN_SWEEPER_TICK_STATUSES = new Set<SweeperTickStatus>([
  "success",
  "error",
]);

const KNOWN_BACKGROUND_QUEUES = new Set<BackgroundQueue>([
  "ingest",
  "compaction",
]);

const KNOWN_BACKGROUND_QUEUE_STATES = new Set<BackgroundQueueState>([
  "pending",
  "due",
  "failed",
]);

export function createMetricsRegistry(): MetricsRegistry {
  const httpSamples = new Map<string, HttpMetricSample>();
  const dependencyCalls = new Map<string, DependencyCallSample>();
  const sweeperTickSamples = new Map<string, SweeperTickSample>();
  const sweeperRowSamples = new Map<string, SweeperRowSample>();
  const toolCalls = new Map<string, { tool: string; outcome: string; count: number }>();
  let auditWriteFailures = 0;
  let latestDependencyReport: DependencyReport | null = null;

  return {
    observeToolCall(tool, outcome) {
      const key = `${tool}\u0000${outcome}`;
      const sample = toolCalls.get(key) ?? { tool, outcome, count: 0 };
      sample.count += 1;
      toolCalls.set(key, sample);
    },

    observeAuditWriteFailure() {
      auditWriteFailures += 1;
    },

    observeHttpRequest(observation) {
      assertHttpRequestObservation(observation);
      const method = normalizeHttpMethod(observation.method);
      const status = String(observation.statusCode);
      const key = buildHttpSampleKey(method, observation.route, status);
      const { route, durationSeconds } = observation;
      const sample = httpSamples.get(key) ??
        { method, route, status, ...emptyHistogram(REQUEST_LIMITS) };
      addToHistogram(sample, REQUEST_LIMITS, durationSeconds);
      httpSamples.set(key, sample);
    },

    observeDependencyCall({ dependency, outcome, durationSeconds }) {
      const key = `${dependency}\u0000${outcome}`;
      const sample = dependencyCalls.get(key) ?? { dependency, outcome, ...emptyHistogram(DEPENDENCY_LIMITS) };
      addToHistogram(sample, DEPENDENCY_LIMITS, durationSeconds);
      dependencyCalls.set(key, sample);
    },

    observeSweeperTick(observation) {
      assertSweeperTickObservation(observation);
      const key = buildSweeperTickSampleKey(
        observation.worker,
        observation.status,
      );
      const { durationSeconds } = observation;
      const existing = sweeperTickSamples.get(key);

      if (existing) {
        existing.count += 1;
        existing.durationSecondsSum += durationSeconds;
      } else {
        sweeperTickSamples.set(key, {
          worker: observation.worker,
          status: observation.status,
          count: 1,
          durationSecondsSum: durationSeconds,
        });
      }

      for (const [outcome, count] of Object.entries(observation.counts ?? {})) {
        observeSweeperRows(
          sweeperRowSamples,
          observation.worker,
          outcome,
          count,
        );
      }
    },

    setDependencyReport(report) {
      assertDependencyReport(report);
      latestDependencyReport = report;
    },

    render(backlog, toolCallsInProgress) {
      assertOptionalBackgroundQueueBacklog(backlog);
      return renderMetrics({
        toolCalls: [...toolCalls.values()],
        auditWriteFailures,
        toolCallsInProgress,
        httpSamples: [...httpSamples.values()],
        dependencyCalls: [...dependencyCalls.values()],
        sweeperTickSamples: [...sweeperTickSamples.values()],
        sweeperRowSamples: [...sweeperRowSamples.values()],
        backgroundQueueBacklog: backlog,
        dependencyReport: latestDependencyReport,
      });
    },
  };
}

export function normalizeHttpMethod(method: string | undefined): string {
  if (method !== undefined && typeof method !== "string") {
    throw new Error("method must be a string when provided");
  }

  const upper = method?.toUpperCase() ?? "UNKNOWN";
  return KNOWN_METHODS.has(upper) ? upper : "OTHER";
}

function buildHttpSampleKey(
  method: string,
  route: string,
  status: string,
): string {
  return `${method}\u0000${route}\u0000${status}`;
}

function renderMetrics(input: {
  toolCalls: { tool: string; outcome: string; count: number }[];
  auditWriteFailures: number;
  toolCallsInProgress?: number;
  httpSamples: HttpMetricSample[];
  dependencyCalls: DependencyCallSample[];
  sweeperTickSamples: SweeperTickSample[];
  sweeperRowSamples: SweeperRowSample[];
  backgroundQueueBacklog?: BackgroundQueueBacklogSnapshot;
  dependencyReport: DependencyReport | null;
}): string {
  const lines = [
    "# HELP akasha_http_requests_total Total HTTP requests handled by Akasha.",
    "# TYPE akasha_http_requests_total counter",
  ];

  for (const sample of sortHttpSamples(input.httpSamples)) {
    const labels = renderLabels({
      method: sample.method,
      route: sample.route,
      status: sample.status,
    });
    lines.push(`akasha_http_requests_total${labels} ${sample.count}`);
  }

  lines.push(
    "# HELP akasha_http_request_duration_seconds HTTP request duration in seconds.",
    "# TYPE akasha_http_request_duration_seconds histogram",
  );

  for (const sample of sortHttpSamples(input.httpSamples)) {
    const { method, route, status } = sample;
    appendHistogram(lines, "akasha_http_request_duration_seconds", { method, route, status }, sample, REQUEST_LIMITS);
  }

  lines.push(
    "# HELP akasha_dependency_call_duration_seconds Duration of calls to PostgreSQL, the vector store and the embedding provider in seconds.",
    "# TYPE akasha_dependency_call_duration_seconds histogram",
  );
  for (const sample of input.dependencyCalls.sort((a, b) => `${a.dependency} ${a.outcome}`.localeCompare(`${b.dependency} ${b.outcome}`))) {
    const { dependency, outcome } = sample;
    appendHistogram(lines, "akasha_dependency_call_duration_seconds", { dependency, outcome }, sample, DEPENDENCY_LIMITS);
  }

  if (input.toolCallsInProgress !== undefined) {
    lines.push(
      "# HELP akasha_tool_calls_in_progress Tool calls that count against MAX_TOOL_CALLS_IN_PROGRESS.",
      "# TYPE akasha_tool_calls_in_progress gauge",
      `akasha_tool_calls_in_progress ${input.toolCallsInProgress}`,
    );
  }

  lines.push(
    "# HELP akasha_tool_calls_total Tool calls by outcome.",
    "# TYPE akasha_tool_calls_total counter",
    ...input.toolCalls
      .map(({ tool, outcome, count }) => `akasha_tool_calls_total${renderLabels({ tool, outcome })} ${count}`)
      .sort(),
    "# HELP akasha_audit_write_failures_total Audit rows that could not be written.",
    "# TYPE akasha_audit_write_failures_total counter",
    `akasha_audit_write_failures_total ${input.auditWriteFailures}`,
  );

  appendSweeperMetrics(
    lines,
    input.sweeperTickSamples,
    input.sweeperRowSamples,
  );
  appendBackgroundQueueMetrics(lines, input.backgroundQueueBacklog);

  if (input.dependencyReport) {
    appendDependencyMetrics(lines, input.dependencyReport);
  }

  return `${lines.join("\n")}\n`;
}

function emptyHistogram(limits: readonly number[]): Histogram {
  return { count: 0, durationSecondsSum: 0, buckets: limits.map(() => 0) };
}

function addToHistogram(histogram: Histogram, limits: readonly number[], seconds: number): void {
  histogram.count += 1;
  histogram.durationSecondsSum += seconds;
  limits.forEach((limit, index) => {
    if (seconds <= limit) histogram.buckets[index]! += 1;
  });
}

function appendHistogram(
  lines: string[],
  name: string,
  names: Record<string, string>,
  histogram: Histogram,
  limits: readonly number[],
): void {
  [...limits, "+Inf"].forEach((limit, index) => {
    lines.push(`${name}_bucket${renderLabels({ ...names, le: String(limit) })} ${histogram.buckets[index] ?? histogram.count}`);
  });
  const labels = renderLabels(names);
  lines.push(`${name}_count${labels} ${histogram.count}`, `${name}_sum${labels} ${formatNumber(histogram.durationSecondsSum)}`);
}

function buildSweeperTickSampleKey(worker: string, status: string): string {
  return `${worker}\u0000${status}`;
}

function buildSweeperRowSampleKey(worker: string, outcome: string): string {
  return `${worker}\u0000${outcome}`;
}

function observeSweeperRows(
  samples: Map<string, SweeperRowSample>,
  worker: string,
  outcome: string,
  count: number,
): void {
  if (!isKnownSweeperRowOutcome(outcome)) {
    return;
  }

  const key = buildSweeperRowSampleKey(worker, outcome);
  const existing = samples.get(key);

  if (existing) {
    existing.count += count;
    return;
  }

  samples.set(key, {
    worker,
    outcome,
    count,
  });
}

function isKnownSweeperRowOutcome(outcome: string): outcome is SweeperRowOutcome {
  return KNOWN_SWEEPER_ROW_OUTCOMES.has(outcome as SweeperRowOutcome);
}

function isKnownSweeperWorker(worker: string): worker is SweeperWorker {
  return KNOWN_SWEEPER_WORKERS.has(worker as SweeperWorker);
}

function isKnownSweeperTickStatus(
  status: string,
): status is SweeperTickStatus {
  return KNOWN_SWEEPER_TICK_STATUSES.has(status as SweeperTickStatus);
}

function isKnownBackgroundQueue(queue: string): queue is BackgroundQueue {
  return KNOWN_BACKGROUND_QUEUES.has(queue as BackgroundQueue);
}

function isKnownBackgroundQueueState(
  state: string,
): state is BackgroundQueueState {
  return KNOWN_BACKGROUND_QUEUE_STATES.has(state as BackgroundQueueState);
}

function appendSweeperMetrics(
  lines: string[],
  tickSamples: SweeperTickSample[],
  rowSamples: SweeperRowSample[],
): void {
  lines.push(
    "# HELP akasha_sweeper_ticks_total Total background sweeper ticks.",
    "# TYPE akasha_sweeper_ticks_total counter",
  );
  for (const sample of sortSweeperTickSamples(tickSamples)) {
    const labels = renderLabels({
      worker: sample.worker,
      status: sample.status,
    });
    lines.push(`akasha_sweeper_ticks_total${labels} ${sample.count}`);
  }

  lines.push(
    "# HELP akasha_sweeper_tick_duration_seconds Background sweeper tick duration in seconds.",
    "# TYPE akasha_sweeper_tick_duration_seconds summary",
  );
  for (const sample of sortSweeperTickSamples(tickSamples)) {
    const labels = renderLabels({
      worker: sample.worker,
      status: sample.status,
    });
    lines.push(
      `akasha_sweeper_tick_duration_seconds_count${labels} ${sample.count}`,
    );
    lines.push(
      `akasha_sweeper_tick_duration_seconds_sum${labels} ${formatNumber(
        sample.durationSecondsSum,
      )}`,
    );
  }

  lines.push(
    "# HELP akasha_sweeper_rows_total Total rows observed by background sweepers by outcome.",
    "# TYPE akasha_sweeper_rows_total counter",
  );
  for (const sample of sortSweeperRowSamples(rowSamples)) {
    const labels = renderLabels({
      worker: sample.worker,
      outcome: sample.outcome,
    });
    lines.push(`akasha_sweeper_rows_total${labels} ${sample.count}`);
  }
}

function appendDependencyMetrics(
  lines: string[],
  report: DependencyReport,
): void {
  lines.push(
    "# HELP akasha_dependency_up Most recent readiness dependency status from /readyz.",
    "# TYPE akasha_dependency_up gauge",
  );
  for (const check of [...report.checks].sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const labels = renderLabels({ name: check.name });
    lines.push(`akasha_dependency_up${labels} ${check.status === "ok" ? 1 : 0}`);
  }

  lines.push(
    "# HELP akasha_dependency_check_duration_seconds Most recent readiness dependency check duration from /readyz.",
    "# TYPE akasha_dependency_check_duration_seconds gauge",
  );
  for (const check of [...report.checks].sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const labels = renderLabels({ name: check.name });
    lines.push(
      `akasha_dependency_check_duration_seconds${labels} ${formatNumber(
        check.durationMs / 1000,
      )}`,
    );
  }
}

function appendBackgroundQueueMetrics(
  lines: string[],
  snapshot: BackgroundQueueBacklogSnapshot | undefined,
): void {
  if (!snapshot) {
    return;
  }

  lines.push(
    "# HELP akasha_background_queue_collect_success Whether the most recent background queue backlog collection succeeded.",
    "# TYPE akasha_background_queue_collect_success gauge",
    `akasha_background_queue_collect_success ${snapshot.collectSuccess ? 1 : 0}`,
    "# HELP akasha_background_queue_rows Current background queue backlog rows by queue and state.",
    "# TYPE akasha_background_queue_rows gauge",
  );

  const samples = snapshot.rows.flatMap((row): BackgroundQueueSample[] => {
    if (
      !isKnownBackgroundQueue(row.queue) ||
      !isKnownBackgroundQueueState(row.state)
    ) {
      return [];
    }

    return [
      {
        queue: row.queue,
        state: row.state,
        count: row.count,
      },
    ];
  });

  for (const sample of sortBackgroundQueueSamples(samples)) {
    const labels = renderLabels({
      queue: sample.queue,
      state: sample.state,
    });
    lines.push(`akasha_background_queue_rows${labels} ${sample.count}`);
  }

  lines.push(
    "# HELP akasha_background_queue_oldest_due_seconds How long the first due job of a queue has waited for a sweep.",
    "# TYPE akasha_background_queue_oldest_due_seconds gauge",
  );
  for (const row of snapshot.rows) {
    if (row.state !== "due" || !isKnownBackgroundQueue(row.queue)) continue;
    lines.push(`akasha_background_queue_oldest_due_seconds${renderLabels({ queue: row.queue })} ${row.oldestSeconds ?? 0}`);
  }
}

function sortHttpSamples(samples: HttpMetricSample[]): HttpMetricSample[] {
  return [...samples].sort((a, b) => {
    const route = a.route.localeCompare(b.route);
    if (route !== 0) return route;
    const method = a.method.localeCompare(b.method);
    if (method !== 0) return method;
    return a.status.localeCompare(b.status);
  });
}

function sortSweeperTickSamples(
  samples: SweeperTickSample[],
): SweeperTickSample[] {
  return [...samples].sort((a, b) => {
    const worker = a.worker.localeCompare(b.worker);
    if (worker !== 0) return worker;
    return a.status.localeCompare(b.status);
  });
}

function sortSweeperRowSamples(
  samples: SweeperRowSample[],
): SweeperRowSample[] {
  return [...samples].sort((a, b) => {
    const worker = a.worker.localeCompare(b.worker);
    if (worker !== 0) return worker;
    return a.outcome.localeCompare(b.outcome);
  });
}

function sortBackgroundQueueSamples(
  samples: BackgroundQueueSample[],
): BackgroundQueueSample[] {
  return [...samples].sort((a, b) => {
    const queue = a.queue.localeCompare(b.queue);
    if (queue !== 0) return queue;
    return a.state.localeCompare(b.state);
  });
}

function renderLabels(labels: Record<string, string>): string {
  return `{${Object.entries(labels)
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(",")}}`;
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return "0";
  }
  return String(Math.max(0, value));
}

function assertHttpRequestObservation(
  value: unknown,
): asserts value is HttpRequestObservation {
  const candidate = assertObject(value, "HTTP request observation");
  assertOptionalString(candidate.method, "method");
  assertNonBlankString(candidate.route, "route");
  assertHttpStatusCode(candidate.statusCode, "statusCode");
  assertNonNegativeFiniteNumber(candidate.durationSeconds, "durationSeconds");
}

function assertSweeperTickObservation(
  value: unknown,
): asserts value is SweeperTickObservation {
  const candidate = assertObject(value, "sweeper tick observation");
  assertSweeperWorker(candidate.worker, "worker");
  assertSweeperTickStatus(candidate.status, "status");
  assertNonNegativeFiniteNumber(candidate.durationSeconds, "durationSeconds");

  if (candidate.counts === undefined) {
    return;
  }

  const counts = assertObject(candidate.counts, "counts");
  for (const [outcome, count] of Object.entries(counts)) {
    if (!isKnownSweeperRowOutcome(outcome)) {
      continue;
    }
    assertNonNegativeSafeInteger(count, `counts.${outcome}`);
  }
}

function assertDependencyReport(
  value: unknown,
): asserts value is DependencyReport {
  const candidate = assertObject(value, "dependency report");
  if (candidate.status !== "degraded") assertDependencyStatus(candidate.status, "dependency report.status");
  if (!Array.isArray(candidate.checks)) {
    throw new Error("dependency report.checks must be an array");
  }

  for (const [index, checkValue] of candidate.checks.entries()) {
    const prefix = `dependency report.checks[${index}]`;
    const check = assertObject(checkValue, prefix);
    assertNonBlankString(check.name, `${prefix}.name`);
    assertDependencyStatus(check.status, `${prefix}.status`);
    assertNonNegativeFiniteNumber(check.durationMs, `${prefix}.durationMs`);
    if (check.message !== undefined) {
      assertString(check.message, `${prefix}.message`);
    }
  }
}

function assertOptionalBackgroundQueueBacklog(
  value: unknown,
): asserts value is BackgroundQueueBacklogSnapshot | undefined {
  if (value === undefined) {
    return;
  }

  const candidate = assertObject(value, "background queue backlog");
  assertBoolean(
    candidate.collectSuccess,
    "background queue backlog.collectSuccess",
  );
  if (!Array.isArray(candidate.rows)) {
    throw new Error("background queue backlog.rows must be an array");
  }

  for (const [index, rowValue] of candidate.rows.entries()) {
    const prefix = `background queue backlog.rows[${index}]`;
    const row = assertObject(rowValue, prefix);
    assertString(row.queue, `${prefix}.queue`);
    assertString(row.state, `${prefix}.state`);
    assertNonNegativeSafeInteger(row.count, `${prefix}.count`);
  }
}

function assertSweeperWorker(
  value: unknown,
  fieldName: string,
): asserts value is SweeperWorker {
  if (typeof value !== "string" || !isKnownSweeperWorker(value)) {
    throw new Error(`${fieldName} must be "compaction" or "ingest"`);
  }
}

function assertSweeperTickStatus(
  value: unknown,
  fieldName: string,
): asserts value is SweeperTickStatus {
  if (typeof value !== "string" || !isKnownSweeperTickStatus(value)) {
    throw new Error(`${fieldName} must be "success" or "error"`);
  }
}

function assertDependencyStatus(
  value: unknown,
  fieldName: string,
): asserts value is DependencyStatus {
  if (value !== "ok" && value !== "fail") {
    throw new Error(`${fieldName} must be "ok" or "fail"`);
  }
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

function assertString(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
}

function assertNonBlankString(
  value: unknown,
  fieldName: string,
): asserts value is string {
  assertString(value, fieldName);
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must contain non-whitespace text`);
  }
}

function assertOptionalString(
  value: unknown,
  fieldName: string,
): asserts value is string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${fieldName} must be a string when provided`);
  }
}

function assertBoolean(
  value: unknown,
  fieldName: string,
): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${fieldName} must be a boolean`);
  }
}

function assertFiniteNumber(
  value: unknown,
  fieldName: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${fieldName} must be a finite number`);
  }
}

function assertNonNegativeFiniteNumber(
  value: unknown,
  fieldName: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative finite number`);
  }
}

function assertNonNegativeSafeInteger(
  value: unknown,
  fieldName: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative safe integer`);
  }
}

function assertHttpStatusCode(
  value: unknown,
  fieldName: string,
): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 100 ||
    value > 599
  ) {
    throw new Error(`${fieldName} must be an integer from 100 to 599`);
  }
}
