import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOpenAiProbe,
  buildPostgresProbe,
  buildQdrantProbe,
  buildSchemaProbe,
  checkDependencies,
} from "../../src/infrastructure/health/check-dependencies.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("checkDependencies", () => {
  it("returns ok when every probe resolves", async () => {
    const report = await checkDependencies({
      postgres: vi.fn().mockResolvedValue(undefined),
      qdrant: vi.fn().mockResolvedValue(undefined),
      openai: vi.fn().mockResolvedValue(undefined),
    });

    expect(report.status).toBe("ok");
    expect(report.checks.map((c) => c.name).sort()).toEqual([
      "openai",
      "postgres",
      "qdrant",
    ]);
    expect(report.checks.every((c) => c.status === "ok")).toBe(true);
  });

  it("reports a failed vector store as degraded, with message preserved", async () => {
    const report = await checkDependencies({
      postgres: vi.fn().mockResolvedValue(undefined),
      qdrant: vi.fn().mockRejectedValue(new Error("connection refused")),
    });

    expect(report.status).toBe("degraded");
    const qdrantCheck = report.checks.find((c) => c.name === "qdrant");
    expect(qdrantCheck?.status).toBe("fail");
    expect(qdrantCheck?.message).toContain("connection refused");
    expect(report.checks.find((c) => c.name === "postgres")?.status).toBe("ok");
  });

  it.each(["postgres", "schema"])("fails when %s fails", async (name) => {
    const report = await checkDependencies({
      postgres: async () => {},
      schema: async () => {},
      [name]: async () => { throw new Error("refused"); },
    });

    expect(report.status).toBe("fail");
    expect(report.checks).toContainEqual(expect.objectContaining({ name, status: "fail", message: "refused" }));
  });

  it("skips probes that are undefined", async () => {
    const report = await checkDependencies({
      postgres: vi.fn().mockResolvedValue(undefined),
    });

    expect(report.checks.map((c) => c.name)).toEqual(["postgres"]);
  });

  it("keeps probe durations non-negative when wall clock moves backward", async () => {
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(900);

    const report = await checkDependencies({
      postgres: vi.fn().mockResolvedValue(undefined),
    });

    expect(report.checks[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it.each([
    {
      input: null,
      message: "dependency probes must be an object",
    },
    {
      input: { postgres: "connected" },
      message: "dependencyProbes.postgres must be a function",
    },
    {
      input: {
        postgres: vi.fn().mockResolvedValue(undefined),
        redis: vi.fn().mockResolvedValue(undefined),
      },
      message: 'dependency probe "redis" is not supported',
    },
  ])("rejects malformed direct probe inputs", async ({ input, message }) => {
    await expect(checkDependencies(input as never)).rejects.toThrow(message);
  });
});

describe("buildPostgresProbe", () => {
  it("calls SELECT 1 and resolves on success", async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const probe = buildPostgresProbe(pool);
    await expect(probe()).resolves.toBeUndefined();
    expect(pool.query).toHaveBeenCalledWith("SELECT 1");
  });

  it("rejects when the pool throws", async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error("pg down")) };
    const probe = buildPostgresProbe(pool);
    await expect(probe()).rejects.toThrow(/pg down/);
  });

  it("reports a database that never answers instead of waiting with it", async () => {
    const probe = buildPostgresProbe({ query: () => new Promise(() => {}) }, 50);
    await expect(Promise.race([
      probe(),
      new Promise((resolve) => setTimeout(resolve, 2_000, "still waiting")),
    ])).rejects.toThrow("postgres did not answer within 50 ms");
  });

  it.each([
    {
      input: null,
      message: "postgres probe pool must be an object",
    },
    {
      input: { query: "SELECT 1" },
      message: "postgres probe pool.query must be a function",
    },
  ])("rejects malformed direct pool inputs", ({ input, message }) => {
    expect(() => buildPostgresProbe(input as never)).toThrow(message);
  });
});

describe("buildSchemaProbe", () => {
  it("passes on the reason why the database was refused", async () => {
    const probe = buildSchemaProbe(async () => { throw new Error("The database has schema version 999"); });
    await expect(probe()).rejects.toThrow("schema version 999");
  });

  it("does not wait for a migration that is still running", async () => {
    const probe = buildSchemaProbe(() => new Promise(() => {}), 50);
    await expect(probe()).rejects.toThrow("schema did not answer within 50 ms");
  });
});

describe("probe time limits", () => {
  const hanging = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;

  it.each([
    ["postgres", () => buildPostgresProbe({ query: () => new Promise(() => {}) })],
    ["schema", () => buildSchemaProbe(() => new Promise(() => {}))],
    ["qdrant", () => buildQdrantProbe({ url: "http://q", apiKey: "k", fetch: hanging })],
    ["openai", () => buildOpenAiProbe({ apiKey: "k", fetch: hanging })],
  ])("%s gives up before the 1 second that Kubernetes waits by default", async (_name, build) => {
    vi.useFakeTimers();
    try {
      const failed = vi.fn();
      const run = build()().catch(failed);
      await vi.advanceTimersByTimeAsync(900);
      expect(failed).toHaveBeenCalledOnce();
      await run;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("buildQdrantProbe", () => {
  it("hits /healthz with api-key header and resolves on 200", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    const probe = buildQdrantProbe({
      url: "http://qdrant.local:6333",
      apiKey: "key-aaa",
      fetch: fakeFetch,
    });
    await expect(probe()).resolves.toBeUndefined();
    expect(fakeFetch).toHaveBeenCalledWith(
      "http://qdrant.local:6333/healthz",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ "api-key": "key-aaa" }),
      }),
    );
  });

  it("rejects on non-2xx response", async () => {
    const fakeFetch = vi.fn(async () => new Response("nope", { status: 503 }));
    const probe = buildQdrantProbe({
      url: "http://qdrant.local:6333",
      apiKey: "key-aaa",
      fetch: fakeFetch as unknown as typeof fetch,
    });
    await expect(probe()).rejects.toThrow(/503/);
  });

  it.each([
    {
      input: null,
      message: "qdrant probe input must be an object",
    },
    {
      input: { url: " \n\t ", apiKey: "key-aaa" },
      message: "qdrant probe input.url must be a non-empty string",
    },
    {
      input: { url: "http://qdrant.local:6333", apiKey: "" },
      message: "qdrant probe input.apiKey must be a non-empty string",
    },
    {
      input: {
        url: "http://qdrant.local:6333",
        apiKey: "key-aaa",
        fetch: {},
      },
      message: "qdrant probe input.fetch must be a function",
    },
    {
      input: {
        url: "http://qdrant.local:6333",
        apiKey: "key-aaa",
        timeoutMs: Number.NaN,
      },
      message: "qdrant probe input.timeoutMs must be a positive finite number",
    },
  ])("rejects malformed direct inputs", ({ input, message }) => {
    expect(() => buildQdrantProbe(input as never)).toThrow(message);
  });
});

describe("buildOpenAiProbe", () => {
  it("hits /v1/models and resolves on 200", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
    const probe = buildOpenAiProbe({
      apiKey: "sk-test-aaa",
      fetch: fakeFetch as unknown as typeof fetch,
    });
    await expect(probe()).resolves.toBeUndefined();
    expect(fakeFetch).toHaveBeenCalledWith(
      "https://api.openai.com/v1/models",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          authorization: "Bearer sk-test-aaa",
        }),
      }),
    );
  });

  it.each([
    ["https://gateway.example.com/openai/v1", "https://gateway.example.com/openai/v1/models"],
    ["https://gateway.example.com/openai/v1/", "https://gateway.example.com/openai/v1/models"],
    [" ", "https://api.openai.com/v1/models"],
  ])("asks the server of OPENAI_BASE_URL=%j", async (baseUrl, expected) => {
    const fakeFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    await buildOpenAiProbe({ apiKey: "gateway-key", baseUrl, fetch: fakeFetch as unknown as typeof fetch })();
    expect(fakeFetch).toHaveBeenCalledWith(expected, expect.anything());
  });

  it("rejects on 401 (auth failure)", async () => {
    const fakeFetch = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    const probe = buildOpenAiProbe({
      apiKey: "sk-bad",
      fetch: fakeFetch as unknown as typeof fetch,
    });
    await expect(probe()).rejects.toThrow(/401/);
  });

  it.each([
    {
      input: null,
      message: "openai probe input must be an object",
    },
    {
      input: { apiKey: " \n\t " },
      message: "openai probe input.apiKey must be a non-empty string",
    },
    {
      input: { apiKey: "sk-test-aaa", fetch: "fetch" },
      message: "openai probe input.fetch must be a function",
    },
    {
      input: { apiKey: "sk-test-aaa", timeoutMs: 0 },
      message: "openai probe input.timeoutMs must be a positive finite number",
    },
  ])("rejects malformed direct inputs", ({ input, message }) => {
    expect(() => buildOpenAiProbe(input as never)).toThrow(message);
  });
});
