import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  LlmProvider,
  Logger,
} from "../../core/ports.js";
import {
  CircuitBreaker,
  type CircuitBreakerOptions,
  CircuitOpenError,
  HealthProbe,
  type RetryOptions,
  retry,
  type SleepFn,
} from "../../core/resilience.js";
import type { StatusRegistry } from "../../core/status.js";
import { LlmHttpError } from "./openai-compatible.js";

/** Position of an endpoint in the failover order. */
export type EndpointRole = "primary" | "secondary" | "slm";

/** One endpoint in priority order. */
export interface LlmEndpoint {
  /** Role used in status, logs and the profile. */
  role: EndpointRole;
  /** Provider that serves requests for this endpoint. */
  provider: LlmProvider;
}

/** Retry policy applied on each endpoint before failing over. */
export interface ResilientRetryPolicy {
  /** Total attempts per endpoint, including the first. */
  maxAttempts: number;
  /** Delay before the first retry in milliseconds. */
  baseDelayMs: number;
  /** Upper bound of the retry delay in milliseconds. */
  maxDelayMs: number;
}

/** Options for {@link ResilientLlm}. */
export interface ResilientLlmOptions {
  /** Endpoints in priority order. At least one is required. */
  endpoints: LlmEndpoint[];
  /** Retry policy per endpoint. */
  retry: ResilientRetryPolicy;
  /** Circuit breaker policy, one breaker per endpoint. */
  breaker: Pick<CircuitBreakerOptions, "failureThreshold" | "openMs">;
  /** Health probe policy for every endpoint above the active one. */
  probe: { intervalMs: number; healthyThreshold: number };
  /** Registry that receives the `llm` capability status. */
  status: StatusRegistry;
  /** Logger for failovers and recoveries. */
  logger: Logger;
  /** Clock in milliseconds, for the breakers. Defaults to `Date.now`. */
  now?: () => number;
  /** Replaces the real sleep between retries, for tests. */
  sleep?: SleepFn;
}

/** A failed attempt on one endpoint. */
export interface EndpointFailure {
  /** Role of the endpoint. */
  role: EndpointRole;
  /** Identifier of the provider. */
  providerId: string;
  /** Message of the last error, which never contains credentials. */
  message: string;
}

/** Raised when every endpoint refused or failed a call. */
export class LlmUnavailableError extends Error {
  /** Operation that failed, such as `chat` or `embed`. */
  readonly operation: string;
  /** Failure of each endpoint that was attempted, in order. */
  readonly failures: EndpointFailure[];

  /**
   * @param operation Operation that failed.
   * @param failures Failure of each attempted endpoint.
   */
  constructor(operation: string, failures: EndpointFailure[]) {
    const detail = failures.map((f) => `${f.role} (${f.providerId}): ${f.message}`).join("; ");
    super(`LLM unavailable for ${operation}: ${detail || "no endpoint was attempted"}`);
    this.name = "LlmUnavailableError";
    this.operation = operation;
    this.failures = failures;
  }
}

/** Listener for changes of the active endpoint. */
export type ActiveChangeListener = (active: EndpointRole, previous: EndpointRole) => void;

/** Mutable per-endpoint state. */
interface EndpointState {
  readonly role: EndpointRole;
  readonly provider: LlmProvider;
  breaker: CircuitBreaker;
  lastError?: string;
}

/** Result of a failover loop. */
interface Served<T> {
  index: number;
  value: T;
  failures: EndpointFailure[];
}

/** A stream whose first chunk has been read, so failover is no longer possible. */
interface PrimedStream {
  endpoint: EndpointState;
  iterator: AsyncIterator<ChatChunk>;
  first: IteratorResult<ChatChunk>;
}

/**
 * Wraps an ordered list of LLM endpoints with retry, one circuit breaker per endpoint,
 * failover to the next endpoint, and health probes that return traffic to a higher-priority
 * endpoint once it is healthy again. Every switch is logged and reflected in the `llm` status.
 *
 * Failover happens only for retryable errors and open breakers. Other errors and caller
 * aborts are rethrown immediately. For streams, failover is allowed only before the first
 * chunk.
 */
export class ResilientLlm implements LlmProvider {
  /** Identifier of this wrapper. */
  readonly id = "resilient-llm";
  private readonly endpoints: EndpointState[];
  private readonly logger: Logger;
  private readonly statusRegistry: StatusRegistry;
  private readonly retryPolicy: ResilientRetryPolicy;
  private readonly breakerPolicy: Pick<CircuitBreakerOptions, "failureThreshold" | "openMs">;
  private readonly probePolicy: { intervalMs: number; healthyThreshold: number };
  private readonly now: (() => number) | undefined;
  private readonly sleep: SleepFn | undefined;
  private readonly probes = new Map<number, HealthProbe>();
  private readonly listeners = new Set<ActiveChangeListener>();
  private activeIndex = 0;
  private unavailable = false;

  /**
   * @param opts Endpoints, policies, status registry and logger.
   * @throws RangeError when there are no endpoints or a policy is invalid.
   */
  constructor(opts: ResilientLlmOptions) {
    if (opts.endpoints.length === 0) {
      throw new RangeError("at least one LLM endpoint is required");
    }
    this.breakerPolicy = opts.breaker;
    this.now = opts.now;
    this.endpoints = opts.endpoints.map((endpoint) => ({
      role: endpoint.role,
      provider: endpoint.provider,
      breaker: makeBreaker(opts.breaker, opts.now),
    }));
    this.retryPolicy = opts.retry;
    this.probePolicy = opts.probe;
    this.sleep = opts.sleep;
    this.logger = opts.logger.child({ component: "llm" });
    this.statusRegistry = opts.status;
  }

  /** Model of the active endpoint. */
  get model(): string {
    return this.at(this.activeIndex).provider.model;
  }

  /**
   * Publishes the initial `llm` status: ok, with the primary as desired and active.
   */
  start(): void {
    this.publish();
  }

  /** Stops every health probe. */
  stop(): void {
    this.stopProbes(0);
  }

  /**
   * Role of the endpoint currently serving requests.
   * @returns The active role.
   */
  activeRole(): EndpointRole {
    return this.at(this.activeIndex).role;
  }

  /**
   * Prompt profile for the active endpoint: `reduced` on the local small model, else `full`.
   * @returns The profile name.
   */
  profile(): "full" | "reduced" {
    return this.activeRole() === "slm" ? "reduced" : "full";
  }

  /**
   * Subscribes to changes of the active endpoint.
   * @param listener Called with the new and previous role. A throwing listener is logged.
   * @returns A function that removes the subscription.
   */
  onActiveChange(listener: ActiveChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Performs a non-streamed chat completion with retry and failover.
   * @param req Chat request.
   * @returns The response of the endpoint that served it.
   * @throws LlmUnavailableError when every endpoint failed.
   * @throws The original error for non-retryable failures and the abort reason for aborts.
   */
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const served = await this.failover("chat", req.signal, (ep) => ep.provider.chat(req));
    this.onServed(served);
    return served.value;
  }

  /**
   * Performs a streamed chat completion. Failover happens only before the first chunk.
   * @param req Chat request.
   * @returns Async iterable of chunks from the endpoint that served the stream.
   * @throws LlmUnavailableError when every endpoint failed before the first chunk.
   */
  async *chatStream(req: ChatRequest): AsyncGenerator<ChatChunk> {
    const served = await this.failover("chat stream", req.signal, (ep) => primeStream(ep, req));
    this.onServed(served);
    const { endpoint, iterator, first } = served.value;
    try {
      for (let current = first; !current.done; current = await iterator.next()) {
        yield current.value;
      }
    } catch (err) {
      if (isRetryableError(err)) {
        endpoint.breaker.recordFailure();
      }
      throw err;
    } finally {
      await iterator.return?.();
    }
  }

  /**
   * Embeds texts with retry and failover.
   * @param texts Texts to embed.
   * @param signal Optional abort signal.
   * @returns One vector per text.
   * @throws LlmUnavailableError when every endpoint failed.
   */
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const served = await this.failover("embed", signal, (ep) => ep.provider.embed(texts, signal));
    this.onServed(served);
    return served.value;
  }

  /**
   * Succeeds when any endpoint is healthy. Breakers are not consulted.
   * @param signal Optional abort signal.
   * @throws LlmUnavailableError when no endpoint is healthy.
   */
  async health(signal?: AbortSignal): Promise<void> {
    const results = await Promise.allSettled(
      this.endpoints.map((ep) => ep.provider.health(signal)),
    );
    if (results.some((result) => result.status === "fulfilled")) {
      return;
    }
    const failures = results.map((result, index) => {
      const ep = this.at(index);
      const message = result.status === "rejected" ? describeError(result.reason) : "";
      return { role: ep.role, providerId: ep.provider.id, message };
    });
    throw new LlmUnavailableError("health", failures);
  }

  /**
   * Tries endpoints from the active one onward. Each endpoint gets retry and its breaker.
   * @param operation Operation name for logs and errors.
   * @param signal Caller's signal.
   * @param attempt Runs the operation on one endpoint.
   * @returns The first success and the failures that preceded it.
   * @throws LlmUnavailableError when every endpoint failed.
   */
  private async failover<T>(
    operation: string,
    signal: AbortSignal | undefined,
    attempt: (ep: EndpointState) => Promise<T>,
  ): Promise<Served<T>> {
    const failures: EndpointFailure[] = [];
    for (let index = this.activeIndex; index < this.endpoints.length; index++) {
      const endpoint = this.at(index);
      try {
        const value = await retry(
          () => this.guard(endpoint, () => attempt(endpoint)),
          this.retryOptions(signal),
        );
        return { index, value, failures };
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        if (!isFailoverable(err)) {
          throw err;
        }
        failures.push(this.recordFailure(endpoint, err));
      }
    }
    this.markUnavailable(operation, failures);
    throw new LlmUnavailableError(operation, failures);
  }

  /**
   * Runs one attempt through an endpoint's breaker. Retryable errors count as breaker
   * failures. Other errors mean the endpoint answered, so they count as successes.
   * @param endpoint Endpoint to guard.
   * @param fn Operation to run.
   * @returns The operation's result.
   * @throws CircuitOpenError when the breaker refuses the call.
   */
  private async guard<T>(endpoint: EndpointState, fn: () => Promise<T>): Promise<T> {
    if (!endpoint.breaker.allow()) {
      throw new CircuitOpenError();
    }
    try {
      const value = await fn();
      endpoint.breaker.recordSuccess();
      return value;
    } catch (err) {
      if (isRetryableError(err)) {
        endpoint.breaker.recordFailure();
      } else {
        endpoint.breaker.recordSuccess();
      }
      throw err;
    }
  }

  private recordFailure(endpoint: EndpointState, err: unknown): EndpointFailure {
    const message = describeError(err);
    endpoint.lastError = message;
    this.logger.warn("llm endpoint failed", {
      role: endpoint.role,
      provider: endpoint.provider.id,
      error: message,
    });
    return { role: endpoint.role, providerId: endpoint.provider.id, message };
  }

  private retryOptions(signal: AbortSignal | undefined): RetryOptions {
    return {
      maxAttempts: this.retryPolicy.maxAttempts,
      baseDelayMs: this.retryPolicy.baseDelayMs,
      maxDelayMs: this.retryPolicy.maxDelayMs,
      isRetryable: isRetryableError,
      signal,
      ...(this.sleep === undefined ? {} : { sleep: this.sleep }),
    };
  }

  /**
   * Applies the outcome of a successful call: switches endpoints when it was served below the
   * active one, and clears the unavailable state.
   * @param served Result of the failover loop.
   */
  private onServed<T>(served: Served<T>): void {
    const wasUnavailable = this.unavailable;
    this.unavailable = false;
    if (served.index > this.activeIndex) {
      this.switchTo(served.index, served.failures);
    } else if (wasUnavailable) {
      this.publish();
    }
  }

  private switchTo(index: number, failures: EndpointFailure[]): void {
    const previous = this.activeIndex;
    this.activeIndex = index;
    this.logger.warn("llm failover", {
      from: this.at(previous).role,
      to: this.at(index).role,
      cause: failures.map((f) => `${f.role}: ${f.message}`).join("; "),
    });
    this.startProbes(index);
    this.publish();
    this.emit(this.at(index).role, this.at(previous).role);
  }

  /**
   * Switches back to a higher-priority endpoint whose probe reported it healthy.
   * @param index Index of the recovered endpoint.
   */
  private recover(index: number): void {
    if (index >= this.activeIndex) {
      return;
    }
    const previous = this.activeIndex;
    const endpoint = this.at(index);
    endpoint.breaker = makeBreaker(this.breakerPolicy, this.now);
    this.activeIndex = index;
    this.stopProbes(index);
    this.logger.info("llm endpoint healthy again; switching back", {
      from: this.at(previous).role,
      to: endpoint.role,
    });
    this.publish();
    this.emit(endpoint.role, this.at(previous).role);
  }

  private markUnavailable(operation: string, failures: EndpointFailure[]): void {
    this.unavailable = true;
    this.logger.error("all llm endpoints unavailable", {
      operation,
      attempted: failures.length,
    });
    this.publish();
  }

  /** Starts a probe on every endpoint above `below` that does not have one yet. */
  private startProbes(below: number): void {
    for (let index = 0; index < below; index++) {
      if (this.probes.has(index)) {
        continue;
      }
      const endpoint = this.at(index);
      const probe = new HealthProbe({
        check: () => endpoint.provider.health(),
        intervalMs: this.probePolicy.intervalMs,
        healthyThreshold: this.probePolicy.healthyThreshold,
        onHealthy: () => this.recover(index),
        onUnhealthy: (err) =>
          this.logger.debug("llm probe failed", { role: endpoint.role, error: describeError(err) }),
        onError: (err) =>
          this.logger.error("llm probe callback failed", { error: describeError(err) }),
      });
      this.probes.set(index, probe);
      probe.start();
    }
  }

  /** Stops and forgets the probes of endpoints at or after `from`. */
  private stopProbes(from: number): void {
    for (const [index, probe] of this.probes) {
      if (index >= from) {
        probe.stop();
        this.probes.delete(index);
      }
    }
  }

  /** Writes the full `llm` status from the current state. */
  private publish(): void {
    const primary = this.at(0);
    const active = this.at(this.activeIndex);
    const degraded = this.activeIndex !== 0;
    const { state, reasons } = this.unavailable
      ? { state: "unavailable" as const, reasons: ["all LLM endpoints unavailable"] }
      : degraded
        ? {
            state: "degraded" as const,
            reasons: [
              `primary unavailable: ${primary.lastError ?? "unknown error"}; using ${active.role}`,
            ],
          }
        : { state: "ok" as const, reasons: [] };
    this.statusRegistry.set("llm", {
      desired: primary.provider.id,
      active: active.provider.id,
      state,
      reasons,
      details: { activeEndpoint: active.role, profile: this.profile() },
    });
  }

  private emit(active: EndpointRole, previous: EndpointRole): void {
    for (const listener of this.listeners) {
      try {
        listener(active, previous);
      } catch (err) {
        this.logger.error("llm active-change listener failed", { error: describeError(err) });
      }
    }
  }

  private at(index: number): EndpointState {
    const endpoint = this.endpoints[index];
    if (endpoint === undefined) {
      throw new RangeError(`no LLM endpoint at index ${index}`);
    }
    return endpoint;
  }
}

/**
 * Opens a stream and reads its first chunk, so that failover can still happen.
 * @param endpoint Endpoint to stream from.
 * @param req Chat request.
 * @returns The iterator and its first result.
 */
async function primeStream(endpoint: EndpointState, req: ChatRequest): Promise<PrimedStream> {
  const iterator = endpoint.provider.chatStream(req)[Symbol.asyncIterator]();
  const first = await iterator.next();
  return { endpoint, iterator, first };
}

/**
 * Creates a breaker with the given policy.
 * @param policy Threshold and open duration.
 * @param now Optional clock.
 * @returns A closed breaker.
 */
function makeBreaker(
  policy: Pick<CircuitBreakerOptions, "failureThreshold" | "openMs">,
  now: (() => number) | undefined,
): CircuitBreaker {
  return new CircuitBreaker({
    failureThreshold: policy.failureThreshold,
    openMs: policy.openMs,
    ...(now === undefined ? {} : { now }),
  });
}

/**
 * Tells whether an error is an endpoint fault that may succeed on retry.
 * @param err Thrown value.
 * @returns true for retryable {@link LlmHttpError}s.
 */
function isRetryableError(err: unknown): boolean {
  return err instanceof LlmHttpError && err.retryable;
}

/**
 * Tells whether a failure should move the call to the next endpoint.
 * @param err Thrown value.
 * @returns true for retryable errors and for refused calls on an open breaker.
 */
function isFailoverable(err: unknown): boolean {
  return isRetryableError(err) || err instanceof CircuitOpenError;
}

/**
 * Renders a thrown value as text.
 * @param err Thrown value.
 * @returns The error message, or the stringified value.
 */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
