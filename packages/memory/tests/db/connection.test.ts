import net from "node:net";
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
