const DEFAULT_BASE_DELAY_MS = 15_000;
const DEFAULT_MAX_DELAY_MS = 300_000;

export interface CircuitBreakerEntry {
  consecutiveFailures: number;
  nextRetryAt: number;
  probeInFlight: boolean;
}

export interface CircuitBreakerPermit {
  allowed: boolean;
  isProbe: boolean;
  retryAfterMs?: number;
}

function getPositiveEnvMs(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? "");
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Per-server connection circuit breaker with exponential backoff and
 * single-flight half-open probing.
 *
 * Prevents offline or 502-ing upstream MCP servers from triggering tight
 * reconnect storms while automatically recovering as soon as the server
 * comes back online.
 */
export class ConnectionCircuitBreaker {
  private readonly entries = new Map<string, CircuitBreakerEntry>();
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;

  constructor(
    baseDelayMs: number = getPositiveEnvMs(
      "MCP_CIRCUIT_BREAKER_BASE_DELAY_MS",
      DEFAULT_BASE_DELAY_MS,
    ),
    maxDelayMs: number = getPositiveEnvMs(
      "MCP_CIRCUIT_BREAKER_MAX_DELAY_MS",
      DEFAULT_MAX_DELAY_MS,
    ),
  ) {
    this.baseDelayMs = Math.max(1_000, baseDelayMs);
    this.maxDelayMs = Math.max(this.baseDelayMs, maxDelayMs);
  }

  /**
   * Check whether a connection attempt is permitted for `serverUuid`.
   * When the backoff window has elapsed, allows a single half-open probe
   * while fast-failing concurrent callers to prevent a thundering herd.
   */
  tryAcquire(
    serverUuid: string,
    now: number = Date.now(),
  ): CircuitBreakerPermit {
    const entry = this.entries.get(serverUuid);
    if (!entry || entry.consecutiveFailures === 0) {
      return { allowed: true, isProbe: false };
    }

    if (now < entry.nextRetryAt) {
      return {
        allowed: false,
        isProbe: false,
        retryAfterMs: entry.nextRetryAt - now,
      };
    }

    if (entry.probeInFlight) {
      return {
        allowed: false,
        isProbe: false,
        retryAfterMs: 0,
      };
    }

    entry.probeInFlight = true;
    return { allowed: true, isProbe: true };
  }

  /**
   * Returns true if the circuit is currently open (in backoff or probing).
   */
  isOpen(serverUuid: string, now: number = Date.now()): boolean {
    const entry = this.entries.get(serverUuid);
    if (!entry || entry.consecutiveFailures === 0) return false;
    return now < entry.nextRetryAt || entry.probeInFlight;
  }

  /**
   * If the circuit is currently open, returns milliseconds until the next retry
   * (> 0 during backoff, 0 when a half-open probe is in flight). Returns
   * undefined when the circuit is closed or ready for a probe.
   */
  getRetryAfterMs(
    serverUuid: string,
    now: number = Date.now(),
  ): number | undefined {
    const entry = this.entries.get(serverUuid);
    if (!entry || entry.consecutiveFailures === 0) return undefined;
    if (now < entry.nextRetryAt) {
      return entry.nextRetryAt - now;
    }
    if (entry.probeInFlight) {
      return 0;
    }
    return undefined;
  }

  /**
   * Close the circuit after a successful connection.
   */
  recordSuccess(serverUuid: string): void {
    this.entries.delete(serverUuid);
  }

  /**
   * Record a connection failure and open (or extend) the backoff window.
   */
  recordFailure(
    serverUuid: string,
    now: number = Date.now(),
  ): { consecutiveFailures: number; delayMs: number; nextRetryAt: number } {
    const prev = this.entries.get(serverUuid);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const exponent = Math.min(consecutiveFailures - 1, 16);
    const delayMs = Math.min(
      this.maxDelayMs,
      this.baseDelayMs * Math.pow(2, exponent),
    );
    const nextRetryAt = now + delayMs;
    this.entries.set(serverUuid, {
      consecutiveFailures,
      nextRetryAt,
      probeInFlight: false,
    });
    return { consecutiveFailures, delayMs, nextRetryAt };
  }

  /**
   * Release a half-open probe without recording a failure (e.g. if the
   * attempt was aborted before connecting due to pool capacity).
   */
  releaseProbe(serverUuid: string): void {
    const entry = this.entries.get(serverUuid);
    if (entry) {
      entry.probeInFlight = false;
    }
  }

  /**
   * Immediately reset a server's circuit (e.g. on config update or manual reset).
   */
  reset(serverUuid: string): void {
    this.entries.delete(serverUuid);
  }

  /**
   * Clear all circuit state.
   */
  clear(): void {
    this.entries.clear();
  }
}

/**
 * Format an optional circuit-breaker retry-after value into a parenthetical
 * suffix suitable for appending to backend unavailability / re-init errors.
 */
export function formatCircuitBreakerReason(
  retryAfterMs: number | undefined,
): string {
  if (retryAfterMs === undefined) return "";
  if (retryAfterMs > 0) {
    return ` (circuit breaker open; retry in ${Math.ceil(retryAfterMs / 1000)}s)`;
  }
  return " (circuit breaker probe in flight)";
}
