import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  createPgPool,
  DEFAULT_PG_POOL_OPTIONS,
} from "../../src/infrastructure/postgres/connection.js";

type InspectablePgPool = {
  options: {
    connectionString: string;
    max: number;
    idleTimeoutMillis: number;
    connectionTimeoutMillis: number;
  };
  end(): Promise<void>;
};

// AuthenticationOk, then ReadyForQuery.
const LOGIN_ANSWER = Buffer.from("520000000800000000" + "5a0000000549", "hex");
// EmptyQueryResponse, then ReadyForQuery.
const QUERY_ANSWER = Buffer.from("4900000004" + "5a0000000549", "hex");

// A PostgreSQL that lets everybody in, answers some queries and then never again.
async function withPostgresDouble(
  answers: number,
  work: (connectionString: string, startups: string[]) => Promise<void>,
): Promise<void> {
  const sockets: net.Socket[] = [];
  const startups: string[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", (startup) => {
      startups.push(startup.toString("latin1"));
      socket.write(LOGIN_ANSWER);
      let left = answers;
      socket.on("data", (message) => { if (message[0] === 0x51 && left-- > 0) socket.write(QUERY_ANSWER); });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  try {
    await work(`postgres://user:pass@127.0.0.1:${port}/db`, startups);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}

function outcome(query: Promise<unknown>): Promise<string> {
  return Promise.race([
    query.then(() => "answered", (error: Error) => error.message),
    delay(3_000).then(() => "still waiting"),
  ]);
}

describe("createPgPool", () => {
  it.each(["idle", "checked out"])("survives a server that drops an %s connection", async (state) => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      // AuthenticationOk, then ReadyForQuery.
      socket.once("data", () => socket.write(Buffer.from("520000000800000000" + "5a0000000549", "hex")));
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const pool = createPgPool({ connectionString: `postgres://user:pass@127.0.0.1:${port}/db` });

    try {
      const client = await pool.connect();
      if (state === "idle") client.release();
      // "end", because an "error" listener here would hide a missing one in the pool.
      const lost = new Promise((resolve) => (client as unknown as NodeJS.EventEmitter).once("end", resolve));
      sockets[0].destroy();
      await lost;
      await new Promise((resolve) => setImmediate(resolve));
      if (state !== "idle") client.release(true);

      const next = await pool.connect();
      next.release();
      expect(sockets).toHaveLength(2);
    } finally {
      await pool.end();
      server.close();
    }
  });

  it("ends a query that gets no answer and does not use its connection again", async () => {
    await withPostgresDouble(0, async (connectionString, startups) => {
      const pool = createPgPool({ connectionString, max: 1, queryTimeoutMillis: 200 });
      try {
        // The shape of the transactions in the repositories: a failed step, a rollback, a release without an error.
        const client = await pool.connect();
        expect(await outcome(client.query("BEGIN"))).toBe("PostgreSQL did not answer within 200 ms");
        expect(await outcome(client.query("ROLLBACK"))).not.toBe("still waiting");
        client.release();

        const next = await pool.connect();
        next.release();
        expect(startups).toHaveLength(2);
      } finally {
        // Not awaited: it waits for a client that a failure above left with an open query.
        void pool.end();
      }
    });
  });

  it("does not count the time between queries, and limits a query after a long pause too", async () => {
    await withPostgresDouble(2, async (connectionString, startups) => {
      const pool = createPgPool({ connectionString, max: 1, queryTimeoutMillis: 200 });
      try {
        const client = await pool.connect();
        expect(await outcome(client.query("SELECT 1"))).toBe("answered");
        await delay(600);
        expect(await outcome(client.query("SELECT 1"))).toBe("answered");
        expect(startups).toHaveLength(1);
        await delay(600);
        expect(await outcome(client.query("SELECT 1"))).toBe("PostgreSQL did not answer within 200 ms");
        client.release();
      } finally {
        void pool.end();
      }
    });
  });

  it("asks PostgreSQL for the session limits when it connects, and for none that is off", async () => {
    const limits = { statementTimeoutMillis: 30_000, lockTimeoutMillis: 10_000, idleInTransactionTimeoutMillis: 60_000 };
    await withPostgresDouble(0, async (connectionString, startups) => {
      for (const options of [limits, {}, { ...limits, statementTimeoutMillis: 0, lockTimeoutMillis: 0, idleInTransactionTimeoutMillis: 0 }]) {
        const pool = createPgPool({ connectionString, ...options });
        (await pool.connect()).release();
        await pool.end();
      }
      const [limited, ...unlimited] = startups;
      expect(limited).toContain("statement_timeout\x0030000\0");
      expect(limited).toContain("lock_timeout\x0010000\0");
      expect(limited).toContain("idle_in_transaction_session_timeout\x0060000\0");
      // PgBouncer refuses a connection that names a parameter it does not know.
      for (const startup of unlimited) expect(startup).not.toContain("_timeout");
    });
  });

  it.each([
    [undefined, { keepAlive: true, keepAliveInitialDelayMillis: 30_000 }],
    [5_000, { keepAlive: true, keepAliveInitialDelayMillis: 5_000 }],
    [0, { keepAlive: false }],
  ])("sends TCP keep-alive probes after %s ms of silence", async (keepAliveInitialDelayMillis, expected) => {
    const pool = createPgPool({
      connectionString: "postgres://user:pass@localhost:5432/db",
      keepAliveInitialDelayMillis,
    }) as unknown as InspectablePgPool;
    try {
      expect(pool.options).toEqual(expect.objectContaining(expected));
    } finally {
      await pool.end();
    }
  });

  it.each([
    {
      input: null,
      message: "pg pool input must be an object",
    },
    {
      input: [],
      message: "pg pool input must be an object",
    },
    {
      input: { connectionString: 123 },
      message: "connectionString must be a string",
    },
    {
      input: { connectionString: " \n\t " },
      message: "connectionString must contain non-whitespace text",
    },
    {
      input: { connectionString: "postgres://user:pass@localhost/db", max: 0 },
      message: "max must be a positive safe integer",
    },
    {
      input: {
        connectionString: "postgres://user:pass@localhost/db",
        idleTimeoutMillis: -1,
      },
      message: "idleTimeoutMillis must be a positive safe integer",
    },
    {
      input: {
        connectionString: "postgres://user:pass@localhost/db",
        connectionTimeoutMillis: Number.NaN,
      },
      message: "connectionTimeoutMillis must be a positive safe integer",
    },
  ])("rejects malformed pool input %#", ({ input, message }) => {
    expect(() => createPgPool(input as never)).toThrow(message);
  });

  it("applies bounded default pool options", async () => {
    const pool = createPgPool({
      connectionString: "postgres://user:pass@localhost:5432/db",
    }) as unknown as InspectablePgPool;

    try {
      expect(pool.options).toEqual(
        expect.objectContaining({
          connectionString: "postgres://user:pass@localhost:5432/db",
          ...DEFAULT_PG_POOL_OPTIONS,
        }),
      );
    } finally {
      await pool.end();
    }
  });

  it("trims direct connection strings before constructing the pool", async () => {
    const pool = createPgPool({
      connectionString: " postgres://user:pass@localhost:5432/db ",
    }) as unknown as InspectablePgPool;

    try {
      expect(pool.options).toEqual(
        expect.objectContaining({
          connectionString: "postgres://user:pass@localhost:5432/db",
        }),
      );
    } finally {
      await pool.end();
    }
  });

  it("applies explicit pool tuning options", async () => {
    const pool = createPgPool({
      connectionString: "postgres://user:pass@localhost:5432/db",
      max: 24,
      idleTimeoutMillis: 45_000,
      connectionTimeoutMillis: 7_500,
    }) as unknown as InspectablePgPool;

    try {
      expect(pool.options).toEqual(
        expect.objectContaining({
          max: 24,
          idleTimeoutMillis: 45_000,
          connectionTimeoutMillis: 7_500,
        }),
      );
    } finally {
      await pool.end();
    }
  });
});
