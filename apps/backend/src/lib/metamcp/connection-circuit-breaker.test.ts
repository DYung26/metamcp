import { describe, expect, it } from "vitest";

import {
  ConnectionCircuitBreaker,
  formatCircuitBreakerReason,
} from "./connection-circuit-breaker";

describe("ConnectionCircuitBreaker", () => {
  it("allows connections when closed and backs off exponentially on failures", () => {
    const breaker = new ConnectionCircuitBreaker(15_000, 60_000);
    const t0 = 1_000_000;

    expect(breaker.tryAcquire("srv-1", t0)).toEqual({
      allowed: true,
      isProbe: false,
    });

    const f1 = breaker.recordFailure("srv-1", t0);
    expect(f1.consecutiveFailures).toBe(1);
    expect(f1.delayMs).toBe(15_000);
    expect(breaker.isOpen("srv-1", t0 + 5_000)).toBe(true);
    expect(breaker.tryAcquire("srv-1", t0 + 5_000)).toEqual({
      allowed: false,
      isProbe: false,
      retryAfterMs: 10_000,
    });

    // After 15s, allows exactly one half-open probe
    expect(breaker.tryAcquire("srv-1", t0 + 15_000)).toEqual({
      allowed: true,
      isProbe: true,
    });
    // Concurrent caller while probe is in flight is rejected
    expect(breaker.tryAcquire("srv-1", t0 + 15_000)).toEqual({
      allowed: false,
      isProbe: false,
      retryAfterMs: 0,
    });

    // Second failure doubles backoff to 30s
    const f2 = breaker.recordFailure("srv-1", t0 + 15_000);
    expect(f2.consecutiveFailures).toBe(2);
    expect(f2.delayMs).toBe(30_000);

    // Third failure caps at maxDelayMs (60s)
    const f3 = breaker.recordFailure("srv-1", t0 + 45_000);
    expect(f3.consecutiveFailures).toBe(3);
    expect(f3.delayMs).toBe(60_000);
  });

  it("closes immediately on success or manual reset", () => {
    const breaker = new ConnectionCircuitBreaker(15_000, 300_000);
    const t0 = 2_000_000;

    breaker.recordFailure("srv-1", t0);
    expect(breaker.isOpen("srv-1", t0 + 1_000)).toBe(true);

    breaker.recordSuccess("srv-1");
    expect(breaker.isOpen("srv-1", t0 + 1_000)).toBe(false);
    expect(breaker.tryAcquire("srv-1", t0 + 1_000)).toEqual({
      allowed: true,
      isProbe: false,
    });

    breaker.recordFailure("srv-1", t0);
    breaker.reset("srv-1");
    expect(breaker.isOpen("srv-1", t0 + 1_000)).toBe(false);
  });

  it("releases half-open probe when aborted before connecting", () => {
    const breaker = new ConnectionCircuitBreaker(15_000, 300_000);
    const t0 = 3_000_000;

    breaker.recordFailure("srv-1", t0);
    expect(breaker.tryAcquire("srv-1", t0 + 15_000)).toEqual({
      allowed: true,
      isProbe: true,
    });
    breaker.releaseProbe("srv-1");
    expect(breaker.tryAcquire("srv-1", t0 + 15_000)).toEqual({
      allowed: true,
      isProbe: true,
    });
  });

  it("reports retry-after milliseconds and formats circuit breaker reasons", () => {
    const breaker = new ConnectionCircuitBreaker(15_000, 60_000);
    const t0 = 4_000_000;

    expect(breaker.getRetryAfterMs("srv-1", t0)).toBeUndefined();
    expect(formatCircuitBreakerReason(undefined)).toBe("");

    breaker.recordFailure("srv-1", t0);
    expect(breaker.getRetryAfterMs("srv-1", t0 + 5_000)).toBe(10_000);
    expect(formatCircuitBreakerReason(10_000)).toBe(
      " (circuit breaker open; retry in 10s)",
    );
    expect(formatCircuitBreakerReason(1_200)).toBe(
      " (circuit breaker open; retry in 2s)",
    );

    // Once window elapses and no probe is in flight, ready to retry
    expect(breaker.getRetryAfterMs("srv-1", t0 + 15_000)).toBeUndefined();

    // While half-open probe is in flight, returns 0
    expect(breaker.tryAcquire("srv-1", t0 + 15_000)).toEqual({
      allowed: true,
      isProbe: true,
    });
    expect(breaker.getRetryAfterMs("srv-1", t0 + 15_000)).toBe(0);
    expect(formatCircuitBreakerReason(0)).toBe(
      " (circuit breaker probe in flight)",
    );
  });
});
