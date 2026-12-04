import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmHttpError } from "../../../src/adapters/llm/openai-compatible.js";
import {
  type EndpointRole,
  type LlmEndpoint,
  LlmUnavailableError,
  ResilientLlm,
  type ResilientLlmOptions,
} from "../../../src/adapters/llm/resilient.js";
import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  LlmProvider,
  LogFields,
  Logger,
  LogLevel,
} from "../../../src/core/ports.js";
import { StatusRegistry } from "../../../src/core/status.js";

/** Stub provider that replays scripted results and counts calls. */
class StubProvider implements LlmProvider {
  readonly model: string;
  readonly chatQueue: Array<ChatResponse | Error> = [];
  readonly streamQueue: Array<Array<ChatChunk | Error>> = [];
  readonly embedQueue: Array<number[][] | Error> = [];
  calls = 0;
  streamCalls = 0;
  healthCalls = 0;
  healthy = true;

  constructor(readonly id: string) {
    this.model = `${id}-model`;
  }

  async chat(_req: ChatRequest): Promise<ChatResponse> {
    this.calls += 1;
    const next = this.chatQueue.shift() ?? {
      content: this.id,
      toolCalls: [],
      finishReason: "stop",
    };
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }

  async *chatStream(_req: ChatRequest): AsyncGenerator<ChatChunk> {
    this.streamCalls += 1;
    const items = this.streamQueue.shift() ?? [
      { type: "text", delta: this.id },
      { type: "finish", finishReason: "stop" },
    ];
    for (const item of items) {
      if (item instanceof Error) {
        throw item;
      }
      yield item;
    }
  }

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    const next = this.embedQueue.shift() ?? texts.map(() => [1]);
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }

  async health(): Promise<void> {
    this.healthCalls += 1;
    if (!this.healthy) {
      throw new Error(`${this.id} is down`);
    }
  }
}

/**
 * Builds a retryable HTTP error for a stub endpoint.
 * @param provider Stub whose id is used as the endpoint id.
 * @returns A 503 error.
 */
function retryable(provider: StubProvider): LlmHttpError {
  return new LlmHttpError(provider.id, "HTTP 503", { status: 503, retryable: true });
}

/**
 * Builds a non-retryable HTTP error for a stub endpoint.
 * @param provider Stub whose id is used as the endpoint id.
 * @returns A 400 error.
 */
function fatal(provider: StubProvider): LlmHttpError {
  return new LlmHttpError(provider.id, "HTTP 400", { status: 400, retryable: false });
}

/** Logger that keeps every record for assertions. */
function recordingLogger(): {
  logger: Logger;
  records: Array<{ level: LogLevel; msg: string; fields?: LogFields }>;
} {
  const records: Array<{ level: LogLevel; msg: string; fields?: LogFields }> = [];
  const log =
    (level: LogLevel) =>
    (msg: string, fields?: LogFields): void => {
      records.push({ level, msg, fields });
    };
  const logger: Logger = {
    debug: log("debug"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    child: () => logger,
    setLevel: () => undefined,
  };
  return { logger, records };
}

const REQUEST: ChatRequest = { messages: [{ role: "user", content: "hi" }] };

/** Test fixture: three stub endpoints wired into a ResilientLlm with fake time. */
interface Fixture {
  primary: StubProvider;
  secondary: StubProvider;
  slm: StubProvider;
  llm: ResilientLlm;
  status: StatusRegistry;
  records: Array<{ level: LogLevel; msg: string; fields?: LogFields }>;
  clock: { t: number };
}

/**
 * Creates the fixture.
 * @param overrides Options that replace the defaults.
 * @param endpointRoles Roles to use; defaults to primary, secondary, slm.
 * @returns The wired fixture.
 */
function fixture(
  overrides: Partial<ResilientLlmOptions> = {},
  endpointRoles: EndpointRole[] = ["primary", "secondary", "slm"],
): Fixture {
  const providers = {
    primary: new StubProvider("primary"),
    secondary: new StubProvider("secondary"),
    slm: new StubProvider("slm"),
  };
  const endpoints: LlmEndpoint[] = endpointRoles.map((role) => ({
    role,
    provider: providers[role],
  }));
  const status = new StatusRegistry();
  const { logger, records } = recordingLogger();
  const clock = { t: 0 };
  const llm = new ResilientLlm({
    endpoints,
    retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 },
    breaker: { failureThreshold: 3, openMs: 60_000 },
    probe: { intervalMs: 1000, healthyThreshold: 2 },
    status,
    logger,
    now: () => clock.t,
    sleep: async () => undefined,
    ...overrides,
  });
  return { ...providers, llm, status, records, clock };
}

describe("ResilientLlm", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("requires at least one endpoint", () => {
    expect(() => fixture({ endpoints: [] }, [])).toThrow(RangeError);
  });

  it("publishes an ok status with the desired and active names on start", () => {
    const f = fixture();
    f.llm.start();
    expect(f.status.get("llm")).toEqual({
      desired: "primary",
      active: "primary",
      state: "ok",
      reasons: [],
      details: { activeEndpoint: "primary", profile: "full" },
    });
    expect(f.llm.activeRole()).toBe("primary");
    expect(f.llm.profile()).toBe("full");
    expect(f.llm.model).toBe("primary-model");
  });

  it("retries a retryable error on the same endpoint before succeeding", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), {
      content: "recovered",
      toolCalls: [],
      finishReason: "stop",
    });

    const res = await f.llm.chat(REQUEST);

    expect(res.content).toBe("recovered");
    expect(f.primary.calls).toBe(2);
    expect(f.secondary.calls).toBe(0);
    expect(f.status.get("llm")?.state).toBe("ok");
  });

  it("opens the breaker after the threshold and refuses the next attempt without calling", async () => {
    const f = fixture({
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
      breaker: { failureThreshold: 2, openMs: 60_000 },
    });
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary), retryable(f.primary));

    const res = await f.llm.chat(REQUEST);

    expect(res.content).toBe("secondary");
    expect(f.primary.calls).toBe(2);
    expect(f.secondary.calls).toBe(1);
  });

  it("fails over primary to secondary to slm with degraded status, reasons and reduced profile", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    f.secondary.chatQueue.push(retryable(f.secondary), retryable(f.secondary));

    const res = await f.llm.chat(REQUEST);

    expect(res.content).toBe("slm");
    expect(f.status.get("llm")).toEqual({
      desired: "primary",
      active: "slm",
      state: "degraded",
      reasons: ["primary unavailable: primary: HTTP 503; using slm"],
      details: { activeEndpoint: "slm", profile: "reduced" },
    });
    expect(f.llm.activeRole()).toBe("slm");
    expect(f.llm.profile()).toBe("reduced");
    expect(f.llm.model).toBe("slm-model");
    expect(f.records.some((r) => r.level === "warn" && r.msg === "llm failover")).toBe(true);

    await f.llm.chat(REQUEST);
    expect(f.primary.calls).toBe(2);
    expect(f.slm.calls).toBe(2);
  });

  it("reports the full profile while the secondary is active", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));

    const res = await f.llm.chat(REQUEST);

    expect(res.content).toBe("secondary");
    expect(f.status.get("llm")).toMatchObject({
      active: "secondary",
      state: "degraded",
      details: { activeEndpoint: "secondary", profile: "full" },
    });
  });

  it("does not fail over on a non-retryable error", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(fatal(f.primary));

    await expect(f.llm.chat(REQUEST)).rejects.toMatchObject({ status: 400, retryable: false });
    expect(f.secondary.calls).toBe(0);
    expect(f.status.get("llm")?.state).toBe("ok");
  });

  it("throws the abort reason immediately for an aborted caller without failing over", async () => {
    const f = fixture();
    f.llm.start();
    const controller = new AbortController();
    controller.abort(new Error("caller gone"));

    await expect(f.llm.chat({ ...REQUEST, signal: controller.signal })).rejects.toThrow(
      "caller gone",
    );
    expect(f.primary.calls).toBe(0);
    expect(f.secondary.calls).toBe(0);
  });

  it("returns to the primary after healthyThreshold consecutive healthy checks", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.llm.start();
    const switches: Array<[EndpointRole, EndpointRole]> = [];
    f.llm.onActiveChange((active, previous) => switches.push([active, previous]));
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    await f.llm.chat(REQUEST);
    expect(f.llm.activeRole()).toBe("secondary");

    f.primary.healthy = false;
    await vi.advanceTimersByTimeAsync(1000); // unhealthy check
    f.primary.healthy = true;
    await vi.advanceTimersByTimeAsync(1000); // healthy 1 of 2
    expect(f.llm.activeRole()).toBe("secondary");

    await vi.advanceTimersByTimeAsync(1000); // unhealthy resets nothing yet: check 3 healthy
    await vi.advanceTimersByTimeAsync(1000); // healthy 2 of 2
    expect(f.llm.activeRole()).toBe("primary");
    expect(f.status.get("llm")).toEqual({
      desired: "primary",
      active: "primary",
      state: "ok",
      reasons: [],
      details: { activeEndpoint: "primary", profile: "full" },
    });
    expect(switches).toEqual([
      ["secondary", "primary"],
      ["primary", "secondary"],
    ]);
    expect(f.records.some((r) => r.level === "info" && r.msg.includes("switching back"))).toBe(
      true,
    );

    const probesBefore = f.secondary.healthCalls;
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.secondary.healthCalls).toBe(probesBefore);
    f.llm.stop();
  });

  it("resets the healthy count when a check fails", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    await f.llm.chat(REQUEST);

    f.primary.healthy = true;
    await vi.advanceTimersByTimeAsync(1000); // healthy 1
    f.primary.healthy = false;
    await vi.advanceTimersByTimeAsync(1000); // failure resets the count
    f.primary.healthy = true;
    await vi.advanceTimersByTimeAsync(1000); // healthy 1 again
    expect(f.llm.activeRole()).toBe("secondary");
    f.llm.stop();
  });

  it("moves up to a recovered middle endpoint and keeps probing the primary", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.llm.start();
    f.primary.healthy = false;
    f.secondary.healthy = false;
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    f.secondary.chatQueue.push(retryable(f.secondary), retryable(f.secondary));
    await f.llm.chat(REQUEST);
    expect(f.llm.activeRole()).toBe("slm");

    await vi.advanceTimersByTimeAsync(1000);
    f.secondary.healthy = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.llm.activeRole()).toBe("secondary");
    expect(f.status.get("llm")).toMatchObject({ active: "secondary", state: "degraded" });

    f.primary.healthy = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.llm.activeRole()).toBe("primary");
    expect(f.status.get("llm")?.state).toBe("ok");
    f.llm.stop();
  });

  it("stop() halts the probes", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    await f.llm.chat(REQUEST);
    f.llm.stop();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.primary.healthCalls).toBe(0);
  });

  it("streams from the primary when it is healthy", async () => {
    const f = fixture();
    f.llm.start();
    const chunks: ChatChunk[] = [];
    for await (const chunk of f.llm.chatStream(REQUEST)) {
      chunks.push(chunk);
    }
    expect(chunks.map((c) => c.type)).toEqual(["text", "finish"]);
    expect(f.secondary.streamCalls).toBe(0);
  });

  it("fails over a stream that fails before its first chunk", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.streamQueue.push([retryable(f.primary)], [retryable(f.primary)]);

    const chunks: ChatChunk[] = [];
    for await (const chunk of f.llm.chatStream(REQUEST)) {
      chunks.push(chunk);
    }

    expect(chunks[0]).toEqual({ type: "text", delta: "secondary" });
    expect(f.llm.activeRole()).toBe("secondary");
    expect(f.status.get("llm")?.state).toBe("degraded");
  });

  it("does not fail over once a chunk has been yielded", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.streamQueue.push([{ type: "text", delta: "a" }, retryable(f.primary)]);

    const seen: ChatChunk[] = [];
    const run = async () => {
      for await (const chunk of f.llm.chatStream(REQUEST)) {
        seen.push(chunk);
      }
    };
    await expect(run()).rejects.toMatchObject({ retryable: true });
    expect(seen).toEqual([{ type: "text", delta: "a" }]);
    expect(f.secondary.streamCalls).toBe(0);
  });

  it("embeds through the failover chain", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.embedQueue.push(retryable(f.primary), retryable(f.primary));

    await expect(f.llm.embed(["x"])).resolves.toEqual([[1]]);
    expect(f.llm.activeRole()).toBe("secondary");
  });

  it("throws LlmUnavailableError naming every endpoint when all of them fail", async () => {
    const f = fixture();
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    f.secondary.chatQueue.push(retryable(f.secondary), retryable(f.secondary));
    f.slm.chatQueue.push(retryable(f.slm), retryable(f.slm));

    const err = await f.llm.chat(REQUEST).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(LlmUnavailableError);
    const failures = (err as LlmUnavailableError).failures;
    expect(failures.map((x) => x.role)).toEqual(["primary", "secondary", "slm"]);
    expect((err as Error).message).toContain("primary (primary): primary: HTTP 503");
    expect(f.status.get("llm")?.state).toBe("unavailable");
  });

  it("health succeeds when any endpoint is healthy and fails when none is", async () => {
    const f = fixture();
    f.primary.healthy = false;
    f.slm.healthy = false;
    await expect(f.llm.health()).resolves.toBeUndefined();

    f.secondary.healthy = false;
    await expect(f.llm.health()).rejects.toBeInstanceOf(LlmUnavailableError);
  });

  it("works with a single endpoint and reports unavailable when it fails", async () => {
    const f = fixture({}, ["primary"]);
    f.llm.start();
    f.primary.chatQueue.push(retryable(f.primary), retryable(f.primary));
    await expect(f.llm.chat(REQUEST)).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});
