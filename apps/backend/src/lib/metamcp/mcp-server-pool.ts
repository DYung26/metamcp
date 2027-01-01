import { ServerParameters } from "@repo/zod-types";

import logger from "@/utils/logger";

import { configService } from "../config.service";
import { ConnectedClient, connectMetaMcpClient } from "./client";
import { ConnectionCircuitBreaker } from "./connection-circuit-breaker";
import { createConcurrencyLimiter } from "./discovery-concurrency";
import { serverRequiresForwardedHeaders } from "./header-forwarding";
import { metamcpLogStore } from "./log-store";
import { serverErrorTracker } from "./server-error-tracker";

export interface McpServerPoolStatus {
  idle: number;
  active: number;
  pending: number;
  maxTotalConnections: number;
  activeSessionIds: string[];
  idleServerUuids: string[];
  perServerCounts?: Record<string, number>;
  maxConnectionsPerServer?: number;
}

export type InvalidateServerConnectionScope = "session" | "server";

export interface InvalidateServerConnectionOptions {
  /**
   * "session" drops only the physical connection leased by `sessionId` (and
   * any sibling sessions leasing that exact same physical client), leaving
   * other healthy connections for `serverUuid` untouched.
   * "server" (default) drops every pooled and idle connection for `serverUuid`.
   */
  scope?: InvalidateServerConnectionScope;
}

const DEFAULT_MAX_TOTAL_CONNECTIONS = 500;
const DEFAULT_MAX_CONNECTIONS_PER_SERVER = 100;

export function parseConnectionLimitEnv(
  name: string,
  fallback: number,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const normalized = raw.toLowerCase();
  if (
    normalized === "0" ||
    normalized === "-1" ||
    normalized === "unlimited" ||
    normalized === "none" ||
    normalized === "infinity"
  ) {
    return Number.POSITIVE_INFINITY;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const maxConcurrentBackendConnections = Math.max(
  1,
  Math.min(
    16,
    Number.parseInt(
      process.env.MCP_BACKEND_CONNECTION_CONCURRENCY || "4",
      10,
    ) || 4,
  ),
);
const withBackendConnectionConcurrency = createConcurrencyLimiter(
  maxConcurrentBackendConnections,
);

export class McpServerPool {
  // Singleton instance
  private static instance: McpServerPool | null = null;

  // Idle sessions: serverUuid -> ConnectedClient (no sessionId assigned yet)
  private idleSessions: Record<string, ConnectedClient> = {};

  // Active sessions: sessionId -> Record<serverUuid, ConnectedClient>
  private activeSessions: Record<string, Record<string, ConnectedClient>> = {};

  // Indexed active clients avoid scanning every session on each capacity check.
  // A client may be leased by multiple sessions, but is counted only once.
  private activeClients = new Set<ConnectedClient>();
  private activeClientsByServer = new Map<string, Set<ConnectedClient>>();

  // Mapping: serverUuid -> active session IDs for targeted invalidation
  private sessionsByServer = new Map<string, Set<string>>();

  // Session creation timestamps: sessionId -> timestamp
  private sessionTimestamps: Record<string, number> = {};

  // Server parameters cache: serverUuid -> ServerParameters
  private serverParamsCache: Record<string, ServerParameters> = {};

  // Track ongoing idle session creation to prevent duplicate warm connections.
  private creatingIdleSessions: Set<string> = new Set();

  // Active session IDs may lease the same ConnectedClient at the per-server cap.
  // Track leases separately so one session cannot close another session's client.
  private connectionRefCounts = new Map<ConnectedClient, number>();

  // Reserve capacity synchronously before awaiting connection startup.
  private pendingConnectionCounts = new Map<string, number>();
  private pendingConnectionPromises = new Map<
    string,
    Promise<ConnectedClient | undefined>
  >();
  private pendingTotalConnections = 0;

  // Per-server connection circuit breaker to prevent offline-server retry storms
  private readonly connectionCircuitBreaker = new ConnectionCircuitBreaker();

  // Invalidation generations prevent in-flight connects from restoring stale clients.
  private serverConnectionGenerations: Record<string, number> = {};

  // Session cleanup timer
  private cleanupTimer: NodeJS.Timeout | null = null;

  // Health check timer for idle sessions
  private healthCheckTimer: NodeJS.Timeout | null = null;

  // Background idle sessions by namespace: namespaceUuid -> any
  private backgroundIdleSessionsByNamespace: Map<string, Map<string, unknown>> =
    new Map();

  // Default number of idle sessions per server UUID
  private readonly defaultIdleCount: number;

  // Maximum total connections (idle + active) to prevent runaway process spawning
  private readonly maxTotalConnections: number;

  // Maximum connections per individual server UUID (prevents per-server process explosion)
  private readonly maxConnectionsPerServer: number;

  private constructor(
    defaultIdleCount: number = 1,
    maxTotalConnections: number = parseConnectionLimitEnv(
      "MAX_TOTAL_CONNECTIONS",
      DEFAULT_MAX_TOTAL_CONNECTIONS,
    ),
    maxConnectionsPerServer: number = parseConnectionLimitEnv(
      "MAX_CONNECTIONS_PER_SERVER",
      DEFAULT_MAX_CONNECTIONS_PER_SERVER,
    ),
  ) {
    this.defaultIdleCount = defaultIdleCount;
    this.maxTotalConnections = maxTotalConnections;
    this.maxConnectionsPerServer = maxConnectionsPerServer;
    this.startCleanupTimer();
    this.startHealthCheckTimer();
  }

  /**
   * Get the singleton instance
   */
  static getInstance(
    defaultIdleCount: number = 1,
    maxConnectionsPerServer?: number,
  ): McpServerPool {
    if (!McpServerPool.instance) {
      const maxConn = parseConnectionLimitEnv(
        "MAX_TOTAL_CONNECTIONS",
        DEFAULT_MAX_TOTAL_CONNECTIONS,
      );
      McpServerPool.instance = new McpServerPool(
        defaultIdleCount,
        maxConn,
        maxConnectionsPerServer ??
          parseConnectionLimitEnv(
            "MAX_CONNECTIONS_PER_SERVER",
            DEFAULT_MAX_CONNECTIONS_PER_SERVER,
          ),
      );
    }
    return McpServerPool.instance;
  }

  private addActiveConnection(
    serverUuid: string,
    client: ConnectedClient,
  ): void {
    let clients = this.activeClientsByServer.get(serverUuid);
    if (!clients) {
      clients = new Set();
      this.activeClientsByServer.set(serverUuid, clients);
    }
    clients.add(client);
    this.activeClients.add(client);
  }

  private removeActiveConnection(
    serverUuid: string,
    client: ConnectedClient,
  ): void {
    const clients = this.activeClientsByServer.get(serverUuid);
    if (!clients) return;
    clients.delete(client);
    if (clients.size === 0) this.activeClientsByServer.delete(serverUuid);
    this.activeClients.delete(client);
  }

  private addSessionConnection(
    sessionId: string,
    serverUuid: string,
    client: ConnectedClient,
  ): void {
    this.activeSessions[sessionId][serverUuid] = client;
    let sessionIds = this.sessionsByServer.get(serverUuid);
    if (!sessionIds) {
      sessionIds = new Set();
      this.sessionsByServer.set(serverUuid, sessionIds);
    }
    sessionIds.add(sessionId);
  }

  private removeSessionConnection(sessionId: string, serverUuid: string): void {
    delete this.activeSessions[sessionId]?.[serverUuid];
    const sessionIds = this.sessionsByServer.get(serverUuid);
    if (!sessionIds) return;
    sessionIds.delete(sessionId);
    if (sessionIds.size === 0) this.sessionsByServer.delete(serverUuid);
  }

  /**
   * Count all connections (idle + active + pending) for a specific server UUID.
   * Indexed sets make this O(1), independent of the number of active sessions.
   */
  private countConnectionsForServer(serverUuid: string): number {
    return (
      (this.activeClientsByServer.get(serverUuid)?.size ?? 0) +
      (this.idleSessions[serverUuid] ? 1 : 0) +
      (this.pendingConnectionCounts.get(serverUuid) ?? 0)
    );
  }

  private retainConnection(client: ConnectedClient): void {
    this.connectionRefCounts.set(
      client,
      (this.connectionRefCounts.get(client) ?? 1) + 1,
    );
  }

  /** Release one active-session lease and return the number of remaining leases. */
  private releaseConnection(client: ConnectedClient): number {
    const remaining = (this.connectionRefCounts.get(client) ?? 1) - 1;
    if (remaining <= 0) {
      this.connectionRefCounts.delete(client);
      return 0;
    }
    this.connectionRefCounts.set(client, remaining);
    return remaining;
  }

  private reserveConnection(serverUuid: string): boolean {
    if (
      !this.canCreateConnectionForServer(serverUuid) ||
      !this.canCreateConnection()
    ) {
      return false;
    }
    this.pendingConnectionCounts.set(
      serverUuid,
      (this.pendingConnectionCounts.get(serverUuid) ?? 0) + 1,
    );
    this.pendingTotalConnections += 1;
    return true;
  }

  private releaseConnectionReservation(serverUuid: string): void {
    const remaining = (this.pendingConnectionCounts.get(serverUuid) ?? 1) - 1;
    if (remaining <= 0) this.pendingConnectionCounts.delete(serverUuid);
    else this.pendingConnectionCounts.set(serverUuid, remaining);
    this.pendingTotalConnections = Math.max(
      0,
      this.pendingTotalConnections - 1,
    );
  }

  /**
   * Check if we can create another connection for a specific server
   */
  private canCreateConnectionForServer(serverUuid: string): boolean {
    if (!Number.isFinite(this.maxConnectionsPerServer)) {
      return true;
    }
    const count = this.countConnectionsForServer(serverUuid);
    if (count >= this.maxConnectionsPerServer) {
      logger.warn(
        `Per-server connection limit reached for ${serverUuid}: ${count}/${this.maxConnectionsPerServer}`,
      );
      return false;
    }
    return true;
  }

  /**
   * Return the oldest active physical connection for reuse when at the cap.
   * Set insertion order is connection creation order, so this is O(1) rather
   * than scanning every session that may lease the same physical client.
   */
  private findOldestActiveConnectionForServer(
    serverUuid: string,
  ): ConnectedClient | undefined {
    return this.activeClientsByServer.get(serverUuid)?.values().next().value;
  }

  private disabledServers = new Set<string>();

  /**
   * If a server's connection circuit breaker is currently open, returns
   * milliseconds until the next retry (> 0 during backoff, 0 while a probe
   * is in flight). Returns undefined when closed or ready to retry.
   */
  getCircuitBreakerRetryAfterMs(serverUuid: string): number | undefined {
    return this.connectionCircuitBreaker.getRetryAfterMs(serverUuid);
  }

  async disableServer(serverUuid: string): Promise<void> {
    this.disabledServers.add(serverUuid);
    delete this.serverParamsCache[serverUuid];
    await this.invalidateServerConnection("server-disabled", serverUuid);
  }

  /**
   * Get or create a session for a specific MCP server
   */
  async getSession(
    sessionId: string,
    serverUuid: string,
    params: ServerParameters,
    namespaceUuid?: string,
    options?: { requireFreshConnection?: boolean },
  ): Promise<ConnectedClient | undefined> {
    if (this.disabledServers.has(serverUuid)) return undefined;

    // Update server params cache
    this.serverParamsCache[serverUuid] = params;

    // Check if we already have an active session for this sessionId and server
    if (this.activeSessions[sessionId]?.[serverUuid]) {
      // Touch timestamp on every access so SESSION_LIFETIME acts as idle timeout, not hard TTL
      this.sessionTimestamps[sessionId] = Date.now();
      return this.activeSessions[sessionId][serverUuid];
    }

    // Initialize session if it doesn't exist
    if (!this.activeSessions[sessionId]) {
      this.activeSessions[sessionId] = {};
      this.sessionTimestamps[sessionId] = Date.now();
    }

    // Check if we have an idle session for this server that we can convert.
    // Skip idle reuse for servers with forward_headers since each client may
    // need unique credentials forwarded to the backend MCP server, and when
    // recovery explicitly requires a fresh connection.
    if (
      !options?.requireFreshConnection &&
      !serverRequiresForwardedHeaders(params)
    ) {
      const idleClient = this.idleSessions[serverUuid];
      if (idleClient) {
        // Convert idle session to active session
        delete this.idleSessions[serverUuid];
        this.connectionRefCounts.set(idleClient, 1);
        this.addSessionConnection(sessionId, serverUuid, idleClient);
        this.addActiveConnection(serverUuid, idleClient);
        logger.info(
          `Converted idle session to active for server ${serverUuid}, session ${sessionId}`,
        );

        // Create a new idle session to replace the one we just used (ASYNC - NON-BLOCKING)
        this.createIdleSessionAsync(serverUuid, params, namespaceUuid);

        return idleClient;
      }
    }

    // Coalesce concurrent startup for the same server. A tools/list fan-out
    // can create many client sessions at once; they should lease the first
    // in-flight connection rather than fail while it is still connecting.
    if (!serverRequiresForwardedHeaders(params)) {
      const pending = this.pendingConnectionPromises.get(serverUuid);
      if (pending) {
        const generation = this.serverConnectionGenerations[serverUuid] ?? 0;
        const pendingClient = await pending;
        if (
          (this.serverConnectionGenerations[serverUuid] ?? 0) !== generation ||
          !this.activeSessions[sessionId]
        ) {
          return undefined;
        }
        if (this.activeSessions[sessionId]?.[serverUuid]) {
          return this.activeSessions[sessionId][serverUuid];
        }
        if (pendingClient) {
          const isIdleClient = this.idleSessions[serverUuid] === pendingClient;
          const hasActiveLease =
            (this.connectionRefCounts.get(pendingClient) ?? 0) > 0;
          if (isIdleClient) {
            // The original request may have closed and recycled the client
            // before this waiter resumed. Take it out of idle before leasing.
            delete this.idleSessions[serverUuid];
            this.connectionRefCounts.set(pendingClient, 1);
          } else if (hasActiveLease) {
            this.retainConnection(pendingClient);
          }
          if (isIdleClient || hasActiveLease) {
            this.addSessionConnection(sessionId, serverUuid, pendingClient);
            this.addActiveConnection(serverUuid, pendingClient);
            return pendingClient;
          }
          // The owner discarded this connection (e.g. its client session closed
          // during startup). Do not hand a closed transport to another session;
          // fall through and establish a fresh one.
        }
      }
    }

    // No idle session available — check per-server cap before spawning
    if (!this.canCreateConnectionForServer(serverUuid)) {
      // Never share a connection that carries per-client forwarded credentials,
      // and never fall back to a cached sibling when recovery requires a fresh connection.
      const reusable =
        options?.requireFreshConnection || serverRequiresForwardedHeaders(params)
          ? undefined
          : this.findOldestActiveConnectionForServer(serverUuid);
      if (reusable) {
        logger.info(
          `Reusing existing connection for server ${serverUuid} (at per-server cap ${this.maxConnectionsPerServer})`,
        );
        this.retainConnection(reusable);
        this.addSessionConnection(sessionId, serverUuid, reusable);
        this.addActiveConnection(serverUuid, reusable);
        return reusable;
      }
      return undefined;
    }

    const generation = this.serverConnectionGenerations[serverUuid] ?? 0;
    const connectionPromise = withBackendConnectionConcurrency(() =>
      this.createNewConnection(params, namespaceUuid),
    );
    const canShareConnection = !serverRequiresForwardedHeaders(params);
    if (canShareConnection) {
      this.pendingConnectionPromises.set(serverUuid, connectionPromise);
    }
    let newClient: ConnectedClient | undefined;
    try {
      newClient = await connectionPromise;
    } finally {
      if (
        this.pendingConnectionPromises.get(serverUuid) === connectionPromise
      ) {
        this.pendingConnectionPromises.delete(serverUuid);
      }
    }
    if (!newClient) {
      // Capacity may have been consumed by a concurrent request. Reuse an
      // already-active compatible connection rather than dropping this server,
      // unless recovery explicitly requires a fresh connection.
      const reusable =
        options?.requireFreshConnection || serverRequiresForwardedHeaders(params)
          ? undefined
          : this.findOldestActiveConnectionForServer(serverUuid);
      if (reusable) {
        this.retainConnection(reusable);
        this.addSessionConnection(sessionId, serverUuid, reusable);
        this.addActiveConnection(serverUuid, reusable);
        return reusable;
      }
      return undefined;
    }

    if (
      (this.serverConnectionGenerations[serverUuid] ?? 0) !== generation ||
      !this.activeSessions[sessionId]
    ) {
      await newClient.cleanup().catch((error) => {
        logger.error(
          `Error cleaning up stale connection for ${serverUuid}/${sessionId}:`,
          error,
        );
      });
      return undefined;
    }

    // Re-check after the async gap: a concurrent getSession() call for the same
    // (sessionId, serverUuid) pair may have stored a connection while we were awaiting
    // createNewConnection(). If so, discard ours to avoid leaking the spawned process.
    if (this.activeSessions[sessionId]?.[serverUuid]) {
      newClient.cleanup().catch((error) => {
        logger.error(
          `Error cleaning up duplicate connection for server ${params.uuid}:`,
          error,
        );
      });
      return this.activeSessions[sessionId][serverUuid];
    }

    this.connectionRefCounts.set(newClient, 1);
    this.addSessionConnection(sessionId, serverUuid, newClient);
    this.addActiveConnection(serverUuid, newClient);
    logger.info(
      `Created new active session for server ${serverUuid}, session ${sessionId}`,
    );

    // Only pre-warm idle pool for servers that don't require forwarded headers.
    // Idle sessions are created without per-client headers, so they can't be
    // reused when per-client header forwarding is configured.
    if (!serverRequiresForwardedHeaders(params)) {
      this.createIdleSessionAsync(serverUuid, params, namespaceUuid);
    }

    return newClient;
  }

  /**
   * Create a new connection for a server
   */
  private async createNewConnection(
    params: ServerParameters,
    namespaceUuid?: string,
  ): Promise<ConnectedClient | undefined> {
    // Servers with forward_headers carry per-client credentials, so one
    // caller's auth failure must not open a server-wide circuit breaker.
    const useCircuitBreaker = !serverRequiresForwardedHeaders(params);
    const permit = useCircuitBreaker
      ? this.connectionCircuitBreaker.tryAcquire(params.uuid)
      : { allowed: true, isProbe: false };
    if (!permit.allowed) {
      logger.debug(
        `Skipping connection for server ${params.name} (${params.uuid}) - circuit breaker open${
          permit.retryAfterMs && permit.retryAfterMs > 0
            ? ` (retry in ${Math.ceil(permit.retryAfterMs / 1000)}s)`
            : " (probe in flight)"
        }`,
      );
      return undefined;
    }

    // Reserve global and per-server capacity synchronously before the first await.
    if (!this.reserveConnection(params.uuid)) {
      if (useCircuitBreaker && permit.isProbe) {
        this.connectionCircuitBreaker.releaseProbe(params.uuid);
      }
      logger.warn(
        `Skipping connection for server ${params.name} (${params.uuid}) - connection capacity reached`,
      );
      return undefined;
    }

    const generation = this.serverConnectionGenerations[params.uuid] ?? 0;
    let probeSettled = false;
    try {
      logger.info(
        `Creating new connection for server ${params.name} (${params.uuid}) with namespace: ${namespaceUuid || "none"}`,
      );
      metamcpLogStore.addLog(
        params.name,
        "info",
        `Creating new connection for namespace ${namespaceUuid || "none"}`,
      );

      const connectedClient = await connectMetaMcpClient(
        params,
        (exitCode, signal) => {
          logger.info(
            `Crash handler callback called for server ${params.name} (${params.uuid}) with namespace: ${namespaceUuid || "none"}`,
          );

          // Handle process crash - always set up crash handler
          if (namespaceUuid) {
            // If we have a namespace context, use it
            this.handleServerCrash(
              params.uuid,
              namespaceUuid,
              exitCode,
              signal,
            ).catch((error) => {
              logger.error(
                `Error handling server crash for ${params.uuid} in ${namespaceUuid}:`,
                error,
              );
            });
          } else {
            // If no namespace context, still track the crash globally
            this.handleServerCrashWithoutNamespace(
              params.uuid,
              exitCode,
              signal,
            ).catch((error) => {
              logger.error(
                `Error handling server crash for ${params.uuid} (no namespace):`,
                error,
              );
            });
          }
        },
      );
      const isCurrentGeneration =
        (this.serverConnectionGenerations[params.uuid] ?? 0) === generation;

      if (!connectedClient) {
        if (useCircuitBreaker && isCurrentGeneration) {
          probeSettled = true;
          const state = this.connectionCircuitBreaker.recordFailure(
            params.uuid,
          );
          logger.warn(
            `Circuit breaker opened for server ${params.name} (${params.uuid}) after ${state.consecutiveFailures} consecutive failure(s); backing off for ${Math.round(state.delayMs / 1000)}s`,
          );
        }
        return undefined;
      }

      if (!isCurrentGeneration) {
        await connectedClient.cleanup().catch((error) => {
          logger.error(
            `Error cleaning up stale connection for ${params.uuid}:`,
            error,
          );
        });
        return undefined;
      }

      if (useCircuitBreaker) {
        probeSettled = true;
        this.connectionCircuitBreaker.recordSuccess(params.uuid);
      }

      return connectedClient;
    } catch (error) {
      const isCurrentGeneration =
        (this.serverConnectionGenerations[params.uuid] ?? 0) === generation;
      if (useCircuitBreaker && isCurrentGeneration) {
        probeSettled = true;
        const state = this.connectionCircuitBreaker.recordFailure(params.uuid);
        logger.warn(
          `Circuit breaker opened for server ${params.name} (${params.uuid}) after ${state.consecutiveFailures} consecutive failure(s); backing off for ${Math.round(state.delayMs / 1000)}s`,
        );
      }
      throw error;
    } finally {
      if (useCircuitBreaker && permit.isProbe && !probeSettled) {
        this.connectionCircuitBreaker.releaseProbe(params.uuid);
      }
      this.releaseConnectionReservation(params.uuid);
    }
  }

  /**
   * Create an idle session for a server (blocking version for initial setup)
   */
  private async createIdleSession(
    serverUuid: string,
    params: ServerParameters,
    namespaceUuid?: string,
  ): Promise<void> {
    if (this.disabledServers.has(serverUuid)) return;

    // Don't create if we already have an idle session or are already creating one.
    // Both checks are synchronous (before any await) so they act as a pre-await
    // mutex, matching the pattern used by createIdleSessionAsync.
    if (
      this.idleSessions[serverUuid] ||
      this.creatingIdleSessions.has(serverUuid)
    ) {
      return;
    }

    // Don't create if at per-server cap
    if (!this.canCreateConnectionForServer(serverUuid)) {
      return;
    }

    this.creatingIdleSessions.add(serverUuid);
    const generation = this.serverConnectionGenerations[serverUuid] ?? 0;

    try {
      const newClient = await withBackendConnectionConcurrency(() =>
        this.createNewConnection(params, namespaceUuid),
      );
      if (newClient) {
        const currentGeneration =
          this.serverConnectionGenerations[serverUuid] ?? 0;
        if (
          !this.idleSessions[serverUuid] &&
          currentGeneration === generation
        ) {
          this.idleSessions[serverUuid] = newClient;
          logger.info(`Created idle session for server ${serverUuid}`);
          metamcpLogStore.addLog(
            params.name,
            "info",
            `Created idle session for server ${serverUuid}`,
          );
        } else {
          // Either a concurrent call already stored an idle session, or
          // invalidateIdleSession() bumped the generation while we were awaiting,
          // meaning our result is stale. Discard it.
          newClient.cleanup().catch((error) => {
            logger.error(
              `Error cleaning up duplicate idle session for ${serverUuid}:`,
              error,
            );
          });
        }
      }
    } finally {
      // Only release the guard if we're still the current creation for this
      // server. If the generation was bumped while we were awaiting (e.g. by
      // invalidateIdleSession), the guard now belongs to the newer creation
      // and must not be removed here.
      if ((this.serverConnectionGenerations[serverUuid] ?? 0) === generation) {
        this.creatingIdleSessions.delete(serverUuid);
      }
    }
  }

  /**
   * Create an idle session for a server asynchronously (non-blocking)
   */
  private createIdleSessionAsync(
    serverUuid: string,
    params: ServerParameters,
    namespaceUuid?: string,
  ): void {
    if (this.disabledServers.has(serverUuid)) return;

    // Don't create if we already have an idle session or are already creating one
    if (
      this.idleSessions[serverUuid] ||
      this.creatingIdleSessions.has(serverUuid)
    ) {
      return;
    }

    // Check per-server cap before spawning a background idle
    if (!this.canCreateConnectionForServer(serverUuid)) {
      return;
    }

    // Mark that we're creating an idle session for this server
    this.creatingIdleSessions.add(serverUuid);
    const generation = this.serverConnectionGenerations[serverUuid] ?? 0;

    // Create the session in the background (fire and forget)
    withBackendConnectionConcurrency(() =>
      this.createNewConnection(params, namespaceUuid),
    )
      .then((newClient) => {
        const currentGeneration =
          this.serverConnectionGenerations[serverUuid] ?? 0;
        if (
          newClient &&
          !this.idleSessions[serverUuid] &&
          currentGeneration === generation
        ) {
          this.idleSessions[serverUuid] = newClient;
          logger.info(
            `Created background idle session for server [${params.name}] ${serverUuid}`,
          );
          metamcpLogStore.addLog(
            params.name,
            "info",
            `Created background idle session for server ${serverUuid}`,
          );
          if (namespaceUuid) {
            this.setBackgroundIdleSessionsByNamespace(
              namespaceUuid,
              new Map().set("status", "created"),
            );
          }
        } else if (newClient) {
          // Either we already have an idle session, or invalidateIdleSession()
          // bumped the generation while we were awaiting (stale result). Discard it.
          newClient.cleanup().catch((error) => {
            logger.error(
              `Error cleaning up extra idle session for ${serverUuid}:`,
              error,
            );
          });
        }
      })
      .catch((error) => {
        logger.error(
          `Error creating background idle session for ${serverUuid}:`,
          error,
        );
      })
      .finally(() => {
        // Only release the guard if we're still the current creation for this
        // server. If the generation was bumped while we were awaiting (e.g. by
        // invalidateIdleSession), the guard now belongs to the newer creation
        // and must not be removed here.
        if (
          (this.serverConnectionGenerations[serverUuid] ?? 0) === generation
        ) {
          this.creatingIdleSessions.delete(serverUuid);
        }
      });
  }

  /**
   * Ensure idle sessions exist for all servers
   */
  async ensureIdleSessions(
    serverParams: Record<string, ServerParameters>,
    namespaceUuid?: string,
  ): Promise<void> {
    const promises = Object.entries(serverParams).map(
      async ([uuid, params]) => {
        if (!this.idleSessions[uuid]) {
          await this.createIdleSession(uuid, params, namespaceUuid);
        }
      },
    );

    await Promise.allSettled(promises);
  }

  /**
   * Cleanup a session by sessionId.
   * Recycles healthy connections back to the idle pool instead of destroying them.
   */
  async cleanupSession(sessionId: string): Promise<void> {
    const activeSession = this.activeSessions[sessionId];
    if (!activeSession) return;
    const sessionConnections = Object.entries(activeSession);

    // Detach synchronously before awaiting cleanup. HTTP close/finish/delete
    // paths can overlap; deleting first makes this operation idempotent.
    for (const [serverUuid] of sessionConnections) {
      this.removeSessionConnection(sessionId, serverUuid);
    }
    delete this.activeSessions[sessionId];
    delete this.sessionTimestamps[sessionId];

    let recycled = 0;
    let destroyed = 0;
    for (const [serverUuid, client] of sessionConnections) {
      if (this.releaseConnection(client) > 0) continue;
      this.removeActiveConnection(serverUuid, client);
      if (!this.idleSessions[serverUuid]) {
        this.idleSessions[serverUuid] = client;
        recycled++;
        logger.info(
          `Recycled active connection for server ${serverUuid} to idle pool (session ${sessionId})`,
        );
      } else {
        try {
          await client.cleanup();
        } catch (error) {
          logger.error(
            `Error cleaning up extra connection for server ${serverUuid}:`,
            error,
          );
        }
        destroyed++;
      }
    }
    logger.info(
      `Cleaned up session ${sessionId} (recycled: ${recycled}, destroyed: ${destroyed})`,
    );
  }

  /**
   * Cleanup all sessions
   */
  async cleanupAll(): Promise<void> {
    // Cleanup all active sessions
    const activeSessionIds = Object.keys(this.activeSessions);
    await Promise.allSettled(
      activeSessionIds.map((sessionId) => this.cleanupSession(sessionId)),
    );

    // Cleanup all idle sessions
    await Promise.allSettled(
      Object.entries(this.idleSessions).map(async ([_uuid, client]) => {
        await client.cleanup();
      }),
    );

    // Clear all state
    this.idleSessions = {};
    this.activeSessions = {};
    this.sessionsByServer.clear();
    this.sessionTimestamps = {};
    this.serverParamsCache = {};
    this.connectionRefCounts.clear();
    this.activeClients.clear();
    this.activeClientsByServer.clear();
    this.pendingConnectionPromises.clear();

    // Bump all known generations (never reset to {}) so any in-flight idle
    // creation that started before cleanupAll() resolves with a stale value
    // and discards itself. Cover both tracked entries and UUIDs that are only
    // in creatingIdleSessions (which default to 0 and have no map entry yet).
    for (const uuid of new Set([
      ...Object.keys(this.serverConnectionGenerations),
      ...this.creatingIdleSessions,
      ...this.pendingConnectionCounts.keys(),
    ])) {
      this.serverConnectionGenerations[uuid] =
        (this.serverConnectionGenerations[uuid] ?? 0) + 1;
    }
    this.creatingIdleSessions.clear();
    this.connectionCircuitBreaker.clear();

    // Clear cleanup timer
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    // Clear health check timer
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }

    logger.info("Cleaned up all MCP server pool sessions");
  }

  /**
   * Get pool status for monitoring
   */
  getPoolStatus(): McpServerPoolStatus {
    const idle = Object.keys(this.idleSessions).length;
    const active = this.activeClients.size;

    // Calculate per-server breakdown
    const perServerCounts: Record<string, number> = {};
    for (const serverUuid of Object.keys(this.serverParamsCache)) {
      perServerCounts[serverUuid] = this.countConnectionsForServer(serverUuid);
    }

    return {
      idle,
      active,
      pending: this.pendingTotalConnections,
      maxTotalConnections: this.maxTotalConnections,
      activeSessionIds: Object.keys(this.activeSessions),
      idleServerUuids: Object.keys(this.idleSessions),
      perServerCounts,
      maxConnectionsPerServer: this.maxConnectionsPerServer,
    };
  }

  /**
   * Get total connection count (idle + active + pending)
   */
  private getTotalConnectionCount(): number {
    return (
      this.activeClients.size +
      Object.keys(this.idleSessions).length +
      this.pendingTotalConnections
    );
  }

  /**
   * Check if we can create a new connection (respects maxTotalConnections limit)
   */
  private canCreateConnection(): boolean {
    if (!Number.isFinite(this.maxTotalConnections)) {
      return true;
    }
    const total = this.getTotalConnectionCount();
    if (total >= this.maxTotalConnections) {
      logger.warn(
        `Connection limit reached: ${total}/${this.maxTotalConnections}. Refusing to create new connection.`,
      );
      return false;
    }
    return true;
  }

  /**
   * Get active session connections for a specific session (for debugging/monitoring)
   */
  getSessionConnections(
    sessionId: string,
  ): Record<string, ConnectedClient> | undefined {
    return this.activeSessions[sessionId];
  }

  /**
   * Get all active session IDs (for debugging/monitoring)
   */
  getActiveSessionIds(): string[] {
    return Object.keys(this.activeSessions);
  }

  /**
   * Get background idle sessions by namespace
   */
  getBackgroundIdleSessionsByNamespace(): Map<string, Map<string, unknown>> {
    return this.backgroundIdleSessionsByNamespace;
  }

  /**
   * Set background idle sessions by namespace
   */
  setBackgroundIdleSessionsByNamespace(
    namespaceUuid: string,
    options: Map<string, unknown>,
  ): void {
    this.backgroundIdleSessionsByNamespace.set(namespaceUuid, options);
  }

  /**
   * Drop the pooled backend connection(s) for a given serverUuid.
   *
   * Used when a backend MCP server reports our Mcp-Session-Id is unknown
   * or our transport is dead (e.g. after the backend container restarts and
   * loses its in-memory session registry, or a Watchtower swap kills the
   * socket). No replacement is created here; the next `getSession` call
   * establishes a fresh connection (and therefore a fresh backend session)
   * on demand.
   *
   * The invalidation CASCADES across every session's slot for the affected
   * serverUuid, not just the triggering session's slot, plus the idle slot.
   * When a backend container restarts, EVERY cached ConnectedClient for that
   * serverUuid is dead — stale clients left in sibling sessions' slots for
   * the same backend would defeat a single-slot invalidation: a later
   * `getSession` for one of those siblings would hand back a dead client and
   * the retry would fail with the same envelope that triggered recovery. So
   * we drop them all.
   */
  async invalidateServerConnection(
    sessionId: string,
    serverUuid: string,
    options?: InvalidateServerConnectionOptions,
  ): Promise<void> {
    const scope = options?.scope ?? "server";

    if (scope === "session") {
      const targetClient = this.activeSessions[sessionId]?.[serverUuid];
      const clientsToCleanup = new Set<ConnectedClient>();

      if (targetClient) {
        clientsToCleanup.add(targetClient);
        const sessionIds = this.sessionsByServer.get(serverUuid);
        for (const sid of sessionIds ? [...sessionIds] : []) {
          if (this.activeSessions[sid]?.[serverUuid] === targetClient) {
            this.removeSessionConnection(sid, serverUuid);
          }
        }
        this.connectionRefCounts.delete(targetClient);
        this.removeActiveConnection(serverUuid, targetClient);
      }

      // Also drop any prewarmed idle client and mark in-flight idle/connect
      // attempts stale so the immediate retry in getSession() establishes a
      // fresh backend connection instead of leasing a potentially stale
      // pre-restart client. Healthy active connections held by sibling
      // sessions remain untouched.
      this.serverConnectionGenerations[serverUuid] =
        (this.serverConnectionGenerations[serverUuid] ?? 0) + 1;
      this.creatingIdleSessions.delete(serverUuid);
      this.pendingConnectionPromises.delete(serverUuid);
      const idleClient = this.idleSessions[serverUuid];
      if (idleClient) {
        clientsToCleanup.add(idleClient);
        delete this.idleSessions[serverUuid];
        this.connectionRefCounts.delete(idleClient);
      }

      if (clientsToCleanup.size === 0) {
        return;
      }

      await Promise.allSettled(
        Array.from(clientsToCleanup, async (client) => {
          try {
            await client.cleanup();
          } catch (error) {
            logger.error(
              `Error cleaning up invalidated session connection for ${serverUuid}:`,
              error,
            );
          }
        }),
      );

      logger.warn(
        `Invalidated ${clientsToCleanup.size} pooled backend connection(s) for server ${serverUuid} (scoped to session ${sessionId})`,
      );
      return;
    }

    this.serverConnectionGenerations[serverUuid] =
      (this.serverConnectionGenerations[serverUuid] ?? 0) + 1;
    this.connectionCircuitBreaker.reset(serverUuid);
    this.pendingConnectionPromises.delete(serverUuid);
    const clients = new Set<ConnectedClient>();
    const sessionIds = this.sessionsByServer.get(serverUuid);
    for (const sid of sessionIds ? [...sessionIds] : []) {
      const client = this.activeSessions[sid]?.[serverUuid];
      if (!client) continue;
      clients.add(client);
      this.removeSessionConnection(sid, serverUuid);
    }
    const idleClient = this.idleSessions[serverUuid];
    if (idleClient) {
      clients.add(idleClient);
      delete this.idleSessions[serverUuid];
    }
    this.creatingIdleSessions.delete(serverUuid);
    for (const client of clients) {
      this.connectionRefCounts.delete(client);
      this.removeActiveConnection(serverUuid, client);
    }
    await Promise.allSettled(
      Array.from(clients, async (client) => {
        try {
          await client.cleanup();
        } catch (error) {
          logger.error(
            `Error cleaning up invalidated connection for ${serverUuid}:`,
            error,
          );
        }
      }),
    );
    logger.warn(
      `Invalidated ${clients.size} pooled backend connection(s) for server ${serverUuid} (triggered by session ${sessionId})`,
    );
  }

  /**
   * Invalidate and refresh idle session for a specific server
   * This should be called when a server's parameters (command, args, etc.) change
   */
  async invalidateIdleSession(
    serverUuid: string,
    params: ServerParameters,
    namespaceUuid?: string,
  ): Promise<void> {
    this.disabledServers.delete(serverUuid);
    this.connectionCircuitBreaker.reset(serverUuid);
    logger.info(
      `Invalidating all pooled sessions for updated server ${serverUuid}`,
    );
    this.serverParamsCache[serverUuid] = params;
    await this.invalidateServerConnection(
      "server-configuration-updated",
      serverUuid,
    );
    await this.createIdleSession(serverUuid, params, namespaceUuid);
  }

  /**
   * Invalidate and refresh idle sessions for multiple servers
   */
  async invalidateIdleSessions(
    serverParams: Record<string, ServerParameters>,
    namespaceUuid?: string,
  ): Promise<void> {
    const promises = Object.entries(serverParams).map(([serverUuid, params]) =>
      this.invalidateIdleSession(serverUuid, params, namespaceUuid),
    );

    await Promise.allSettled(promises);
  }

  /**
   * Clean up idle session for a specific server without creating a new one
   * This should be called when a server is being deleted
   */
  async cleanupIdleSession(serverUuid: string): Promise<void> {
    logger.info(
      `Cleaning up all pooled sessions for deleted server ${serverUuid}`,
    );
    this.connectionCircuitBreaker.reset(serverUuid);
    await this.invalidateServerConnection("server-deleted", serverUuid);
    delete this.serverParamsCache[serverUuid];
  }

  /**
   * Ensure idle session exists for a newly created server
   * This should be called when a new server is created
   */
  async ensureIdleSessionForNewServer(
    serverUuid: string,
    params: ServerParameters,
    namespaceUuid?: string,
  ): Promise<void> {
    logger.info(`Ensuring idle session exists for new server ${serverUuid}`);

    // Update server params cache
    this.serverParamsCache[serverUuid] = params;

    // Only create if we don't already have one
    if (
      !this.idleSessions[serverUuid] &&
      !this.creatingIdleSessions.has(serverUuid)
    ) {
      await this.createIdleSession(serverUuid, params, namespaceUuid);
    }
  }

  /**
   * Handle server process crash
   */
  async handleServerCrash(
    serverUuid: string,
    namespaceUuid: string,
    exitCode: number | null,
    signal: string | null,
  ): Promise<void> {
    logger.warn(
      `Handling server crash for ${serverUuid} in namespace ${namespaceUuid}`,
    );

    // Record the crash in the error tracker
    await serverErrorTracker.recordServerCrash(serverUuid, exitCode, signal);

    // Clean up any existing sessions for this server
    await this.cleanupServerSessions(serverUuid);
  }

  /**
   * Handle server process crash without namespace context
   * This is used when servers are created without a specific namespace
   */
  async handleServerCrashWithoutNamespace(
    serverUuid: string,
    exitCode: number | null,
    signal: string | null,
  ): Promise<void> {
    logger.warn(
      `Handling server crash for ${serverUuid} (no namespace context)`,
    );

    // Record the crash in the error tracker
    logger.info(`Recording crash for server ${serverUuid}`);
    await serverErrorTracker.recordServerCrash(serverUuid, exitCode, signal);

    // Clean up any existing sessions for this server
    await this.cleanupServerSessions(serverUuid);
  }

  /**
   * Clean up all sessions for a specific server
   */
  private async cleanupServerSessions(serverUuid: string): Promise<void> {
    this.serverConnectionGenerations[serverUuid] =
      (this.serverConnectionGenerations[serverUuid] ?? 0) + 1;
    this.connectionCircuitBreaker.recordFailure(serverUuid);
    this.pendingConnectionPromises.delete(serverUuid);
    this.creatingIdleSessions.delete(serverUuid);
    const clients = new Set<ConnectedClient>();
    const idleSession = this.idleSessions[serverUuid];
    if (idleSession) {
      clients.add(idleSession);
      delete this.idleSessions[serverUuid];
    }
    const sessionIds = this.sessionsByServer.get(serverUuid);
    for (const sessionId of sessionIds ? [...sessionIds] : []) {
      const client = this.activeSessions[sessionId]?.[serverUuid];
      if (!client) continue;
      clients.add(client);
      this.removeSessionConnection(sessionId, serverUuid);
    }
    for (const client of clients) {
      this.connectionRefCounts.delete(client);
      this.removeActiveConnection(serverUuid, client);
    }
    await Promise.allSettled(
      Array.from(clients, async (client) => {
        try {
          await client.cleanup();
        } catch (error) {
          logger.error(
            `Error cleaning up crashed server ${serverUuid}:`,
            error,
          );
        }
      }),
    );
  }

  /**
   * Check if a server is in error state
   */
  async isServerInErrorState(serverUuid: string): Promise<boolean> {
    return await serverErrorTracker.isServerInErrorState(serverUuid);
  }

  /**
   * Reset error state for a server (e.g., after manual recovery)
   */
  async resetServerErrorState(serverUuid: string): Promise<void> {
    // Reset crash attempts and error status
    this.connectionCircuitBreaker.reset(serverUuid);
    await serverErrorTracker.resetServerErrorState(serverUuid);

    logger.info(`Reset error state for server ${serverUuid}`);
  }

  /**
   * Reset all circuit breakers (e.g., on admin bulk error reset)
   */
  resetAllCircuitBreakers(): void {
    this.connectionCircuitBreaker.clear();
  }

  /**
   * Start the automatic cleanup timer for expired sessions
   */
  private startCleanupTimer(): void {
    // Check for expired sessions every 5 minutes
    this.cleanupTimer = setInterval(
      async () => {
        await this.cleanupExpiredSessions();
      },
      5 * 60 * 1000,
    ); // 5 minutes
  }

  /**
   * Clean up expired sessions based on session lifetime setting
   */
  private async cleanupExpiredSessions(): Promise<void> {
    try {
      const sessionLifetime = await configService.getSessionLifetime();

      // If session lifetime is null, sessions are infinite - skip cleanup
      if (sessionLifetime === null) {
        return;
      }

      const now = Date.now();
      const expiredSessionIds: string[] = [];

      // Find expired sessions
      for (const [sessionId, timestamp] of Object.entries(
        this.sessionTimestamps,
      )) {
        if (now - timestamp > sessionLifetime) {
          expiredSessionIds.push(sessionId);
        }
      }

      // Clean up expired sessions
      if (expiredSessionIds.length > 0) {
        logger.info(
          `Cleaning up ${expiredSessionIds.length} expired MCP server pool sessions: ${expiredSessionIds.join(", ")}`,
        );

        await Promise.allSettled(
          expiredSessionIds.map((sessionId) => this.cleanupSession(sessionId)),
        );
      }
    } catch (error) {
      logger.error("Error during automatic session cleanup:", error);
    }
  }

  /**
   * Start the health check timer for idle sessions
   */
  private startHealthCheckTimer(): void {
    // Check idle session health every 60 seconds
    this.healthCheckTimer = setInterval(async () => {
      await this.checkIdleSessionHealth();
    }, 60 * 1000); // 60 seconds
  }

  /**
   * Check health of idle sessions by pinging them.
   * Dead sessions are cleaned up and recreated.
   * Servers in ERROR state whose crash counters have been reset are retried.
   */
  private async checkIdleSessionHealth(): Promise<void> {
    const serverUuids = Object.keys(this.idleSessions);
    if (serverUuids.length === 0) {
      return;
    }

    for (const serverUuid of serverUuids) {
      const client = this.idleSessions[serverUuid];
      if (!client) continue;

      try {
        // Ping with a 5-second timeout
        await client.client.ping({ timeout: 5000 });
      } catch {
        logger.warn(
          `Idle session health check failed for server ${serverUuid}, recreating...`,
        );

        // A request may have leased this idle client while ping() was in flight.
        if (this.idleSessions[serverUuid] !== client) continue;
        delete this.idleSessions[serverUuid];
        try {
          await client.cleanup();
        } catch {
          // Already dead, ignore cleanup errors
        }

        // Reset error state so we can retry
        await serverErrorTracker.resetServerErrorState(serverUuid);

        // Recreate if we have cached params
        const params = this.serverParamsCache[serverUuid];
        if (params) {
          this.createIdleSessionAsync(serverUuid, params);
        }
      }
    }

    // Also check for servers in ERROR state that have cached params but no idle session.
    // If they were reset (e.g., on startup), we should try to recreate them.
    for (const [serverUuid, params] of Object.entries(this.serverParamsCache)) {
      if (
        !this.idleSessions[serverUuid] &&
        !this.creatingIdleSessions.has(serverUuid) &&
        !this.connectionCircuitBreaker.isOpen(serverUuid)
      ) {
        const isError =
          await serverErrorTracker.isServerInErrorState(serverUuid);
        if (!isError) {
          // Not in error and no idle session - try to create one
          this.createIdleSessionAsync(serverUuid, params);
        }
      }
    }
  }

  /**
   * Get session age in milliseconds
   */
  getSessionAge(sessionId: string): number | undefined {
    const timestamp = this.sessionTimestamps[sessionId];
    return timestamp ? Date.now() - timestamp : undefined;
  }

  /**
   * Check if a session is expired
   */
  async isSessionExpired(sessionId: string): Promise<boolean> {
    const age = this.getSessionAge(sessionId);
    if (age === undefined) return false;

    const sessionLifetime = await configService.getSessionLifetime();
    if (sessionLifetime === null) return false; // infinite sessions
    return age > sessionLifetime;
  }
}

// Create a singleton instance
export const mcpServerPool = McpServerPool.getInstance();
