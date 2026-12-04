import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdempotencyStore } from "../../../src/adapters/state/idempotency.js";
import { LibsqlStateStore } from "../../../src/adapters/state/libsql.js";
import type { AgentTool, ToolContext } from "../../../src/core/ports.js";
import {
  RunDrainingError,
  RunInputError,
  RunLimitError,
  RunNotFoundError,
  type RunService,
  RunStateError,
} from "../../../src/core/runs.js";
import { createAgentRuntime } from "../../../src/mastra/agent.js";
import { createRunService } from "../../../src/mastra/run-workflow.js";
import { createIdempotentToolWrapper } from "../../../src/mastra/runtime.js";
import { createCapturingLogger } from "../api/helpers.js";
import { openTempState, RunLlm, type RunReply, type TempState } from "./helpers.js";

/** Options for one service instance in a test. */
interface BootOptions {
  llm: RunLlm;
  dbPath: string;
  tools?: AgentTool[];
  limit?: number;
  beforeModelCall?: (runId: string) => Promise<void>;
}

/** One booted service with the pieces a test may inspect. */
interface Booted {
  service: RunService;
  state: LibsqlStateStore;
  logger: ReturnType<typeof createCapturingLogger>;
}

const LEASE_MS = 1000;
const SCAN_MS = 300;
const GRACE_MS = 200;
const CLAIM_GRACE_MS = 2000;

let temp: TempState;
const booted: Booted[] = [];
const llms: RunLlm[] = [];

/**
 * Boots a run service on a database file. Several instances may share one file, as after a crash.
 * @param opts Model, database and limits for this instance.
 * @returns The service and the state store it uses.
 */
async function boot(opts: BootOptions): Promise<Booted> {
  const state = new LibsqlStateStore({ url: `file:${opts.dbPath}` });
  await state.migrate();
  const logger = createCapturingLogger();
  const idempotency = new IdempotencyStore(state);
  const toolWrapper = createIdempotentToolWrapper(idempotency);
  const agent = createAgentRuntime({
    name: "test-agent",
    instructions: () => "You are a test agent.",
    llm: opts.llm,
    tools: () => opts.tools ?? [],
    skillDirs: () => [],
    maxSteps: 4,
    logger,
    wrapToolCall: toolWrapper,
  });
  const service = await createRunService({
    state,
    agent,
    idempotency,
    toolWrapper,
    logger,
    maxConcurrentRuns: () => opts.limit ?? 8,
    leaseTtlMs: LEASE_MS,
    recoveryScanIntervalMs: SCAN_MS,
    recoveryGraceMs: GRACE_MS,
    claimGraceMs: CLAIM_GRACE_MS,
    hooks: { beforeModelCall: opts.beforeModelCall },
  });
  const entry = { service, state, logger };
  booted.push(entry);
  return entry;
}

/** A model that answers the first request with the given reply. */
function llmWith(...script: RunReply[]): RunLlm {
  const llm = new RunLlm(script);
  llms.push(llm);
  return llm;
}

/**
 * Polls a predicate until it holds.
 * @param check Returns the value when ready, or undefined to keep waiting.
 * @param timeoutMs Longest wait.
 * @returns The value the check returned.
 */
async function waitFor<T>(check: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Waits until the run reaches a status and returns its view. */
function untilStatus(service: RunService, runId: string, status: string) {
  return waitFor(async () => {
    const view = await service.get(runId);
    return view?.status === status ? view : undefined;
  });
}

const user = (content: string) => [{ role: "user" as const, content }];

beforeEach(async () => {
  temp = await openTempState("runsvc-");
});

afterEach(async () => {
  for (const llm of llms.splice(0)) llm.release();
  for (const entry of booted.splice(0)) {
    await entry.service.close();
    await entry.state.close();
  }
  await temp.dispose();
});

describe("run service: start and read", () => {
  it("starts a run and completes it with the model's answer", async () => {
    const service = (await boot({ llm: llmWith({ text: "hello" }), dbPath: temp.dbPath })).service;
    const started = await service.start({ messages: user("hi"), runId: "run-a" });
    expect(started).toMatchObject({ created: true, run: { id: "run-a" } });
    const done = await untilStatus(service, "run-a", "completed");
    expect(done.output).toBe("hello");
  });

  it("returns the existing run for a repeated run id without calling the model again", async () => {
    const llm = llmWith({ text: "once" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    await service.start({ messages: user("hi"), runId: "run-b" });
    await untilStatus(service, "run-b", "completed");
    const again = await service.start({ messages: user("other"), runId: "run-b" });
    expect(again).toMatchObject({ created: false, run: { id: "run-b", status: "completed" } });
    expect(llm.requests).toHaveLength(1);
  });

  it("reports an unknown run as undefined", async () => {
    const service = (await boot({ llm: llmWith({ text: "x" }), dbPath: temp.dbPath })).service;
    expect(await service.get("no-such-run")).toBeUndefined();
  });

  it("rejects an empty conversation with an input error", async () => {
    const service = (await boot({ llm: llmWith({ text: "x" }), dbPath: temp.dbPath })).service;
    await expect(service.start({ messages: [] })).rejects.toBeInstanceOf(RunInputError);
  });

  it("marks a failed run failed with its URL credentials masked", async () => {
    const llm = llmWith({ fail: "upstream https://user:hunter2@llm.example.com/v1 refused" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    await service.start({ messages: user("hi"), runId: "run-f" });
    const failed = await untilStatus(service, "run-f", "failed");
    expect(failed.error).toContain("llm.example.com");
    expect(failed.error).not.toContain("hunter2");
  });
});

describe("run service: ask_human and resume", () => {
  it("waits for the question, resumes with the answer, and the model sees the answer", async () => {
    const ask: RunReply = {
      toolCalls: [
        { id: "c1", name: "ask_human", arguments: JSON.stringify({ question: "Which city?" }) },
      ],
    };
    const llm = llmWith(ask, { text: "Paris it is" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    await service.start({ messages: user("Plan a trip"), runId: "run-q" });

    const waiting = await untilStatus(service, "run-q", "waiting_for_input");
    expect(waiting).toMatchObject({ question: "Which city?", waitingReason: "agent_question" });

    const resumed = await service.resume("run-q", { answer: "Paris" });
    expect(resumed.id).toBe("run-q");
    const done = await untilStatus(service, "run-q", "completed");
    expect(done.output).toBe("Paris it is");
    expect(JSON.stringify(llm.requests.at(-1)?.messages)).toContain("Paris");
  });

  it("refuses to resume a question without an answer", async () => {
    const ask: RunReply = {
      toolCalls: [
        { id: "c2", name: "ask_human", arguments: JSON.stringify({ question: "Sure?" }) },
      ],
    };
    const service = (await boot({ llm: llmWith(ask), dbPath: temp.dbPath })).service;
    await service.start({ messages: user("go"), runId: "run-na" });
    await untilStatus(service, "run-na", "waiting_for_input");
    await expect(service.resume("run-na")).rejects.toBeInstanceOf(RunInputError);
  });

  it("refuses to resume a run that is not waiting", async () => {
    const service = (await boot({ llm: llmWith({ text: "done" }), dbPath: temp.dbPath })).service;
    await service.start({ messages: user("hi"), runId: "run-nw" });
    await untilStatus(service, "run-nw", "completed");
    await expect(service.resume("run-nw", { answer: "x" })).rejects.toBeInstanceOf(RunStateError);
  });

  it("reports unknown runs as not found for resume, pause and cancel", async () => {
    const service = (await boot({ llm: llmWith({ text: "x" }), dbPath: temp.dbPath })).service;
    await expect(service.resume("nope", { answer: "x" })).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(service.pause("nope")).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(service.cancel("nope")).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it("keeps a waiting run waiting after recover()", async () => {
    const ask: RunReply = {
      toolCalls: [
        { id: "c3", name: "ask_human", arguments: JSON.stringify({ question: "Wait?" }) },
      ],
    };
    const service = (await boot({ llm: llmWith(ask), dbPath: temp.dbPath })).service;
    await service.start({ messages: user("go"), runId: "run-rw" });
    await untilStatus(service, "run-rw", "waiting_for_input");
    expect(await service.recover()).toEqual({ restarted: 0 });
    expect((await service.get("run-rw"))?.status).toBe("waiting_for_input");
  });
});

describe("run service: pause and cancel", () => {
  it("pauses before the first model call and continues after resume", async () => {
    let gate: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      gate = resolve;
    });
    let calls = 0;
    const llm = llmWith({ text: "ok" });
    const service = (
      await boot({
        llm,
        dbPath: temp.dbPath,
        beforeModelCall: async () => {
          calls += 1;
          if (calls === 1) await held;
        },
      })
    ).service;
    await service.start({ messages: user("hi"), runId: "run-p" });
    await waitFor(async () => (calls >= 1 ? true : undefined));
    const requested = await service.pause("run-p");
    expect(requested.id).toBe("run-p");
    gate?.();

    const paused = await untilStatus(service, "run-p", "waiting_for_input");
    expect(paused).toMatchObject({ waitingReason: "paused" });
    expect(llm.requests).toHaveLength(0);

    await service.resume("run-p");
    const done = await untilStatus(service, "run-p", "completed");
    expect(done.output).toBe("ok");
    expect(llm.requests).toHaveLength(1);
  });

  it("cancels an in-flight model call and marks the run cancelled", async () => {
    const llm = llmWith({ hang: true });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    await service.start({ messages: user("slow"), runId: "run-c" });
    await waitFor(async () => (llm.requests.length === 1 ? true : undefined));

    const view = await service.cancel("run-c");
    expect(view.id).toBe("run-c");
    await untilStatus(service, "run-c", "cancelled");
    expect(llm.requests[0]?.signal?.aborted).toBe(true);
  });

  it("returns a finished run unchanged when asked to cancel it", async () => {
    const service = (await boot({ llm: llmWith({ text: "fin" }), dbPath: temp.dbPath })).service;
    await service.start({ messages: user("hi"), runId: "run-cf" });
    await untilStatus(service, "run-cf", "completed");
    expect((await service.cancel("run-cf")).status).toBe("completed");
  });
});

describe("run service: limits and drain", () => {
  it("refuses a new run above the concurrency limit with a limit error", async () => {
    const llm = llmWith({ hang: true });
    const service = (await boot({ llm, dbPath: temp.dbPath, limit: 1 })).service;
    await service.start({ messages: user("slow"), runId: "run-l1" });
    await waitFor(async () => (service.active() === 1 ? true : undefined));
    await expect(
      service.start({ messages: user("second"), runId: "run-l2" }),
    ).rejects.toBeInstanceOf(RunLimitError);
    expect(await service.get("run-l2")).toBeUndefined();
    await service.cancel("run-l1");
  });

  it("admits exactly the limit when many starts arrive at once", async () => {
    const limit = 3;
    const llm = llmWith({ hang: true });
    const service = (await boot({ llm, dbPath: temp.dbPath, limit })).service;
    const attempts = await Promise.allSettled(
      Array.from({ length: limit + 5 }, (_, i) =>
        service.start({ messages: user(`burst ${i}`), runId: `burst-${i}` }),
      ),
    );
    const admitted = attempts.filter((a) => a.status === "fulfilled");
    const refused = attempts.filter((a) => a.status === "rejected");
    expect(admitted).toHaveLength(limit);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(RunLimitError);
    }
    expect(service.active()).toBe(limit);
    for (let i = 0; i < limit + 5; i++) {
      if (attempts[i]?.status === "fulfilled") await service.cancel(`burst-${i}`);
    }
  });

  it("returns the existing run for a known id when the limit is full", async () => {
    const service = (await boot({ llm: llmWith({ hang: true }), dbPath: temp.dbPath, limit: 1 }))
      .service;
    await service.start({ messages: user("first"), runId: "held-1" });
    const replay = await service.start({ messages: user("first again"), runId: "held-1" });
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe("held-1");
    expect(["queued", "running"]).toContain(replay.run.status);
    await expect(service.start({ messages: user("new"), runId: "fresh-1" })).rejects.toBeInstanceOf(
      RunLimitError,
    );
    await service.cancel("held-1");
  });

  it("drain waits for a fast run to finish", async () => {
    const service = (await boot({ llm: llmWith({ text: "quick" }), dbPath: temp.dbPath })).service;
    await service.start({ messages: user("fast"), runId: "run-dr" });
    const result = await service.drain(5_000);
    expect(result).toEqual({ finished: 1, checkpointed: 0 });
    expect((await service.get("run-dr"))?.status).toBe("completed");
  });

  it("drain leaves a slow run checkpointed and refuses new runs", async () => {
    const service = (await boot({ llm: llmWith({ hang: true }), dbPath: temp.dbPath })).service;
    await service.start({ messages: user("slow"), runId: "run-ds" });
    const result = await service.drain(100);
    expect(result).toEqual({ finished: 0, checkpointed: 1 });
    await expect(service.start({ messages: user("late") })).rejects.toBeInstanceOf(
      RunDrainingError,
    );
  });
});

describe("run service: recovery after a crash", () => {
  it("a second service finishes a run abandoned mid-step and does not repeat its side effect", async () => {
    const executions: unknown[] = [];
    const counter: AgentTool = {
      name: "counter",
      description: "Counts executions.",
      inputSchema: { type: "object", properties: { n: { type: "number" } } },
      sideEffects: true,
      source: "test",
      execute: async (args: unknown, ctx: ToolContext) => {
        executions.push({ args, key: ctx.idempotencyKey });
        return { count: executions.length };
      },
    };
    const callCounter = { id: "call-1", name: "counter", arguments: JSON.stringify({ n: 1 }) };

    // First service: the tool runs, then the model call that follows never answers.
    const first = await boot({
      llm: llmWith({ toolCalls: [callCounter] }, { hang: true }),
      dbPath: temp.dbPath,
      tools: [counter],
    });
    await first.service.start({ messages: user("count once"), runId: "run-crash" });
    await waitFor(async () => (executions.length === 1 ? true : undefined));
    // Cut the first instance off from the database without a clean shutdown: its lease
    // heartbeats fail from now on, so the lease lapses as it would after a process crash.
    await first.state.close();
    await new Promise((resolve) => setTimeout(resolve, LEASE_MS + 300));

    // Second service on the same database: the lease has expired, so recovery re-drives the run.
    const replayLlm = llmWith({ toolCalls: [callCounter] }, { text: "counted" });
    const second = await boot({
      llm: replayLlm,
      dbPath: temp.dbPath,
      tools: [counter],
    });
    expect(await second.service.recover()).toEqual({ restarted: 1 });
    const done = await untilStatus(second.service, "run-crash", "completed");
    expect(done.id).toBe("run-crash");
    expect(done.output).toBe("counted");
    expect(executions).toHaveLength(1);
    expect(JSON.stringify(replayLlm.requests[1]?.messages)).toContain("count");
  }, 30_000);
});

describe("run service: orphaned claims", () => {
  /** Writes the state a process leaves when it dies after claiming an id but before the workflow run. */
  async function plantClaim(runId: string, ageMs: number, input: string | null): Promise<void> {
    const at = new Date(Date.now() - ageMs).toISOString();
    await temp.state.query(
      "INSERT INTO run_controls (run_id, pause_requested, cancel_requested, input, updated_at) VALUES (?, 0, 0, ?, ?)",
      [runId, input, at],
    );
  }
  const orphanInput = JSON.stringify([{ role: "user", content: "orphan question" }]);

  it("start() with an orphaned claim older than the grace starts the run from the stored input", async () => {
    await plantClaim("orphan-1", 10_000, orphanInput);
    const llm = llmWith({ text: "recovered" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    const result = await service.start({ runId: "orphan-1", messages: user("ignored") });
    expect(result.created).toBe(false);
    const done = await untilStatus(service, "orphan-1", "completed");
    expect(done.output).toBe("recovered");
    expect(JSON.stringify(llm.requests[0]?.messages)).toContain("orphan question");
    expect(llm.requests).toHaveLength(1);
  });

  it("does not adopt a claim younger than the grace: it reports queued and starts nothing", async () => {
    await plantClaim("fresh-1", 0, orphanInput);
    const llm = llmWith({ text: "never" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    const result = await service.start({ runId: "fresh-1", messages: user("ignored") });
    expect(result).toMatchObject({ created: false, run: { id: "fresh-1", status: "queued" } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(llm.requests).toHaveLength(0);
  });

  it("recover() at boot adopts orphaned claims and reports them as restarted", async () => {
    await plantClaim("orphan-boot", 10_000, orphanInput);
    const llm = llmWith({ text: "booted" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    expect(await service.recover()).toEqual({ restarted: 1 });
    const done = await untilStatus(service, "orphan-boot", "completed");
    expect(done.output).toBe("booted");
  });

  it("two concurrent starts of one orphan run the workflow once", async () => {
    await plantClaim("orphan-race", 10_000, orphanInput);
    const llm = llmWith({ text: "once" });
    const service = (await boot({ llm, dbPath: temp.dbPath })).service;
    await Promise.all([
      service.start({ runId: "orphan-race", messages: user("x") }),
      service.start({ runId: "orphan-race", messages: user("x") }),
    ]);
    await untilStatus(service, "orphan-race", "completed");
    expect(llm.requests).toHaveLength(1);
  });

  it("an orphan without stored input is reported as failed, not silently dropped", async () => {
    await plantClaim("orphan-noinput", 10_000, null);
    const service = (await boot({ llm: llmWith({ text: "x" }), dbPath: temp.dbPath })).service;
    expect(await service.recover()).toEqual({ restarted: 0 });
    const view = await service.get("orphan-noinput");
    expect(view?.status).toBe("failed");
    expect(view?.error).toContain("no stored input");
  });
});

describe("run service: cancel reaches in-flight tools", () => {
  it("cancelling a run aborts the signal of a slow side-effecting tool call", async () => {
    let toolSignal: AbortSignal | undefined;
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const slow: AgentTool = {
      name: "slow_write",
      description: "A slow side effect.",
      inputSchema: { type: "object" },
      sideEffects: true,
      source: "test",
      execute: async (_args: unknown, ctx: ToolContext) => {
        toolSignal = ctx.signal;
        toolStarted();
        await new Promise((resolve) =>
          ctx.signal?.addEventListener("abort", resolve, { once: true }),
        );
        return { done: false };
      },
    };
    const llm = llmWith({
      toolCalls: [{ id: "slow-1", name: "slow_write", arguments: "{}" }],
    });
    const service = (await boot({ llm, dbPath: temp.dbPath, tools: [slow] })).service;
    await service.start({ messages: user("write slowly"), runId: "run-slow-tool" });
    await started;
    await service.cancel("run-slow-tool");
    await untilStatus(service, "run-slow-tool", "cancelled");
    expect(toolSignal?.aborted).toBe(true);
  }, 30_000);
});
