import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { type ConnectedClient, connectMetaMcpClient } from "./client";
import { McpServerPool, mcpServerPool } from "./mcp-server-pool";

vi.mock("@/utils/logger", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("./client", () => ({
  connectMetaMcpClient: vi.fn(),
}));

vi.mock("../config.service", () => ({
  configService: { getSessionLifetime: vi.fn().mockResolvedValue(900_000) },
}));

vi.mock("./log-store", () => ({
  metamcpLogStore: { addLog: vi.fn() },
}));

vi.mock("./server-error-tracker", () => ({
  serverErrorTracker: {
    isServerInErrorState: vi.fn().mockResolvedValue(false),
    resetServerErrorState: vi.fn().mockResolvedValue(undefined),
    recordServerCrash: vi.fn().mockResolvedValue(undefined),
  },
}));

const PoolConstructor = McpServerPool as unknown as new (
  defaultIdleCount: number,
  maxTotalConnections: number,
  maxConnectionsPerServer: number,
) => McpServerPool;

const makePool = (maxTotal = 10, maxPerServer = 5) =>
  new PoolConstructor(1, maxTotal, maxPerServer);

const makeParams = (uuid: string, forward_headers?: Record<string, string>) =>
  ({
    uuid,
    name: uuid,
    type: "STDIO",
    command: "node",
    args: [],
    env: {},
    headers: {},
    forward_headers,
  }) as never;

const makeClient = (): ConnectedClient => ({
  client: { ping: vi.fn().mockResolvedValue(undefined) } as never,
  cleanup: vi.fn().mockResolvedValue(undefined),
});

describe("McpServerPool connection accounting", () => {
  const pools: McpServerPool[] = [];

  const createPool = (maxTotal?: number, maxPerServer?: number) => {
    const pool = makePool(maxTotal, maxPerServer);
    pools.push(pool);
    return pool;
  };

  beforeEach(() => {
    vi.mocked(connectMetaMcpClient).mockReset();
  });

  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.cleanupAll()));
  });

  afterAll(async () => {
    await mcpServerPool.cleanupAll();
  });

  it("counts a shared client once and closes it only after its final lease", async () => {
    const pool = createPool(10, 1);
    const client = makeClient();
    vi.mocked(connectMetaMcpClient).mockResolvedValue(client);

    const first = await pool.getSession(
      "session-a",
      "server-a",
      makeParams("server-a"),
    );
    const second = await pool.getSession(
      "session-b",
      "server-a",
      makeParams("server-a"),
    );

    expect(second).toBe(first);
    expect(pool.getPoolStatus().active).toBe(1);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);

    await pool.cleanupSession("session-a");
    expect(client.cleanup).not.toHaveBeenCalled();

    await Promise.all([
      pool.cleanupSession("session-b"),
      pool.cleanupSession("session-b"),
    ]);
    expect(client.cleanup).not.toHaveBeenCalled();

    await pool.cleanupAll();
    expect(client.cleanup).toHaveBeenCalledTimes(1);
  });

  it("keeps indexed counts correct across many leases, recycling, and reuse", async () => {
    const pool = createPool(10, 1);
    const client = makeClient();
    vi.mocked(connectMetaMcpClient).mockResolvedValue(client);

    for (let index = 0; index < 1000; index += 1) {
      const session = await pool.getSession(
        "session-" + index,
        "server-a",
        makeParams("server-a"),
      );
      expect(session).toBe(client);
    }

    expect(connectMetaMcpClient).toHaveBeenCalledTimes(1);
    expect(pool.getPoolStatus().active).toBe(1);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);

    await Promise.all(
      Array.from({ length: 1000 }, (_, index) =>
        pool.cleanupSession("session-" + index),
      ),
    );

    expect(pool.getPoolStatus().active).toBe(0);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);

    const reused = await pool.getSession(
      "session-after-recycle",
      "server-a",
      makeParams("server-a"),
    );
    expect(reused).toBe(client);
    expect(pool.getPoolStatus().active).toBe(1);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);
  });

  it("coalesces concurrent startup instead of refusing sessions while a server connects", async () => {
    const pool = createPool(10, 1);
    const client = makeClient();
    let resolveConnection!: (value: ConnectedClient) => void;
    vi.mocked(connectMetaMcpClient).mockImplementationOnce(
      () => new Promise((resolve) => (resolveConnection = resolve)),
    );

    const firstPromise = pool.getSession(
      "session-a",
      "server-a",
      makeParams("server-a"),
    );
    await Promise.resolve();
    const secondPromise = pool.getSession(
      "session-b",
      "server-a",
      makeParams("server-a"),
    );
    await Promise.resolve();
    resolveConnection(client);

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toBe(client);
    expect(second).toBe(client);
    expect(connectMetaMcpClient).toHaveBeenCalledTimes(1);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);
  });

  it("does not hand a discarded startup connection to another session", async () => {
    const pool = createPool(10, 1);
    const discardedClient = makeClient();
    const replacementClient = makeClient();
    let resolveConnection!: (value: ConnectedClient) => void;
    vi.mocked(connectMetaMcpClient)
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveConnection = resolve)),
      )
      .mockResolvedValueOnce(replacementClient);

    const firstPromise = pool.getSession(
      "session-a",
      "server-a",
      makeParams("server-a"),
    );
    await Promise.resolve();
    const secondPromise = pool.getSession(
      "session-b",
      "server-a",
      makeParams("server-a"),
    );
    await Promise.resolve();
    await pool.cleanupSession("session-a");
    resolveConnection(discardedClient);

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toBeUndefined();
    expect(discardedClient.cleanup).toHaveBeenCalledTimes(1);
    expect(second).toBe(replacementClient);
  });

  it("does not share clients that carry per-client forwarded headers", async () => {
    const pool = createPool(10, 1);
    const client = makeClient();
    vi.mocked(connectMetaMcpClient).mockResolvedValue(client);
    const params = makeParams("server-a", { "x-tenant": "x-tenant" });

    const first = await pool.getSession("session-a", "server-a", params);
    const second = await pool.getSession("session-b", "server-a", params);

    expect(first).toBe(client);
    expect(second).toBeUndefined();
    expect(connectMetaMcpClient).toHaveBeenCalledTimes(1);
  });

  it("closes existing clients and rejects stale params until a server is enabled", async () => {
    const pool = createPool(10, 2);
    const client = makeClient();
    const enabledClient = makeClient();
    vi.mocked(connectMetaMcpClient)
      .mockResolvedValueOnce(client)
      .mockImplementation(async () => makeClient());
    const params = makeParams("server-a");

    expect(await pool.getSession("session-a", "server-a", params)).toBe(client);
    await pool.disableServer("server-a");
    expect(client.cleanup).toHaveBeenCalledOnce();
    vi.mocked(connectMetaMcpClient).mockClear();

    expect(
      await pool.getSession("session-b", "server-a", params),
    ).toBeUndefined();
    expect(connectMetaMcpClient).not.toHaveBeenCalled();

    vi.mocked(connectMetaMcpClient).mockResolvedValueOnce(enabledClient);
    await pool.invalidateIdleSession("server-a", params);
    expect(await pool.getSession("session-b", "server-a", params)).toBe(
      enabledClient,
    );
  });

  it("reserves global capacity before concurrent connection startup", async () => {
    const pool = createPool(1, 5);
    const client = makeClient();
    let resolveConnection!: (value: ConnectedClient) => void;
    vi.mocked(connectMetaMcpClient).mockImplementationOnce(
      () => new Promise((resolve) => (resolveConnection = resolve)),
    );

    const firstPromise = pool.getSession(
      "session-a",
      "server-a",
      makeParams("server-a"),
    );
    await Promise.resolve();
    const second = await pool.getSession(
      "session-b",
      "server-b",
      makeParams("server-b"),
    );

    expect(second).toBeUndefined();
    resolveConnection(client);
    expect(await firstPromise).toBe(client);
    expect(connectMetaMcpClient).toHaveBeenCalledTimes(1);
  });

  it("invalidates active clients when server configuration changes", async () => {
    const pool = createPool(10, 1);
    const oldClient = makeClient();
    const refreshedClient = makeClient();
    vi.mocked(connectMetaMcpClient)
      .mockResolvedValueOnce(oldClient)
      .mockResolvedValueOnce(refreshedClient);

    await pool.getSession("session-a", "server-a", makeParams("server-a"));
    await pool.invalidateIdleSession("server-a", makeParams("server-a"));
    const current = await pool.getSession(
      "session-a",
      "server-a",
      makeParams("server-a"),
    );

    expect(oldClient.cleanup).toHaveBeenCalledTimes(1);
    expect(current).toBe(refreshedClient);
  });

  it("removes indexed active connections when a server crashes", async () => {
    const pool = createPool(10, 1);
    const client = makeClient();
    vi.mocked(connectMetaMcpClient).mockResolvedValue(client);

    await pool.getSession("session-a", "server-a", makeParams("server-a"));
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);

    await pool.handleServerCrashWithoutNamespace("server-a", 1, null);

    expect(client.cleanup).toHaveBeenCalledTimes(1);
    expect(pool.getPoolStatus().active).toBe(0);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(0);
    await pool.cleanupSession("session-a");
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(0);
  });

  it("invalidates only sessions leased to the affected server", async () => {
    const pool = createPool(10, 1);
    const serverAClient = makeClient();
    const serverBClient = makeClient();
    vi.mocked(connectMetaMcpClient).mockImplementation(async (params) =>
      params.uuid === "server-a" ? serverAClient : serverBClient,
    );

    for (let index = 0; index < 1000; index += 1) {
      const serverUuid = index % 2 === 0 ? "server-a" : "server-b";
      await pool.getSession(
        `session-${index}`,
        serverUuid,
        makeParams(serverUuid),
      );
    }

    expect(pool.getPoolStatus().active).toBe(2);

    await pool.invalidateServerConnection("session-0", "server-a");

    expect(serverAClient.cleanup).toHaveBeenCalledTimes(1);
    expect(serverBClient.cleanup).not.toHaveBeenCalled();
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(0);
    expect(pool.getPoolStatus().perServerCounts?.["server-b"]).toBe(1);

    await pool.cleanupSession("session-0");
    expect(serverAClient.cleanup).toHaveBeenCalledTimes(1);

    await pool.cleanupAll();
    expect(serverBClient.cleanup).toHaveBeenCalledTimes(1);
  });

  it("invalidates a shared physical connection only once", async () => {
    const pool = createPool(10, 1);
    const client = makeClient();
    vi.mocked(connectMetaMcpClient).mockResolvedValue(client);

    await pool.getSession("session-a", "server-a", makeParams("server-a"));
    await pool.getSession("session-b", "server-a", makeParams("server-a"));
    await pool.invalidateServerConnection("session-a", "server-a");

    expect(client.cleanup).toHaveBeenCalledTimes(1);
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(0);
    await pool.cleanupSession("session-a");
    await pool.cleanupSession("session-b");
    expect(client.cleanup).toHaveBeenCalledTimes(1);
  });

  it("session-scoped invalidation preserves healthy sibling connections for the same server", async () => {
    const PoolCtor = McpServerPool as unknown as new (
      defaultIdleCount: number,
      maxTotalConnections: number,
      maxConnectionsPerServer: number,
    ) => McpServerPool;
    const pool = new PoolCtor(0, 10, 5);
    const clientA = makeClient();
    const clientB = makeClient();
    vi.mocked(connectMetaMcpClient)
      .mockResolvedValueOnce(clientA)
      .mockResolvedValueOnce(clientB);

    await pool.getSession("session-a", "server-a", makeParams("server-a"));
    await pool.getSession("session-b", "server-a", makeParams("server-a"));
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(2);

    await pool.invalidateServerConnection("session-a", "server-a", {
      scope: "session",
    });

    expect(clientA.cleanup).toHaveBeenCalledTimes(1);
    expect(clientB.cleanup).not.toHaveBeenCalled();
    expect(pool.getPoolStatus().perServerCounts?.["server-a"]).toBe(1);
    expect(pool.getSessionConnections("session-a")?.["server-a"]).toBeUndefined();
    expect(pool.getSessionConnections("session-b")?.["server-a"]).toBe(clientB);

    await pool.cleanupAll();
    expect(clientB.cleanup).toHaveBeenCalledTimes(1);
  });

  it("supports unlimited connection caps via Infinity", async () => {
    const pool = createPool(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    vi.mocked(connectMetaMcpClient).mockImplementation(async () => makeClient());

    for (let i = 0; i < 12; i += 1) {
      await pool.getSession(`session-${i}`, "server-a", makeParams("server-a"));
    }

    const status = pool.getPoolStatus();
    expect(status.active).toBe(12);
    expect(status.perServerCounts?.["server-a"]).toBe(12 + status.idle);

    await pool.cleanupAll();
  });
});
