import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdempotencyStore } from "../../../src/adapters/state/idempotency.js";
import type { AgentTool, ToolContext } from "../../../src/core/ports.js";
import { createIdempotentToolWrapper } from "../../../src/mastra/runtime.js";
import { openTempState, type TempState } from "./helpers.js";

let temp: TempState;
let wrapper: ReturnType<typeof createIdempotentToolWrapper>;
let executions: unknown[];

/** A side-effecting counter tool that records each real execution. */
function counterTool(sideEffects = true): AgentTool {
  return {
    name: "counter",
    description: "counts",
    inputSchema: { type: "object" },
    sideEffects,
    source: "test",
    execute: async (args: unknown, ctx: ToolContext) => {
      executions.push({ args, key: ctx.idempotencyKey });
      return { count: executions.length };
    },
  };
}

/** Runs the tool through the wrapper, as the agent runtime does. */
function invoke(tool: AgentTool, args: unknown, runId?: string, stepId = "respond") {
  return wrapper(
    { tool, args, runContext: runId === undefined ? undefined : { runId, stepId } },
    (ctx) => tool.execute(args, ctx),
  );
}

beforeEach(async () => {
  temp = await openTempState("wrapper-");
  wrapper = createIdempotentToolWrapper(new IdempotencyStore(temp.state));
  executions = [];
});

afterEach(async () => {
  await temp.dispose();
});

describe("createIdempotentToolWrapper", () => {
  it("runs a side-effecting tool once and replays its stored result on a re-run of the step", async () => {
    const tool = counterTool();
    wrapper.beginAttempt("run-1", "respond");
    const first = await invoke(tool, { n: 1 }, "run-1");
    expect(first).toEqual({ count: 1 });

    wrapper.beginAttempt("run-1", "respond");
    const replay = await invoke(tool, { n: 1 }, "run-1");
    expect(replay).toEqual({ count: 1 });
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({ key: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("gives identical calls in one attempt distinct keys, and replays them in the same order", async () => {
    const tool = counterTool();
    wrapper.beginAttempt("run-2", "respond");
    await invoke(tool, { n: 1 }, "run-2");
    await invoke(tool, { n: 1 }, "run-2");
    expect(executions).toHaveLength(2);
    expect(executions[0]).not.toEqual(executions[1]);

    wrapper.beginAttempt("run-2", "respond");
    const a = await invoke(tool, { n: 1 }, "run-2");
    const b = await invoke(tool, { n: 1 }, "run-2");
    expect([a, b]).toEqual([{ count: 1 }, { count: 2 }]);
    expect(executions).toHaveLength(2);
  });

  it("calls a tool with different arguments as a separate call", async () => {
    const tool = counterTool();
    wrapper.beginAttempt("run-3", "respond");
    await invoke(tool, { n: 1 }, "run-3");
    await invoke(tool, { n: 2 }, "run-3");
    expect(executions).toHaveLength(2);
  });

  it("calls read-only tools directly, without a stored key", async () => {
    const tool = counterTool(false);
    await invoke(tool, { n: 1 }, "run-4");
    await invoke(tool, { n: 1 }, "run-4");
    expect(executions).toHaveLength(2);
    const rows = await temp.state.query("SELECT key FROM idempotency_keys");
    expect(rows).toEqual([]);
  });

  it("calls side-effecting tools directly when there is no run context", async () => {
    const tool = counterTool();
    await invoke(tool, { n: 1 });
    await invoke(tool, { n: 1 });
    expect(executions).toHaveLength(2);
    expect(executions[0]).toMatchObject({ key: undefined });
  });

  it("does not store a failed execution, so a retry calls the tool again", async () => {
    let fail = true;
    const tool: AgentTool = {
      ...counterTool(),
      execute: async () => {
        if (fail) {
          fail = false;
          throw new Error("transient");
        }
        return { ok: true };
      },
    };
    wrapper.beginAttempt("run-5", "respond");
    await expect(invoke(tool, { n: 1 }, "run-5")).rejects.toThrow("transient");
    wrapper.beginAttempt("run-5", "respond");
    expect(await invoke(tool, { n: 1 }, "run-5")).toEqual({ ok: true });
  });

  it("forwards the request signal to the tool in both the keyed and the direct path", async () => {
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const recording = (sideEffects: boolean): AgentTool => ({
      ...counterTool(sideEffects),
      execute: async (_args: unknown, ctx: ToolContext) => {
        seen.push(ctx.signal);
        return { ok: true };
      },
    });
    const keyed = recording(true);
    const direct = recording(false);
    wrapper.beginAttempt("run-6", "respond");
    await wrapper(
      {
        tool: keyed,
        args: { n: 1 },
        runContext: { runId: "run-6", stepId: "respond" },
        signal: controller.signal,
      },
      (ctx) => keyed.execute({ n: 1 }, ctx),
    );
    await wrapper({ tool: direct, args: {}, signal: controller.signal }, (ctx) =>
      direct.execute({}, ctx),
    );
    expect(seen).toEqual([controller.signal, controller.signal]);
  });
});
