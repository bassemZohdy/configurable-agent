import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BackoffLoop,
  CircuitBreaker,
  CircuitOpenError,
  HealthProbe,
  retry,
  StartupError,
  TimeoutError,
  withTimeout,
} from "../../../src/core/resilience.js";

/** Returns a sleep stub that records requested delays and resolves immediately. */
function recordingSleep(): {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  delays: number[];
} {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

describe("StartupError", () => {
  it("formats the message as port: setting: cause", () => {
    const err = new StartupError("llm", "LLM_BASE_URL", new Error("ECONNREFUSED"));
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("StartupError");
    expect(err.port).toBe("llm");
    expect(err.setting).toBe("LLM_BASE_URL");
    expect(err.message).toBe("llm: LLM_BASE_URL: ECONNREFUSED");
  });

  it("stringifies a non-Error cause", () => {
    expect(new StartupError("state", "STATE_URL", "bad url").message).toBe(
      "state: STATE_URL: bad url",
    );
  });
});

describe("retry", () => {
  it("returns the value of the first successful attempt", async () => {
    const fn = vi.fn(async () => "ok");
    await expect(retry(fn, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(1);
  });

  it("retries until success and passes the 1-based attempt number", async () => {
    const { sleep } = recordingSleep();
    const fn = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("a"))
      .mockRejectedValueOnce(new Error("b"))
      .mockResolvedValueOnce("done");
    const result = await retry(fn, {
      maxAttempts: 5,
      baseDelayMs: 10,
      maxDelayMs: 100,
      jitter: () => 1,
      sleep,
    });
    expect(result).toBe("done");
    expect(fn.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
  });

  it("rethrows the last error after maxAttempts", async () => {
    const { sleep, delays } = recordingSleep();
    const fn = vi.fn(async (attempt: number): Promise<never> => {
      throw new Error(`fail ${attempt}`);
    });
    await expect(
      retry(fn, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1, sleep }),
    ).rejects.toThrow("fail 3");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(delays).toHaveLength(2);
  });

  it("computes exponential backoff capped at maxDelayMs", async () => {
    const { sleep, delays } = recordingSleep();
    const fn = async (): Promise<never> => {
      throw new Error("x");
    };
    await expect(
      retry(fn, { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 300, jitter: () => 1, sleep }),
    ).rejects.toThrow("x");
    // jitter 1 => factor 1; 100, 200, then capped at 300, 300
    expect(delays).toEqual([100, 200, 300, 300]);
  });

  it("applies the jitter factor (0.5 + jitter / 2)", async () => {
    const { sleep, delays } = recordingSleep();
    const fn = async (): Promise<never> => {
      throw new Error("x");
    };
    await expect(
      retry(fn, { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000, jitter: () => 0, sleep }),
    ).rejects.toThrow("x");
    expect(delays).toEqual([50]);
  });

  it("stops immediately on a non-retryable error", async () => {
    const { sleep, delays } = recordingSleep();
    const fatal = new Error("auth failed");
    const fn = vi.fn(async (): Promise<never> => {
      throw fatal;
    });
    await expect(
      retry(fn, { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, isRetryable: () => false, sleep }),
    ).rejects.toBe(fatal);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it("passes each error to isRetryable", async () => {
    const { sleep } = recordingSleep();
    const isRetryable = vi.fn((err: unknown) => (err as Error).message !== "stop");
    const fn = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("again"))
      .mockRejectedValueOnce(new Error("stop"));
    await expect(
      retry(fn, { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1, isRetryable, sleep }),
    ).rejects.toThrow("stop");
    expect(isRetryable).toHaveBeenCalledTimes(2);
  });

  it("throws without calling fn when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const fn = vi.fn(async () => "never");
    await expect(
      retry(fn, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(fn).not.toHaveBeenCalled();
  });

  it("stops when the signal aborts during the backoff sleep", async () => {
    const controller = new AbortController();
    const fn = vi.fn(async (): Promise<never> => {
      throw new Error("down");
    });
    const sleep = vi.fn(async (_ms: number, signal?: AbortSignal) => {
      controller.abort(new Error("shutdown"));
      signal?.throwIfAborted();
    });
    await expect(
      retry(fn, {
        maxAttempts: 5,
        baseDelayMs: 1,
        maxDelayMs: 1,
        signal: controller.signal,
        sleep,
      }),
    ).rejects.toThrow("shutdown");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid maxAttempts", async () => {
    await expect(
      retry(async () => 1, { maxAttempts: 0, baseDelayMs: 1, maxDelayMs: 1 }),
    ).rejects.toThrow(RangeError);
  });
});

describe("CircuitBreaker", () => {
  let now: number;
  const clock = () => now;

  beforeEach(() => {
    now = 0;
  });

  it("starts closed and allows calls", () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, openMs: 100, now: clock });
    expect(cb.state).toBe("closed");
    expect(cb.allow()).toBe(true);
  });

  it("opens after failureThreshold consecutive failures", () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, openMs: 100, now: clock });
    cb.recordFailure();
    expect(cb.state).toBe("closed");
    cb.recordFailure();
    expect(cb.state).toBe("open");
    expect(cb.allow()).toBe(false);
  });

  it("a success resets the consecutive failure count", () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, openMs: 100, now: clock });
    cb.recordFailure();
    cb.recordSuccess();
    cb.recordFailure();
    expect(cb.state).toBe("closed");
  });

  it("exec rejects with CircuitOpenError while open without calling fn", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    cb.recordFailure();
    const fn = vi.fn(async () => 1);
    const err = await cb.exec(fn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("exec returns the result and records success while closed", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    await expect(cb.exec(async () => 42)).resolves.toBe(42);
    expect(cb.state).toBe("closed");
  });

  it("exec records a failure and rethrows the original error", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    const boom = new Error("boom");
    await expect(cb.exec(async () => Promise.reject(boom))).rejects.toBe(boom);
    expect(cb.state).toBe("open");
  });

  it("becomes half-open after openMs and allows exactly one trial", () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    cb.recordFailure();
    now = 99;
    expect(cb.allow()).toBe(false);
    now = 100;
    expect(cb.state).toBe("half-open");
    expect(cb.allow()).toBe(true);
    expect(cb.allow()).toBe(false);
  });

  it("closes after a successful trial and resets the failure count", () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, openMs: 100, now: clock });
    cb.recordFailure();
    cb.recordFailure();
    now = 100;
    expect(cb.allow()).toBe(true);
    cb.recordSuccess();
    expect(cb.state).toBe("closed");
    cb.recordFailure();
    expect(cb.state).toBe("closed");
  });

  it("re-opens after a failed trial and restarts the open timer", () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    cb.recordFailure();
    now = 100;
    expect(cb.allow()).toBe(true);
    cb.recordFailure();
    expect(cb.state).toBe("open");
    now = 199;
    expect(cb.allow()).toBe(false);
    now = 200;
    expect(cb.allow()).toBe(true);
  });

  it("lets only one of many concurrent callers run the half-open trial", async () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    cb.recordFailure();
    now = 100;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fn = vi.fn(async () => {
      await gate;
      return "ok";
    });
    const trial = cb.exec(fn);
    const second = cb.exec(fn).catch((e: unknown) => e);
    const third = cb.exec(fn).catch((e: unknown) => e);
    // the trial is still in flight, so the other two were rejected immediately
    expect(await second).toBeInstanceOf(CircuitOpenError);
    expect(await third).toBeInstanceOf(CircuitOpenError);
    expect(fn).toHaveBeenCalledTimes(1);
    release();
    await expect(trial).resolves.toBe("ok");
    expect(cb.state).toBe("closed");
  });

  it("reports state transitions to listeners", () => {
    const cb = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: clock });
    const listener = vi.fn();
    const unsubscribe = cb.onStateChange(listener);
    cb.recordFailure();
    now = 100;
    cb.allow();
    cb.recordSuccess();
    expect(listener.mock.calls).toEqual([
      ["open", "closed"],
      ["half-open", "open"],
      ["closed", "half-open"],
    ]);
    unsubscribe();
    cb.recordFailure();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("rejects an invalid failureThreshold", () => {
    expect(() => new CircuitBreaker({ failureThreshold: 0, openMs: 1 })).toThrow(RangeError);
  });
});

describe("HealthProbe", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls onHealthy once after healthyThreshold consecutive successes", async () => {
    const onHealthy = vi.fn();
    const probe = new HealthProbe({
      check: async () => {},
      intervalMs: 10,
      healthyThreshold: 3,
      onHealthy,
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(onHealthy).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(onHealthy).toHaveBeenCalledTimes(1);
    probe.stop();
  });

  it("keeps counting from zero after onHealthy fires", async () => {
    const onHealthy = vi.fn();
    const probe = new HealthProbe({
      check: async () => {},
      intervalMs: 10,
      healthyThreshold: 2,
      onHealthy,
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(40);
    expect(onHealthy).toHaveBeenCalledTimes(2);
    probe.stop();
  });

  it("a failure resets the success count and reports via onUnhealthy", async () => {
    const onHealthy = vi.fn();
    const onUnhealthy = vi.fn();
    let call = 0;
    const check = vi.fn(async () => {
      call += 1;
      // success, success, failure, success, success
      if (call === 3) throw new Error("flaky");
    });
    const probe = new HealthProbe({
      check,
      intervalMs: 10,
      healthyThreshold: 3,
      onHealthy,
      onUnhealthy,
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    const [reported] = onUnhealthy.mock.calls[0] ?? [];
    expect((reported as Error).message).toBe("flaky");
    // the failure reset the count, so the threshold is not yet reached after 2 successes
    expect(onHealthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(onHealthy).toHaveBeenCalledTimes(1);
    probe.stop();
  });

  it("never overlaps checks even when a check takes longer than the interval", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const probe = new HealthProbe({
      check: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 25));
        inFlight -= 1;
      },
      intervalMs: 5,
      healthyThreshold: 100,
      onHealthy: () => {},
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(200);
    probe.stop();
    await vi.runOnlyPendingTimersAsync();
    expect(maxInFlight).toBe(1);
  });

  it("keeps running after a callback throws", async () => {
    const onError = vi.fn();
    const onHealthy = vi.fn(() => {
      throw new Error("callback bug");
    });
    const check = vi.fn(async () => {});
    const probe = new HealthProbe({
      check,
      intervalMs: 10,
      healthyThreshold: 1,
      onHealthy,
      onError,
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(35);
    probe.stop();
    expect(check.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(onHealthy).toHaveBeenCalledTimes(check.mock.calls.length);
    expect(onError).toHaveBeenCalledTimes(check.mock.calls.length);
  });

  it("treats a synchronously throwing check as a failure", async () => {
    const onUnhealthy = vi.fn();
    const probe = new HealthProbe({
      check: () => {
        throw new Error("sync");
      },
      intervalMs: 10,
      healthyThreshold: 1,
      onHealthy: () => {},
      onUnhealthy,
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(10);
    probe.stop();
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
  });

  it("stop prevents further checks", async () => {
    const check = vi.fn(async () => {});
    const probe = new HealthProbe({
      check,
      intervalMs: 10,
      healthyThreshold: 1,
      onHealthy: () => {},
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(10);
    probe.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("start is idempotent", async () => {
    const check = vi.fn(async () => {});
    const probe = new HealthProbe({
      check,
      intervalMs: 10,
      healthyThreshold: 1,
      onHealthy: () => {},
    });
    probe.start();
    probe.start();
    await vi.advanceTimersByTimeAsync(10);
    probe.stop();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not run callbacks for a check that finishes after stop", async () => {
    let finish: () => void = () => {};
    const onHealthy = vi.fn();
    const probe = new HealthProbe({
      check: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      intervalMs: 10,
      healthyThreshold: 1,
      onHealthy,
    });
    probe.start();
    await vi.advanceTimersByTimeAsync(10);
    probe.stop();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(onHealthy).not.toHaveBeenCalled();
  });

  it("timers are unref'd so the probe does not keep the process alive", () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((..._args: unknown[]) => {
      return { unref } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout);
    const probe = new HealthProbe({
      check: async () => {},
      intervalMs: 10,
      healthyThreshold: 1,
      onHealthy: () => {},
    });
    probe.start();
    probe.stop();
    expect(unref).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("withTimeout", () => {
  it("resolves with the value when fn finishes in time", async () => {
    await expect(withTimeout(async () => "fast", 1000, "op")).resolves.toBe("fast");
  });

  it("rejects with TimeoutError and aborts the signal when time runs out", async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      const promise = withTimeout(
        (signal) => {
          seen = signal;
          return new Promise<never>(() => {});
        },
        50,
        "llm call",
      );
      const assertion = expect(promise).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
      expect(seen?.aborted).toBe(true);
      expect(seen?.reason).toBeInstanceOf(TimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes the label and ms in the TimeoutError message", async () => {
    vi.useFakeTimers();
    try {
      const promise = withTimeout(() => new Promise<never>(() => {}), 30, "embed");
      const assertion = expect(promise).rejects.toThrow("embed timed out after 30ms");
      await vi.advanceTimersByTimeAsync(30);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates the error thrown by fn", async () => {
    await expect(
      withTimeout(
        async () => {
          throw new Error("upstream");
        },
        1000,
        "op",
      ),
    ).rejects.toThrow("upstream");
  });

  it("aborts fn and rejects with the parent reason when the parent aborts", async () => {
    const parent = new AbortController();
    let seen: AbortSignal | undefined;
    const promise = withTimeout(
      (signal) => {
        seen = signal;
        return new Promise<never>(() => {});
      },
      10_000,
      "op",
      parent.signal,
    );
    parent.abort(new Error("user cancelled"));
    await expect(promise).rejects.toThrow("user cancelled");
    expect(seen?.aborted).toBe(true);
  });

  it("rejects immediately when the parent is already aborted", async () => {
    const parent = new AbortController();
    parent.abort(new Error("already"));
    const fn = vi.fn(async () => "never");
    await expect(withTimeout(fn, 1000, "op", parent.signal)).rejects.toThrow("already");
    expect(fn).not.toHaveBeenCalled();
  });

  it("rejects a non-positive timeout", async () => {
    await expect(withTimeout(async () => 1, 0, "op")).rejects.toThrow(RangeError);
  });
});

describe("BackoffLoop", () => {
  it("runs the task until it succeeds, reporting each failure", async () => {
    const onError = vi.fn();
    const { sleep, delays } = recordingSleep();
    const task = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("refused"))
      .mockRejectedValueOnce(new Error("refused again"))
      .mockResolvedValueOnce(undefined);
    const loop = new BackoffLoop({ task, baseDelayMs: 10, maxDelayMs: 100, onError, sleep });
    await loop.start();
    expect(task).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([10, 20]);
    expect(loop.running).toBe(false);
  });

  it("caps the delay at maxDelayMs", async () => {
    const { sleep, delays } = recordingSleep();
    const task = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("1"))
      .mockRejectedValueOnce(new Error("2"))
      .mockRejectedValueOnce(new Error("3"))
      .mockResolvedValueOnce(undefined);
    await new BackoffLoop({
      task,
      baseDelayMs: 10,
      maxDelayMs: 25,
      onError: () => {},
      sleep,
    }).start();
    expect(delays).toEqual([10, 20, 25]);
  });

  it("is running while the task retries and stops on stop()", async () => {
    const task = vi.fn(async (): Promise<void> => {
      throw new Error("down");
    });
    // sleep only resolves on abort, so the loop stays parked until stop()
    const sleep = vi.fn(
      (_ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve());
        }),
    );
    const loop = new BackoffLoop({ task, baseDelayMs: 1, maxDelayMs: 1, onError: () => {}, sleep });
    const done = loop.start();
    expect(loop.running).toBe(true);
    await vi.waitFor(() => expect(sleep).toHaveBeenCalled());
    loop.stop();
    await done;
    expect(loop.running).toBe(false);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("returns the same promise when started twice", async () => {
    const { sleep } = recordingSleep();
    const task = vi.fn(async () => {});
    const loop = new BackoffLoop({ task, baseDelayMs: 1, maxDelayMs: 1, onError: () => {}, sleep });
    const first = loop.start();
    const second = loop.start();
    expect(second).toBe(first);
    await first;
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("keeps looping when onError itself throws", async () => {
    const onError = vi.fn(() => {
      throw new Error("reporter broken");
    });
    const { sleep } = recordingSleep();
    const task = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("first"))
      .mockResolvedValueOnce(undefined);
    await new BackoffLoop({ task, baseDelayMs: 1, maxDelayMs: 1, onError, sleep }).start();
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid delay configuration", () => {
    expect(
      () =>
        new BackoffLoop({
          task: async () => {},
          baseDelayMs: -1,
          maxDelayMs: 1,
          onError: () => {},
        }),
    ).toThrow(RangeError);
  });
});

describe("StartupError secret masking", () => {
  it("masks credentials in its message and keeps the cause attached", () => {
    const cause = new Error("connect failed https://user:tok123@host/db?token=SECRETQ");
    const err = new StartupError("state", "DATABASE_URL", cause);
    expect(err.message).toBe("state: DATABASE_URL: connect failed https://***@host/db?token=***");
    expect(err.message).not.toMatch(/tok123|SECRETQ/);
    expect(err.stack ?? "").not.toMatch(/tok123|SECRETQ/);
    expect(err.cause).toBe(cause);
  });
});
