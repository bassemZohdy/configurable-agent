import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type SlmState,
  SlmSupervisor,
  type SlmSupervisorOptions,
  slmAvailable,
} from "../../../src/adapters/llm/slm-supervisor.js";
import type { LogFields, Logger, LogLevel } from "../../../src/core/ports.js";
import { StartupError } from "../../../src/core/resilience.js";

const FAKE_SERVER = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../helpers/fake-llama-server.mjs",
);

/** Logger that keeps every record in memory so tests can inspect them. */
class CapturingLogger implements Logger {
  readonly records: Array<{ level: LogLevel; msg: string; fields?: LogFields }> = [];

  debug(msg: string, f?: LogFields): void {
    this.records.push({ level: "debug", msg, fields: f });
  }
  info(msg: string, f?: LogFields): void {
    this.records.push({ level: "info", msg, fields: f });
  }
  warn(msg: string, f?: LogFields): void {
    this.records.push({ level: "warn", msg, fields: f });
  }
  error(msg: string, f?: LogFields): void {
    this.records.push({ level: "error", msg, fields: f });
  }
  child(): Logger {
    return this;
  }
  setLevel(): void {
    // Level filtering is not under test here.
  }

  /** Returns the pids announced by the fake server's startup line, in spawn order. */
  pids(): number[] {
    return this.records
      .map((r) => /pid=(\d+)/.exec(r.msg)?.[1])
      .filter((p): p is string => p !== undefined)
      .map(Number);
  }
}

/** Returns a TCP port that is currently free on 127.0.0.1. */
async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address !== null) {
          resolvePort(address.port);
        } else {
          reject(new Error("no port"));
        }
      });
    });
  });
}

/** Returns true when a process with `pid` no longer exists. */
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Polls `predicate` until it holds or the deadline passes. */
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("condition not met in time");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

const FAULT_VARS = [
  "FAKE_LLAMA_WARMUP_MS",
  "FAKE_LLAMA_CRASH_AFTER_MS",
  "FAKE_LLAMA_HANG_AFTER_MS",
];

describe("slmAvailable", () => {
  let dir: string;
  let model: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "slm-avail-"));
    model = join(dir, "model.gguf");
    await writeFile(model, "gguf");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports available when the binary is executable and the model is readable", async () => {
    const result = await slmAvailable({ binaryPath: process.execPath, modelPath: model });
    expect(result).toEqual({ available: true, missing: [] });
  });

  it("reports a missing binary by path", async () => {
    const binary = join(dir, "no-such-llama-server");
    const result = await slmAvailable({ binaryPath: binary, modelPath: model });
    expect(result.available).toBe(false);
    expect(result.missing).toHaveLength(1);
    expect(result.missing[0]).toContain(binary);
  });

  it("reports a binary that exists but is not executable", async () => {
    const binary = join(dir, "llama-server");
    await writeFile(binary, "#!/bin/sh\n");
    await chmod(binary, 0o644);
    const result = await slmAvailable({ binaryPath: binary, modelPath: model });
    expect(result.available).toBe(false);
    expect(result.missing[0]).toContain(binary);
  });

  it("reports a binary path that is a directory", async () => {
    const result = await slmAvailable({ binaryPath: dir, modelPath: model });
    expect(result.available).toBe(false);
    expect(result.missing[0]).toContain(dir);
  });

  it("reports a missing model by path", async () => {
    const missing = join(dir, "absent.gguf");
    const result = await slmAvailable({ binaryPath: process.execPath, modelPath: missing });
    expect(result.available).toBe(false);
    expect(result.missing).toHaveLength(1);
    expect(result.missing[0]).toContain(missing);
  });

  it("reports both entries when the binary and the model are missing", async () => {
    const binary = join(dir, "nope-bin");
    const missing = join(dir, "nope.gguf");
    const result = await slmAvailable({ binaryPath: binary, modelPath: missing });
    expect(result.available).toBe(false);
    expect(result.missing).toHaveLength(2);
  });
});

describe("SlmSupervisor", () => {
  let dir: string;
  let model: string;
  let port: number;
  let logger: CapturingLogger;
  let supervisors: SlmSupervisor[];
  let savedEnv: Record<string, string | undefined>;

  /** Builds a supervisor for the fake server with short timings. */
  function make(overrides: Partial<SlmSupervisorOptions> = {}): SlmSupervisor {
    const sup = new SlmSupervisor({
      binaryPath: process.execPath,
      binaryArgs: [FAKE_SERVER],
      modelPath: model,
      port,
      contextSize: 512,
      threads: 2,
      startupTimeoutMs: 5000,
      healthIntervalMs: 50,
      healthTimeoutMs: 300,
      healthFailureThreshold: 3,
      restart: { baseDelayMs: 50, maxDelayMs: 200 },
      logger,
      ...overrides,
    });
    supervisors.push(sup);
    return sup;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "slm-sup-"));
    model = join(dir, "model.gguf");
    await writeFile(model, "gguf");
    port = await freePort();
    logger = new CapturingLogger();
    supervisors = [];
    savedEnv = Object.fromEntries(FAULT_VARS.map((k) => [k, process.env[k]]));
    for (const k of FAULT_VARS) {
      delete process.env[k];
    }
  });

  afterEach(async () => {
    for (const sup of supervisors) {
      await sup.stop(500);
    }
    for (const k of FAULT_VARS) {
      const value = savedEnv[k];
      if (value === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = value;
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("builds its base URL from the port and starts in the stopped state", () => {
    const sup = make();
    expect(sup.baseUrl).toBe(`http://127.0.0.1:${port}/v1`);
    expect(sup.state()).toBe("stopped");
    expect(sup.restarts()).toBe(0);
  });

  it("waits through the warm-up and reaches running, then serves chat requests", async () => {
    process.env.FAKE_LLAMA_WARMUP_MS = "300";
    const sup = make();
    const started = Date.now();
    await sup.start();
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(sup.state()).toBe("running");

    const res = await fetch(`${sup.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe("slm: hello");
  });

  it("forwards child output to the logger at debug with component slm", async () => {
    const sup = make();
    await sup.start();
    const forwarded = logger.records.filter((r) => r.fields?.stream !== undefined);
    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded.every((r) => r.level === "debug" && r.fields?.component === "slm")).toBe(true);
    expect(forwarded.some((r) => r.msg.includes("listening="))).toBe(true);
  });

  it("fails with StartupError naming the binary when it is missing", async () => {
    const binary = join(dir, "missing-llama-server");
    const sup = make({ binaryPath: binary, binaryArgs: undefined });
    const err = await sup.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).port).toBe("llm");
    expect((err as StartupError).setting).toBe("llm.slm");
    expect((err as Error).message).toContain(binary);
    expect(sup.state()).toBe("failed");
  });

  it("fails with StartupError naming the model when it is missing", async () => {
    const missing = join(dir, "absent.gguf");
    const sup = make({ modelPath: missing });
    const err = await sup.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as Error).message).toContain(missing);
    expect(sup.state()).toBe("failed");
    expect(logger.pids()).toHaveLength(0);
  });

  it("fails with StartupError when the child exits before becoming healthy", async () => {
    process.env.FAKE_LLAMA_WARMUP_MS = "10000";
    process.env.FAKE_LLAMA_CRASH_AFTER_MS = "100";
    const sup = make();
    const err = await sup.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as Error).message).toMatch(/exited/);
    expect(sup.state()).toBe("failed");
  });

  it("kills the child and fails when the model does not become healthy in time", async () => {
    process.env.FAKE_LLAMA_WARMUP_MS = "60000";
    const sup = make({ startupTimeoutMs: 400 });
    const err = await sup.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as Error).message).toMatch(/400ms/);
    expect(sup.state()).toBe("failed");
    const [pid] = logger.pids();
    expect(pid).toBeDefined();
    await waitFor(() => isGone(pid as number));
  });

  it("restarts after a crash, serves requests again and counts the restart", async () => {
    process.env.FAKE_LLAMA_CRASH_AFTER_MS = "400";
    const sup = make();
    // Clear the fault before the respawn so only the first child crashes. The listener runs
    // synchronously on the transition to restarting, well before the backoff timer fires.
    sup.onStateChange((state) => {
      if (state === "restarting") {
        delete process.env.FAKE_LLAMA_CRASH_AFTER_MS;
      }
    });
    await sup.start();
    await waitFor(() => sup.restarts() === 1 && sup.state() === "running");

    const models = await fetch(`${sup.baseUrl}/models`);
    expect(models.status).toBe(200);
    expect(sup.restarts()).toBe(1);
  });

  it("detects a hung server through the health poll, kills it and restarts", async () => {
    process.env.FAKE_LLAMA_HANG_AFTER_MS = "300";
    const sup = make();
    sup.onStateChange((state) => {
      if (state === "restarting") {
        delete process.env.FAKE_LLAMA_HANG_AFTER_MS;
      }
    });
    await sup.start();
    const [firstPid] = logger.pids();
    expect(firstPid).toBeDefined();

    await waitFor(() => sup.restarts() === 1 && sup.state() === "running");
    await waitFor(() => isGone(firstPid as number));
    expect(logger.pids().length).toBeGreaterThanOrEqual(2);
  });

  it("stop() terminates the child, leaves no restart behind and removes the exit hook", async () => {
    const exitListenersBefore = process.listenerCount("exit");
    const sup = make();
    await sup.start();
    const [pid] = logger.pids();
    expect(pid).toBeDefined();
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1);

    await sup.stop();
    expect(isGone(pid as number)).toBe(true);
    expect(sup.state()).toBe("stopped");
    expect(process.listenerCount("exit")).toBe(exitListenersBefore);

    await new Promise((r) => setTimeout(r, 400));
    expect(sup.restarts()).toBe(0);
    expect(sup.state()).toBe("stopped");
    expect(logger.pids()).toHaveLength(1);
  });

  it("stop() is safe to call on a supervisor that never started", async () => {
    const sup = make();
    await expect(sup.stop()).resolves.toBeUndefined();
    expect(sup.state()).toBe("stopped");
  });

  it("emits each state transition once, in order, to subscribed listeners", async () => {
    process.env.FAKE_LLAMA_CRASH_AFTER_MS = "400";
    const sup = make();
    const seen: Array<{ state: SlmState; detail?: string }> = [];
    const unsubscribe = sup.onStateChange((state, detail) => {
      seen.push({ state, detail });
      if (state === "restarting") {
        delete process.env.FAKE_LLAMA_CRASH_AFTER_MS;
      }
    });
    await sup.start();
    await waitFor(() => sup.restarts() === 1 && sup.state() === "running");
    await sup.stop();
    expect(seen.map((s) => s.state)).toEqual([
      "starting",
      "running",
      "restarting",
      "running",
      "stopped",
    ]);
    expect(seen[2]?.detail).toBeDefined();

    unsubscribe();
    await sup.start();
    expect(seen).toHaveLength(5);
  });

  it("does not notify listeners that were unsubscribed", async () => {
    const sup = make();
    const seen: SlmState[] = [];
    const unsubscribe = sup.onStateChange((state) => seen.push(state));
    unsubscribe();
    await sup.start();
    await sup.stop();
    expect(seen).toEqual([]);
  });
});
