/**
 * Supervises a local OpenAI-compatible inference server (llama.cpp `llama-server`) as a
 * child process: starts it, waits until it reports healthy, restarts it on crash or hang,
 * and terminates it on stop. No shell is involved and the server binds to loopback by default.
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { Logger } from "../../core/ports.js";
import {
  HealthProbe,
  retry,
  StartupError,
  TimeoutError,
  withTimeout,
} from "../../core/resilience.js";

/** Options for {@link SlmSupervisor}. Durations are in milliseconds. */
export interface SlmSupervisorOptions {
  /** Path to the `llama-server` executable. */
  binaryPath: string;
  /** Arguments placed before the generated ones. Lets tests run `node` with a script as the binary. */
  binaryArgs?: string[];
  /** Path to the GGUF model file. */
  modelPath: string;
  /** TCP port the server listens on. */
  port: number;
  /** Context window size passed as `-c`. */
  contextSize: number;
  /** Thread count passed as `-t`; omitted when undefined. */
  threads?: number;
  /** Address the server binds to. Defaults to `127.0.0.1`; a non-loopback value logs a warning. */
  host?: string;
  /** Time allowed for the model to load and `/health` to return 200. */
  startupTimeoutMs: number;
  /** Delay between liveness checks while running. */
  healthIntervalMs: number;
  /** Time limit for one `/health` request. Defaults to `max(healthIntervalMs, 1000)`. */
  healthTimeoutMs?: number;
  /** Consecutive failed health checks before the child is killed and restarted. Defaults to 3. */
  healthFailureThreshold?: number;
  /** Restart backoff. `stableMs` is how long a healthy server must run before the backoff resets; defaults to `maxDelayMs`. */
  restart: { baseDelayMs: number; maxDelayMs: number; stableMs?: number };
  /** Logger for lifecycle events and forwarded child output. */
  logger: Logger;
  /** Extra arguments appended after the generated ones. */
  extraArgs?: string[];
  /** Replaces `child_process.spawn`, for tests. */
  spawn?: typeof nodeSpawn;
  /** Replaces the global `fetch`, for tests. */
  fetch?: typeof fetch;
}

/** Lifecycle states reported by {@link SlmSupervisor.state}. */
export type SlmState = "stopped" | "starting" | "running" | "restarting" | "failed";

/** Listener for state changes. `detail` explains the transition when there is one. */
export type SlmStateListener = (state: SlmState, detail?: string) => void;

/** Port name used in {@link StartupError} for every failure of this module. */
const PORT_NAME = "llm";
/** Setting name used in {@link StartupError}. */
const SETTING_NAME = "llm.slm";
/** Logger component field attached to every record from this module. */
const COMPONENT = "slm";
/** Interval between `/health` probes while the model loads. */
const STARTUP_POLL_MS = 100;
/** Longest forwarded child output line; longer lines are cut. */
const MAX_LINE_CHARS = 4096;
/** Default time given to the child to exit after SIGTERM. */
const DEFAULT_STOP_GRACE_MS = 5000;
/** Default consecutive failed health checks before a restart. */
const DEFAULT_FAILURE_THRESHOLD = 3;
/** Hosts that keep the server off the network. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** Resolved, validated settings with defaults applied. */
interface Settings {
  binaryPath: string;
  binaryArgs: string[];
  modelPath: string;
  port: number;
  contextSize: number;
  threads: number | undefined;
  host: string;
  startupTimeoutMs: number;
  healthIntervalMs: number;
  healthTimeoutMs: number;
  healthFailureThreshold: number;
  restartBaseMs: number;
  restartMaxMs: number;
  stableMs: number;
  extraArgs: string[];
}

/**
 * Checks that the binary is an executable regular file and the model is a readable regular file.
 * @param opts Paths to check.
 * @param opts.binaryPath Path to the `llama-server` executable.
 * @param opts.modelPath Path to the model file.
 * @returns `available` is true when both checks pass; `missing` describes each failing check.
 */
export async function slmAvailable(opts: {
  binaryPath: string;
  modelPath: string;
}): Promise<{ available: boolean; missing: string[] }> {
  const missing: string[] = [];
  if (!(await isRegularFile(opts.binaryPath, constants.X_OK))) {
    missing.push(`binary not found or not executable: ${opts.binaryPath}`);
  }
  if (!(await isRegularFile(opts.modelPath, constants.R_OK))) {
    missing.push(`model not found or not readable: ${opts.modelPath}`);
  }
  return { available: missing.length === 0, missing };
}

/**
 * Runs and supervises the local inference server. Call {@link start} once before use and
 * {@link stop} on shutdown. Failures after a successful start are handled by restarting the
 * child with capped exponential backoff, and the supervisor never gives up while not stopped.
 */
export class SlmSupervisor {
  /** OpenAI-compatible base URL, such as `http://127.0.0.1:8081/v1`. */
  readonly baseUrl: string;

  private readonly cfg: Settings;
  private readonly origin: string;
  private readonly logger: Logger;
  private readonly spawnFn: typeof nodeSpawn;
  private readonly fetchFn: typeof fetch;
  private readonly listeners = new Set<SlmStateListener>();
  private current: SlmState = "stopped";
  /** Incremented whenever the child changes, so events from an old child are ignored. */
  private generation = 0;
  private child: ChildProcess | undefined;
  private startAbort: AbortController | undefined;
  private probe: HealthProbe | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private exitHookRegistered = false;
  /** Set by {@link stop} so an in-flight start does not overwrite the stopped state with `failed`. */
  private stopRequested = false;
  private restartCount = 0;
  private crashStreak = 0;
  private healthySince: number | undefined;
  private failedProbes = 0;

  /**
   * @param opts Paths, ports, timings and collaborators.
   * @throws RangeError when a port or timing is out of range.
   */
  constructor(opts: SlmSupervisorOptions) {
    this.cfg = resolveSettings(opts);
    this.logger = opts.logger;
    this.spawnFn = opts.spawn ?? nodeSpawn;
    this.fetchFn = opts.fetch ?? fetch;
    const hostPart = this.cfg.host.includes(":") ? `[${this.cfg.host}]` : this.cfg.host;
    this.origin = `http://${hostPart}:${this.cfg.port}`;
    this.baseUrl = `${this.origin}/v1`;
    if (!LOOPBACK_HOSTS.has(this.cfg.host)) {
      this.logger.warn("SLM server bound to a non-loopback host", {
        component: COMPONENT,
        host: this.cfg.host,
      });
    }
  }

  /**
   * Starts the server and waits until `/health` returns 200.
   * @returns A promise that resolves once the server is running.
   * @throws StartupError with port `llm` and setting `llm.slm` when the binary or model is
   *   missing, the child exits before becoming healthy, or the startup timeout passes. The child is killed first.
   * @throws Error when the supervisor is already starting, running or restarting.
   */
  async start(): Promise<void> {
    if (
      this.current === "starting" ||
      this.current === "running" ||
      this.current === "restarting"
    ) {
      throw new Error("SLM supervisor is already started");
    }
    this.stopRequested = false;
    const check = await slmAvailable(this.cfg);
    if (!check.available) {
      throw this.fail(
        new StartupError(PORT_NAME, SETTING_NAME, new Error(check.missing.join("; "))),
      );
    }
    this.setState("starting");
    try {
      await this.launch();
    } catch (err) {
      this.teardown();
      throw this.fail(toStartupError(err, this.cfg.startupTimeoutMs));
    }
    this.enterRunning();
  }

  /**
   * Stops the server: SIGTERM first, then SIGKILL after `graceMs`. No restart follows, and all
   * timers and the process exit hook are removed. Safe to call in any state.
   * @param graceMs Time the child gets to exit after SIGTERM before it is killed.
   * @returns A promise that resolves once the child has exited.
   */
  async stop(graceMs: number = DEFAULT_STOP_GRACE_MS): Promise<void> {
    this.stopRequested = true;
    this.stopProbe();
    this.clearRestartTimer();
    this.startAbort?.abort(new Error("SLM supervisor stopped"));
    const proc = this.invalidateChild();
    this.unregisterExitHook();
    this.setState("stopped");
    if (proc !== undefined) {
      await terminate(proc, graceMs);
    }
  }

  /**
   * Current lifecycle state.
   * @returns One of the {@link SlmState} values.
   */
  state(): SlmState {
    return this.current;
  }

  /**
   * Number of restart attempts started since the supervisor was created.
   * @returns The restart count.
   */
  restarts(): number {
    return this.restartCount;
  }

  /**
   * Subscribes to state changes. Each transition is emitted once, in order.
   * @param listener Called with the new state and an optional detail string.
   * @returns A function that removes the listener.
   */
  onStateChange(listener: SlmStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Spawns a child and waits for it to become healthy. Kills the child on failure. */
  private async launch(): Promise<void> {
    this.spawnChild();
    const abort = new AbortController();
    this.startAbort = abort;
    try {
      await withTimeout(
        (signal) =>
          retry(() => this.probeOnce(signal), {
            maxAttempts: Number.POSITIVE_INFINITY,
            baseDelayMs: STARTUP_POLL_MS,
            maxDelayMs: STARTUP_POLL_MS,
            jitter: () => 1,
            signal,
          }),
        this.cfg.startupTimeoutMs,
        "SLM startup",
        abort.signal,
      );
    } catch (err) {
      this.killChild();
      throw err;
    } finally {
      this.startAbort = undefined;
    }
  }

  /** Spawns the child process and wires its output and exit events to this supervisor. */
  private spawnChild(): void {
    const gen = ++this.generation;
    const proc = this.spawnFn(this.cfg.binaryPath, this.argv(), {
      stdio: "pipe",
      shell: false,
      windowsHide: true,
    });
    this.child = proc;
    this.registerExitHook();
    forwardLines(proc.stdout, (line) =>
      this.logger.debug(line, { component: COMPONENT, stream: "stdout" }),
    );
    forwardLines(proc.stderr, (line) =>
      this.logger.debug(line, { component: COMPONENT, stream: "stderr" }),
    );
    proc.on("error", (err) => this.onChildGone(gen, `failed to run: ${describe(err)}`));
    proc.on("exit", (code, signal) =>
      this.onChildGone(gen, `exited (code ${code ?? "none"}, signal ${signal ?? "none"})`),
    );
  }

  /** Builds the full argument list: binaryArgs, then the generated flags, then extraArgs. */
  private argv(): string[] {
    const c = this.cfg;
    return [
      ...c.binaryArgs,
      "-m",
      c.modelPath,
      "--host",
      c.host,
      "--port",
      String(c.port),
      "-c",
      String(c.contextSize),
      ...(c.threads === undefined ? [] : ["-t", String(c.threads)]),
      "-np",
      "1",
      ...c.extraArgs,
    ];
  }

  /**
   * Handles a child exit or spawn error. Ignored for children that were already replaced.
   * During startup it aborts the wait; after a successful start it schedules a restart.
   */
  private onChildGone(gen: number, detail: string): void {
    if (gen !== this.generation) {
      return;
    }
    this.child = undefined;
    const message = `llama-server ${detail}`;
    if (this.startAbort !== undefined) {
      this.startAbort.abort(
        new StartupError(PORT_NAME, SETTING_NAME, new Error(`${message} before becoming healthy`)),
      );
      return;
    }
    if (this.current === "running") {
      this.failChild(message);
    }
  }

  /** Kills the current child and schedules a restart. */
  private failChild(reason: string): void {
    this.stopProbe();
    this.killChild();
    this.scheduleRestart(reason);
  }

  /** Moves to `restarting` and arms the backoff timer for the next spawn. */
  private scheduleRestart(reason: string): void {
    if (this.healthySince !== undefined && Date.now() - this.healthySince >= this.cfg.stableMs) {
      this.crashStreak = 0;
    }
    this.healthySince = undefined;
    this.crashStreak += 1;
    const delay = backoffMs(this.crashStreak, this.cfg.restartBaseMs, this.cfg.restartMaxMs);
    this.logger.warn("SLM server stopped; scheduling restart", {
      component: COMPONENT,
      reason,
      delayMs: delay,
      attempt: this.restartCount + 1,
    });
    this.setState("restarting", `${reason}; restarting in ${delay}ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.respawn();
    }, delay);
  }

  /** Runs one restart attempt. A failed attempt schedules another one. */
  private async respawn(): Promise<void> {
    this.restartCount += 1;
    try {
      const check = await slmAvailable(this.cfg);
      if (!check.available) {
        throw new StartupError(PORT_NAME, SETTING_NAME, new Error(check.missing.join("; ")));
      }
      await this.launch();
    } catch (err) {
      if (this.current === "restarting") {
        this.scheduleRestart(`restart attempt failed: ${describe(err)}`);
      }
      return;
    }
    if (this.current === "restarting") {
      this.enterRunning();
    }
  }

  /** Starts liveness checks for a healthy child and reports `running`. */
  private enterRunning(): void {
    this.healthySince = Date.now();
    this.failedProbes = 0;
    this.probe = new HealthProbe({
      check: () => this.probeOnce(),
      intervalMs: this.cfg.healthIntervalMs,
      healthyThreshold: 1,
      onHealthy: () => this.onProbeOk(),
      onUnhealthy: (err) => this.onProbeFailed(err),
      onError: (err) =>
        this.logger.error("SLM health callback failed", {
          component: COMPONENT,
          error: describe(err),
        }),
    });
    this.probe.start();
    this.setState("running");
  }

  /** Records a healthy check. */
  private onProbeOk(): void {
    this.failedProbes = 0;
    this.healthySince ??= Date.now();
  }

  /** Records a failed check and restarts the child once the threshold is reached. */
  private onProbeFailed(err: unknown): void {
    this.failedProbes += 1;
    this.healthySince = undefined;
    this.logger.warn("SLM health check failed", {
      component: COMPONENT,
      consecutive: this.failedProbes,
      error: describe(err),
    });
    if (this.failedProbes >= this.cfg.healthFailureThreshold) {
      this.failChild(`health check failed ${this.failedProbes} times in a row`);
    }
  }

  /**
   * One `GET /health` request. Rejects unless the response is 200.
   * @param signal Optional outer signal that cancels the request.
   */
  private async probeOnce(signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(this.cfg.healthTimeoutMs);
    const res = await this.fetchFn(`${this.origin}/health`, {
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
    await res.body?.cancel();
    if (res.status !== 200) {
      throw new Error(`/health returned HTTP ${res.status}`);
    }
  }

  /** Detaches the current child so its events are ignored, and returns it. */
  private invalidateChild(): ChildProcess | undefined {
    this.generation += 1;
    const proc = this.child;
    this.child = undefined;
    return proc;
  }

  /** Detaches the current child and kills it with SIGKILL if it is still alive. */
  private killChild(): void {
    const proc = this.invalidateChild();
    if (proc !== undefined && isAlive(proc)) {
      proc.kill("SIGKILL");
    }
  }

  /** Releases everything after a failed start. */
  private teardown(): void {
    this.stopProbe();
    this.clearRestartTimer();
    this.killChild();
    this.unregisterExitHook();
  }

  /** Records a failed start and returns the error for the caller to throw. */
  private fail(err: StartupError): StartupError {
    this.logger.error("SLM failed to start", { component: COMPONENT, error: err.message });
    if (!this.stopRequested) {
      this.setState("failed", err.message);
    }
    return err;
  }

  private stopProbe(): void {
    this.probe?.stop();
    this.probe = undefined;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  /** Kills the child on process exit, as a last resort when `stop` was never called. */
  private readonly onProcessExit = (): void => {
    const proc = this.child;
    if (proc !== undefined && isAlive(proc)) {
      proc.kill("SIGKILL");
    }
  };

  private registerExitHook(): void {
    if (!this.exitHookRegistered) {
      process.on("exit", this.onProcessExit);
      this.exitHookRegistered = true;
    }
  }

  private unregisterExitHook(): void {
    if (this.exitHookRegistered) {
      process.off("exit", this.onProcessExit);
      this.exitHookRegistered = false;
    }
  }

  /** Changes the state, logs the transition and notifies listeners. Same-state calls are ignored. */
  private setState(next: SlmState, detail?: string): void {
    if (next === this.current) {
      return;
    }
    const previous = this.current;
    this.current = next;
    this.logger.info("SLM state changed", {
      component: COMPONENT,
      from: previous,
      to: next,
      ...(detail === undefined ? {} : { detail }),
    });
    for (const listener of [...this.listeners]) {
      try {
        listener(next, detail);
      } catch (err) {
        this.logger.error("SLM state listener failed", {
          component: COMPONENT,
          error: describe(err),
        });
      }
    }
  }
}

/**
 * Applies defaults and validates the options.
 * @param opts Caller options.
 * @returns Settings used by the supervisor.
 * @throws RangeError when a value is out of range.
 */
function resolveSettings(opts: SlmSupervisorOptions): Settings {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new RangeError(`port must be an integer between 1 and 65535, got ${opts.port}`);
  }
  requirePositive("startupTimeoutMs", opts.startupTimeoutMs);
  requirePositive("contextSize", opts.contextSize);
  const healthIntervalMs = opts.healthIntervalMs;
  const healthTimeoutMs = opts.healthTimeoutMs ?? Math.max(healthIntervalMs, 1000);
  requirePositive("healthTimeoutMs", healthTimeoutMs);
  const healthFailureThreshold = opts.healthFailureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  if (!Number.isInteger(healthFailureThreshold) || healthFailureThreshold < 1) {
    throw new RangeError(
      `healthFailureThreshold must be an integer of at least 1, got ${healthFailureThreshold}`,
    );
  }
  return {
    binaryPath: opts.binaryPath,
    binaryArgs: opts.binaryArgs ?? [],
    modelPath: opts.modelPath,
    port: opts.port,
    contextSize: opts.contextSize,
    threads: opts.threads,
    host: opts.host ?? "127.0.0.1",
    startupTimeoutMs: opts.startupTimeoutMs,
    healthIntervalMs,
    healthTimeoutMs,
    healthFailureThreshold,
    restartBaseMs: opts.restart.baseDelayMs,
    restartMaxMs: opts.restart.maxDelayMs,
    stableMs: opts.restart.stableMs ?? opts.restart.maxDelayMs,
    extraArgs: opts.extraArgs ?? [],
  };
}

/**
 * Throws a RangeError unless `value` is a finite number above zero.
 * @param name Option name used in the message.
 * @param value Value to check.
 */
function requirePositive(name: string, value: number): void {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw new RangeError(`${name} must be a positive finite number, got ${value}`);
  }
}

/**
 * Capped exponential backoff: `min(maxMs, baseMs * 2^(streak-1))`.
 * @param streak 1-based consecutive failure count.
 * @param baseMs Delay for the first failure.
 * @param maxMs Upper bound.
 * @returns Delay in milliseconds.
 */
function backoffMs(streak: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(streak - 1, 30));
}

/**
 * Checks that `path` is a regular file with the given access mode.
 * @param path File path.
 * @param mode `fs.constants` access flag to check.
 * @returns true when the file exists, is a regular file and the access check passes.
 */
async function isRegularFile(path: string, mode: number): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      return false;
    }
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Maps any startup failure to a {@link StartupError} with port `llm` and setting `llm.slm`.
 * @param err The failure.
 * @param startupTimeoutMs The configured startup limit, used in the timeout message.
 * @returns A StartupError.
 */
function toStartupError(err: unknown, startupTimeoutMs: number): StartupError {
  if (err instanceof StartupError) {
    return err;
  }
  if (err instanceof TimeoutError) {
    return new StartupError(
      PORT_NAME,
      SETTING_NAME,
      new Error(`model did not become healthy within ${startupTimeoutMs}ms`),
    );
  }
  return new StartupError(PORT_NAME, SETTING_NAME, err);
}

/**
 * Stops a child: SIGTERM, then SIGKILL if it has not exited within `graceMs`.
 * @param proc Child to stop.
 * @param graceMs Time to wait after SIGTERM.
 * @returns A promise that resolves once the child has exited.
 */
async function terminate(proc: ChildProcess, graceMs: number): Promise<void> {
  if (!isAlive(proc)) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const graceExpired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), graceMs);
  });
  proc.kill("SIGTERM");
  const expired = await Promise.race([exited.then(() => false), graceExpired]);
  clearTimeout(timer);
  if (expired) {
    proc.kill("SIGKILL");
    await exited;
  }
}

/**
 * True while the process has neither exited nor been killed by a signal.
 * @param proc Child process.
 * @returns Whether the process may still be running.
 */
function isAlive(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

/**
 * Forwards a stream to `onLine` one line at a time. Lines longer than the cap are cut.
 * @param stream Child output stream; ignored when null.
 * @param onLine Receives each complete line without its line ending.
 */
function forwardLines(stream: Readable | null, onLine: (line: string) => void): void {
  if (stream === null) {
    return;
  }
  stream.setEncoding("utf8");
  let pending = "";
  stream.on("data", (chunk: string) => {
    pending += chunk;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      onLine(clipLine(pending.slice(0, newline)));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE_CHARS) {
      onLine(clipLine(pending));
      pending = "";
    }
  });
  stream.on("end", () => {
    if (pending.length > 0) {
      onLine(clipLine(pending));
      pending = "";
    }
  });
}

/**
 * Removes a trailing carriage return and cuts the line to {@link MAX_LINE_CHARS}.
 * @param raw Line text.
 * @returns The cleaned line.
 */
function clipLine(raw: string): string {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}...[truncated]` : line;
}

/**
 * Renders an unknown error value as text for messages and logs.
 * @param err Error or other thrown value.
 * @returns The error message, or the stringified value.
 */
function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
