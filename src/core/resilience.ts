import { maskUrlsInText } from "./mask.js";

/**
 * Deterministic resilience primitives: retry with backoff, a circuit breaker, a
 * health probe, timeouts and a reconnect loop. No LLM is involved in any of them.
 *
 * Time is injectable (`now`, `sleep`) so tests can run without real waiting.
 */

/** Sleeps for `ms` milliseconds, rejecting with the abort reason if `signal` aborts first. */
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

/**
 * Raised when a configured port is invalid or unreachable at startup. The process
 * should exit non-zero when it sees this.
 */
export class StartupError extends Error {
  /** Port that failed, such as `llm` or `state`. */
  readonly port: string;
  /** Configuration setting that caused the failure, such as an environment variable name. */
  readonly setting: string;

  /**
   * @param port Port that failed.
   * @param setting Setting that is invalid or points to an unreachable service.
   * @param cause Underlying error or message.
   */
  constructor(port: string, setting: string, cause: unknown) {
    super(maskUrlsInText(`${port}: ${setting}: ${describeError(cause)}`), { cause });
    this.name = "StartupError";
    this.port = port;
    this.setting = setting;
  }
}

/** Raised by {@link withTimeout} when the operation does not finish in time. */
export class TimeoutError extends Error {
  /** Label of the timed operation. */
  readonly label: string;
  /** Time limit that was exceeded, in milliseconds. */
  readonly ms: number;

  /**
   * @param label Name of the operation, used in the message.
   * @param ms Time limit that was exceeded.
   */
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "TimeoutError";
    this.label = label;
    this.ms = ms;
  }
}

/** Raised by {@link CircuitBreaker.exec} while the circuit does not accept calls. */
export class CircuitOpenError extends Error {
  /** Creates the error with a fixed message. */
  constructor() {
    super("circuit is open; call rejected without running");
    this.name = "CircuitOpenError";
  }
}

/** Options for {@link retry}. */
export interface RetryOptions {
  /** Total attempts including the first. Must be at least 1. */
  maxAttempts: number;
  /** Delay before the first retry, in milliseconds. */
  baseDelayMs: number;
  /** Upper bound of the delay before jitter, in milliseconds. */
  maxDelayMs: number;
  /** Returns a value in [0, 1]. Defaults to `Math.random`. */
  jitter?: () => number;
  /** Decides whether an error should be retried. Defaults to retrying everything. */
  isRetryable?: (err: unknown) => boolean;
  /** Stops retrying when aborted. */
  signal?: AbortSignal;
  /** Replaces the real sleep, for tests. */
  sleep?: SleepFn;
}

/**
 * Runs `fn` until it succeeds, backing off exponentially between failures.
 *
 * The delay before retry `n` is `min(maxDelayMs, baseDelayMs * 2^(n-1)) * (0.5 + jitter / 2)`.
 * The last error is rethrown when attempts run out. A non-retryable error or an abort
 * stops immediately.
 *
 * @param fn Operation to run; receives the 1-based attempt number.
 * @param opts Retry policy.
 * @returns The value of the first successful attempt.
 * @throws RangeError when the options are invalid.
 * @throws The last error from `fn`, or the abort reason when `signal` aborts.
 */
export async function retry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions,
): Promise<T> {
  assertAtLeast("maxAttempts", opts.maxAttempts, 1);
  assertAtLeast("baseDelayMs", opts.baseDelayMs, 0);
  assertAtLeast("maxDelayMs", opts.maxDelayMs, 0);
  const jitter = opts.jitter ?? Math.random;
  const isRetryable = opts.isRetryable ?? (() => true);
  const sleep = opts.sleep ?? sleepFor;
  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= opts.maxAttempts || !isRetryable(err) || opts.signal?.aborted) {
        throw err;
      }
      const factor = 0.5 + jitter() / 2;
      const delay = backoffDelay(attempt, opts.baseDelayMs, opts.maxDelayMs) * factor;
      await sleep(delay, opts.signal);
    }
  }
}

/** Circuit states. */
export type BreakerState = "closed" | "open" | "half-open";

/** Options for {@link CircuitBreaker}. */
export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit. Must be at least 1. */
  failureThreshold: number;
  /** How long the circuit stays open before allowing one trial call, in milliseconds. */
  openMs: number;
  /** Returns the current time in milliseconds. Defaults to `Date.now`. */
  now?: () => number;
}

/** Listener for breaker transitions: receives the new state and the previous one. */
export type BreakerListener = (to: BreakerState, from: BreakerState) => void;

/**
 * Fails fast after repeated failures and probes recovery with a single trial call.
 *
 * - closed: calls pass; consecutive failures are counted and a success resets the count.
 * - open: calls are rejected until `openMs` has passed.
 * - half-open: exactly one trial call is allowed. Success closes the circuit; failure
 *   re-opens it and restarts the timer.
 */
export class CircuitBreaker {
  private readonly opts: Required<CircuitBreakerOptions>;
  private current: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private readonly listeners = new Set<BreakerListener>();

  /**
   * @param opts Thresholds and optional clock.
   * @throws RangeError when `failureThreshold` is below 1 or `openMs` is negative.
   */
  constructor(opts: CircuitBreakerOptions) {
    assertAtLeast("failureThreshold", opts.failureThreshold, 1);
    assertAtLeast("openMs", opts.openMs, 0);
    this.opts = { now: Date.now, ...opts };
  }

  /** Current state. An open circuit whose timer has elapsed reports half-open. */
  get state(): BreakerState {
    this.refresh();
    return this.current;
  }

  /**
   * Decides whether a call may proceed. In the half-open state only the first caller
   * is allowed; later callers are refused until that trial finishes.
   * @returns true when the caller may run its operation.
   */
  allow(): boolean {
    this.refresh();
    if (this.current === "closed") {
      return true;
    }
    if (this.current === "half-open" && !this.trialInFlight) {
      this.trialInFlight = true;
      return true;
    }
    return false;
  }

  /** Records a successful call: closes the circuit and resets the failure count. */
  recordSuccess(): void {
    this.failures = 0;
    this.trialInFlight = false;
    this.transition("closed");
  }

  /** Records a failed call: may open the circuit, or re-open it after a failed trial. */
  recordFailure(): void {
    this.refresh();
    this.failures += 1;
    if (
      this.current === "half-open" ||
      (this.current === "closed" && this.failures >= this.opts.failureThreshold)
    ) {
      this.open();
    }
  }

  /**
   * Runs `fn` through the breaker, recording its outcome.
   * @param fn Operation to guard.
   * @returns The result of `fn`.
   * @throws CircuitOpenError when the call is refused; otherwise the error from `fn`.
   */
  async exec<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.allow()) {
      throw new CircuitOpenError();
    }
    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure();
      throw err;
    }
  }

  /**
   * Subscribes to state transitions.
   * @param listener Called with the new and previous state.
   * @returns A function that removes the subscription.
   */
  onStateChange(listener: BreakerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private open(): void {
    this.openedAt = this.opts.now();
    this.trialInFlight = false;
    this.transition("open");
  }

  private refresh(): void {
    if (this.current === "open" && this.opts.now() - this.openedAt >= this.opts.openMs) {
      this.transition("half-open");
    }
  }

  private transition(to: BreakerState): void {
    if (this.current === to) {
      return;
    }
    const from = this.current;
    this.current = to;
    for (const listener of this.listeners) {
      listener(to, from);
    }
  }
}

/** Options for {@link HealthProbe}. */
export interface HealthProbeOptions {
  /** Performs one health check. Rejects or throws when unhealthy. */
  check: () => Promise<void>;
  /** Delay between the end of one check and the start of the next, in milliseconds. */
  intervalMs: number;
  /** Consecutive successes required before `onHealthy` fires. Must be at least 1. */
  healthyThreshold: number;
  /** Called when the healthy threshold is reached. */
  onHealthy: () => void;
  /** Called with the error of each failed check. */
  onUnhealthy?: (err: unknown) => void;
  /** Called when a callback throws. Defaults to `console.error`. */
  onError?: (err: unknown) => void;
}

/**
 * Runs a health check on a fixed delay. Checks never overlap because the next one is
 * scheduled only after the previous one settles. Timers are unref'd so the probe does
 * not keep the process alive.
 */
export class HealthProbe {
  private readonly opts: HealthProbeOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private successes = 0;

  /**
   * @param opts Check, timing and callbacks.
   * @throws RangeError when `intervalMs` is negative or `healthyThreshold` is below 1.
   */
  constructor(opts: HealthProbeOptions) {
    assertAtLeast("intervalMs", opts.intervalMs, 0);
    assertAtLeast("healthyThreshold", opts.healthyThreshold, 1);
    this.opts = opts;
  }

  /** Starts the probe. Calling it while running has no effect. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.schedule();
  }

  /** Stops the probe. A check already in flight finishes without invoking callbacks. */
  stop(): void {
    this.running = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, this.opts.intervalMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    let failure: { error: unknown } | undefined;
    try {
      await this.opts.check();
    } catch (error) {
      failure = { error };
    }
    if (!this.running) {
      return;
    }
    if (failure === undefined) {
      this.recordSuccess();
    } else {
      this.recordFailure(failure.error);
    }
    if (this.running) {
      this.schedule();
    }
  }

  private recordSuccess(): void {
    this.successes += 1;
    if (this.successes >= this.opts.healthyThreshold) {
      this.successes = 0;
      this.invoke(() => this.opts.onHealthy());
    }
  }

  private recordFailure(error: unknown): void {
    this.successes = 0;
    const onUnhealthy = this.opts.onUnhealthy;
    if (onUnhealthy !== undefined) {
      this.invoke(() => onUnhealthy(error));
    }
  }

  private invoke(callback: () => void): void {
    try {
      callback();
    } catch (err) {
      this.reportError(err);
    }
  }

  private reportError(err: unknown): void {
    const sink = this.opts.onError ?? ((e: unknown) => console.error(e));
    try {
      sink(err);
    } catch (secondary) {
      console.error(secondary);
    }
  }
}

/**
 * Runs `fn` with a time limit. On timeout the signal passed to `fn` is aborted with a
 * {@link TimeoutError} and the promise rejects with it. If `parent` aborts, `fn` is aborted
 * with the parent's reason and the promise rejects with that reason.
 *
 * @param fn Operation that receives the signal to honour.
 * @param ms Time limit in milliseconds. Must be positive.
 * @param label Name of the operation, used in the timeout message.
 * @param parent Optional outer signal that cancels the operation.
 * @returns The result of `fn`.
 * @throws RangeError when `ms` is not positive.
 * @throws TimeoutError when the limit is exceeded.
 */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
  parent?: AbortSignal,
): Promise<T> {
  if (!(ms > 0) || !Number.isFinite(ms)) {
    throw new RangeError(`ms must be a positive finite number, got ${ms}`);
  }
  parent?.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new TimeoutError(label, ms);
      controller.abort(err);
      reject(err);
    }, ms);
    if (parent !== undefined) {
      onParentAbort = () => {
        controller.abort(parent.reason);
        reject(parent.reason);
      };
      parent.addEventListener("abort", onParentAbort, { once: true });
    }
  });
  try {
    return await Promise.race([fn(controller.signal), cancelled]);
  } finally {
    clearTimeout(timer);
    if (parent !== undefined && onParentAbort !== undefined) {
      parent.removeEventListener("abort", onParentAbort);
    }
  }
}

/** Options for {@link BackoffLoop}. */
export interface BackoffLoopOptions {
  /** Operation to repeat until it succeeds. */
  task: () => Promise<void>;
  /** Delay after the first failure, in milliseconds. */
  baseDelayMs: number;
  /** Upper bound of the delay, in milliseconds. */
  maxDelayMs: number;
  /** Called with each failure and its 1-based failure count. */
  onError: (err: unknown, failures: number) => void;
  /** Replaces the real sleep, for tests. */
  sleep?: SleepFn;
}

/**
 * Repeats a task until it succeeds, sleeping with capped exponential backoff between
 * failures. Used for reconnect loops.
 */
export class BackoffLoop {
  private readonly opts: BackoffLoopOptions;
  private controller: AbortController | undefined;
  private current: Promise<void> | undefined;

  /**
   * @param opts Task, delays and failure reporter.
   * @throws RangeError when a delay is negative.
   */
  constructor(opts: BackoffLoopOptions) {
    assertAtLeast("baseDelayMs", opts.baseDelayMs, 0);
    assertAtLeast("maxDelayMs", opts.maxDelayMs, 0);
    this.opts = opts;
  }

  /** True while the loop is retrying and has not been stopped or succeeded. */
  get running(): boolean {
    return this.controller !== undefined && !this.controller.signal.aborted;
  }

  /**
   * Starts the loop. Returns the running promise if the loop is already running.
   * @returns A promise that resolves when the task succeeds or the loop is stopped.
   */
  start(): Promise<void> {
    if (this.current !== undefined && this.running) {
      return this.current;
    }
    const controller = new AbortController();
    this.controller = controller;
    const run = this.run(controller.signal).finally(() => {
      if (this.controller === controller) {
        this.controller = undefined;
      }
    });
    this.current = run;
    return run;
  }

  /** Stops the loop. A sleep in progress is cancelled; a task in progress is not interrupted. */
  stop(): void {
    this.controller?.abort(new Error("backoff loop stopped"));
  }

  private async run(signal: AbortSignal): Promise<void> {
    for (let failures = 1; !signal.aborted; failures++) {
      try {
        await this.opts.task();
        return;
      } catch (err) {
        this.report(err, failures);
      }
      const delay = backoffDelay(failures, this.opts.baseDelayMs, this.opts.maxDelayMs);
      try {
        await (this.opts.sleep ?? sleepFor)(delay, signal);
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        throw err;
      }
    }
  }

  private report(err: unknown, failures: number): void {
    try {
      this.opts.onError(err, failures);
    } catch (secondary) {
      console.error(secondary);
    }
  }
}

/**
 * Capped exponential delay: `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`.
 * @param attempt 1-based attempt that just failed.
 * @param baseDelayMs Delay after the first failure.
 * @param maxDelayMs Upper bound.
 * @returns Delay in milliseconds before jitter.
 */
function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  // Capping the exponent keeps the power finite for very long-running loops.
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt - 1, 52));
}

/**
 * Default sleep: resolves after `ms`, rejects with the abort reason if `signal` aborts first.
 * @param ms Delay in milliseconds.
 * @param signal Optional abort signal.
 * @returns A promise that settles when the sleep ends.
 */
function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Throws a RangeError when `value` is below `min` (also when it is NaN).
 * @param name Option name used in the message.
 * @param value Value to check.
 * @param min Smallest allowed value.
 */
function assertAtLeast(name: string, value: number, min: number): void {
  if (!(value >= min)) {
    throw new RangeError(`${name} must be at least ${min}, got ${value}`);
  }
}

/**
 * Renders an unknown error value as text for messages.
 * @param cause Error or other thrown value.
 * @returns The error message, or the stringified value.
 */
function describeError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
