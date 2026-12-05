import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentTool, ToolContext } from "../../../src/core/ports.js";
import { createAgentRuntime, type RunContext } from "../../../src/mastra/agent.js";
import { type LogEntry, RecordingLogger, ScriptedLlm } from "./helpers.js";

/** Builds a tool whose execute is recorded in `runs`. */
function makeTool(
  name: string,
  execute: (args: unknown, ctx: ToolContext) => Promise<unknown> = async (args) => ({ ok: args }),
  runs: unknown[] = [],
): AgentTool {
  return {
    name,
    description: `${name} tool`,
    inputSchema: {
      type: "object",
      properties: { word: { type: "string" } },
      required: ["word"],
    },
    sideEffects: false,
    source: "test",
    execute: async (args, ctx) => {
      runs.push(args);
      return execute(args, ctx);
    },
  };
}

/** Options shared by the runtime tests. */
function baseOptions(llm: ScriptedLlm, entries: LogEntry[] = []) {
  return {
    name: "test-agent",
    instructions: () => "CONFIGURED INSTRUCTIONS",
    llm,
    tools: () => [] as AgentTool[],
    skillDirs: () => [] as string[],
    maxSteps: 4,
    logger: new RecordingLogger(entries),
  };
}

/** A reply that asks for one tool call. */
function toolReply(name: string, id = `call-${name}`, word = "hi") {
  return { toolCalls: [{ id, name, arguments: JSON.stringify({ word }) }] };
}

describe("createAgentRuntime: plain answers and tool rounds", () => {
  it("returns a plain answer with no tool calls in the full profile", async () => {
    const llm = new ScriptedLlm([{ text: "hello there" }]);
    const runtime = createAgentRuntime(baseOptions(llm));
    const result = await runtime.generate({ messages: [{ role: "user", content: "hi" }] });
    expect(result.text).toBe("hello there");
    expect(result.finishReason).toBe("stop");
    expect(result.toolCalls).toEqual([]);
    expect(result.profile).toBe("full");
    expect(llm.requests).toHaveLength(1);
  });

  it("runs one tool round and feeds the result back to the model", async () => {
    const runs: unknown[] = [];
    const llm = new ScriptedLlm([toolReply("echo"), { text: "the echo was hi" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [makeTool("echo", undefined, runs)],
    });
    const result = await runtime.generate({ messages: [{ role: "user", content: "echo hi" }] });
    expect(result.text).toBe("the echo was hi");
    expect(runs).toEqual([{ word: "hi" }]);
    expect(result.toolCalls).toEqual([
      { name: "echo", args: { word: "hi" }, result: { ok: { word: "hi" } } },
    ]);
    expect(llm.requests).toHaveLength(2);
    const toolMessage = llm.requests[1]?.messages.find((m) => m.role === "tool");
    expect(toolMessage).toMatchObject({ toolCallId: "call-echo", name: "echo" });
    expect(toolMessage?.content).toContain('"ok"');
  });

  it("sends the tool's JSON Schema unchanged to the model", async () => {
    const llm = new ScriptedLlm([{ text: "done" }]);
    const tool = makeTool("echo");
    const runtime = createAgentRuntime({ ...baseOptions(llm), tools: () => [tool] });
    await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    const sent = llm.requests[0]?.tools?.find((t) => t.name === "echo");
    expect(sent?.parameters).toEqual(tool.inputSchema);
    expect(sent?.description).toBe("echo tool");
  });

  it("runs two tool rounds in a multi-step plan in the full profile", async () => {
    const runs: string[] = [];
    const llm = new ScriptedLlm([
      toolReply("first", "c1"),
      toolReply("second", "c2"),
      { text: "both done" },
    ]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [
        makeTool("first", async () => {
          runs.push("first");
          return { step: 1 };
        }),
        makeTool("second", async () => {
          runs.push("second");
          return { step: 2 };
        }),
      ],
    });
    const result = await runtime.generate({ messages: [{ role: "user", content: "plan" }] });
    expect(result.text).toBe("both done");
    expect(runs).toEqual(["first", "second"]);
    expect(result.toolCalls.map((c) => c.name)).toEqual(["first", "second"]);
    expect(llm.requests).toHaveLength(3);
  });

  it("stops the full profile at maxSteps model calls", async () => {
    const llm = new ScriptedLlm([toolReply("echo")]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      maxSteps: 3,
      tools: () => [makeTool("echo")],
    });
    await runtime.generate({ messages: [{ role: "user", content: "loop" }] });
    expect(llm.requests).toHaveLength(3);
  });
});

describe("createAgentRuntime: profile of the answer", () => {
  it("reports the profile that answered when the LLM fails over during the request", async () => {
    // The first call is answered after the LLM has switched to the reduced (SLM) endpoint.
    class FailingOver extends ScriptedLlm {
      override async chat(req: Parameters<ScriptedLlm["chat"]>[0]) {
        const reply = await super.chat(req);
        this.setProfile("reduced");
        return reply;
      }
    }
    const llm = new FailingOver([{ text: "served by the small model" }]);
    const runtime = createAgentRuntime(baseOptions(llm));
    const result = await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    expect(result.profile).toBe("reduced");
    expect(result.text).toBe("served by the small model");
  });
});

describe("createAgentRuntime: reduced profile", () => {
  it("stops after one tool round even when the model keeps asking for tools", async () => {
    const runs: unknown[] = [];
    const llm = new ScriptedLlm([toolReply("echo")]);
    llm.setProfile("reduced");
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      maxSteps: 10,
      tools: () => [makeTool("echo", undefined, runs)],
    });
    const result = await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    expect(result.profile).toBe("reduced");
    expect(llm.requests).toHaveLength(2);
    expect(runs).toHaveLength(1);
  });

  it("executes only the first of several tool calls in one reply and logs the rest", async () => {
    const runs: string[] = [];
    const entries: LogEntry[] = [];
    const llm = new ScriptedLlm([
      {
        toolCalls: [
          { id: "a", name: "alpha", arguments: '{"word":"1"}' },
          { id: "b", name: "beta", arguments: '{"word":"2"}' },
        ],
      },
      { text: "fine" },
    ]);
    llm.setProfile("reduced");
    const runtime = createAgentRuntime({
      ...baseOptions(llm, entries),
      tools: () => [
        makeTool("alpha", async () => {
          runs.push("alpha");
          return {};
        }),
        makeTool("beta", async () => {
          runs.push("beta");
          return {};
        }),
      ],
    });
    const result = await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    expect(runs).toEqual(["alpha"]);
    expect(result.toolCalls.map((c) => c.name)).toEqual(["alpha", "beta"]);
    expect(result.toolCalls[1]?.error).toMatch(/reduced profile/);
    expect(entries.some((e) => e.level === "warn" && /dropped/.test(e.msg))).toBe(true);
  });

  it("executes every tool call of one reply in the full profile", async () => {
    const runs: string[] = [];
    const llm = new ScriptedLlm([
      {
        toolCalls: [
          { id: "a", name: "alpha", arguments: '{"word":"1"}' },
          { id: "b", name: "beta", arguments: '{"word":"2"}' },
        ],
      },
      { text: "fine" },
    ]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [
        makeTool("alpha", async () => {
          runs.push("alpha");
          return {};
        }),
        makeTool("beta", async () => {
          runs.push("beta");
          return {};
        }),
      ],
    });
    await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    expect(runs.sort()).toEqual(["alpha", "beta"]);
  });

  it("reports the cap in describe()", () => {
    const llm = new ScriptedLlm([{ text: "x" }]);
    llm.setProfile("reduced");
    const runtime = createAgentRuntime({ ...baseOptions(llm), maxSteps: 9 });
    expect(runtime.describe()).toEqual({
      profile: "reduced",
      maxSteps: 2,
      tools: [],
      skills: 0,
    });
  });
});

describe("createAgentRuntime: tool failures", () => {
  it("turns a thrown error into an error result and still answers the request", async () => {
    const entries: LogEntry[] = [];
    const llm = new ScriptedLlm([toolReply("echo"), { text: "sorry, the tool is down" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm, entries),
      tools: () => [
        makeTool("echo", async () => {
          throw new Error("disk full");
        }),
      ],
    });
    const result = await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    expect(result.text).toBe("sorry, the tool is down");
    expect(result.toolCalls[0]).toMatchObject({ name: "echo", error: "disk full" });
    const toolMessage = llm.requests[1]?.messages.find((m) => m.role === "tool");
    expect(JSON.parse(toolMessage?.content ?? "null")).toEqual({
      error: "echo failed: disk full",
    });
    expect(entries.some((e) => e.level === "warn" && e.fields.tool === "echo")).toBe(true);
  });

  it("treats a throwing wrapToolCall the same way", async () => {
    const llm = new ScriptedLlm([toolReply("echo"), { text: "ok" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [makeTool("echo")],
      wrapToolCall: async () => {
        throw new Error("breaker open");
      },
    });
    const result = await runtime.generate({ messages: [{ role: "user", content: "x" }] });
    expect(result.text).toBe("ok");
    expect(result.toolCalls[0]?.error).toBe("breaker open");
  });
});

describe("createAgentRuntime: wrapToolCall", () => {
  it("receives the run context and can short-circuit with a stored result", async () => {
    const runs: unknown[] = [];
    const stored = new Map<string, unknown>();
    const seen: Array<{ tool: string; runContext: unknown; key: string | undefined }> = [];
    const llm = new ScriptedLlm([
      toolReply("echo"),
      { text: "first answer" },
      toolReply("echo"),
      { text: "second answer" },
    ]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [makeTool("echo", undefined, runs)],
      wrapToolCall: async <T>(
        info: { tool: AgentTool; args: unknown; runContext?: RunContext },
        call: (ctx: ToolContext) => Promise<T>,
      ): Promise<T> => {
        const key = `${info.runContext?.runId}:${info.runContext?.stepId}:${info.tool.name}`;
        seen.push({ tool: info.tool.name, runContext: info.runContext, key });
        if (stored.has(key)) return stored.get(key) as T;
        const value = await call({ idempotencyKey: key });
        stored.set(key, value);
        return value;
      },
    });
    const runContext = { runId: "run-1", stepId: "step-1" };
    await runtime.generate({ messages: [{ role: "user", content: "x" }], runContext });
    const second = await runtime.generate({
      messages: [{ role: "user", content: "x" }],
      runContext,
    });
    expect(seen[0]).toEqual({ tool: "echo", runContext, key: "run-1:step-1:echo" });
    expect(runs).toHaveLength(1);
    expect(second.toolCalls[0]?.result).toEqual({ ok: { word: "hi" } });
    const toolMessage = llm.requests[3]?.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain('"ok"');
  });

  it("passes the signal from the caller through to the tool context", async () => {
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    const llm = new ScriptedLlm([toolReply("echo"), { text: "ok" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [
        makeTool("echo", async (_args, ctx) => {
          received = ctx.signal;
          return {};
        }),
      ],
    });
    await runtime.generate({
      messages: [{ role: "user", content: "x" }],
      signal: controller.signal,
    });
    expect(received).toBeDefined();
  });
});

describe("createAgentRuntime: wrapToolCall signal", () => {
  it("passes the request signal in the wrapper info, and aborting the request aborts a running tool", async () => {
    const controller = new AbortController();
    let infoSignal: AbortSignal | undefined;
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let toolSignal: AbortSignal | undefined;
    const llm = new ScriptedLlm([toolReply("echo"), { text: "ok" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      tools: () => [
        makeTool("echo", async (_args, ctx) => {
          toolSignal = ctx.signal;
          toolStarted();
          await new Promise((resolve) => ctx.signal?.addEventListener("abort", resolve));
          return {};
        }),
      ],
      wrapToolCall: async <T>(
        info: { tool: AgentTool; args: unknown; signal?: AbortSignal },
        call: (ctx: ToolContext) => Promise<T>,
      ): Promise<T> => {
        infoSignal = info.signal;
        return call({ signal: info.signal });
      },
    });
    const run = runtime.generate({
      messages: [{ role: "user", content: "x" }],
      signal: controller.signal,
    });
    await started;
    expect(infoSignal).toBeDefined();
    controller.abort(new Error("cancelled"));
    await run.catch(() => undefined);
    expect(infoSignal?.aborted).toBe(true);
    expect(toolSignal?.aborted).toBe(true);
  });
});

describe("createAgentRuntime: per-request re-reads", () => {
  it("re-reads instructions and tools for every request", async () => {
    let instructions = "INSTRUCTIONS ONE";
    let tools: AgentTool[] = [];
    const llm = new ScriptedLlm([{ text: "a" }, { text: "b" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      instructions: () => instructions,
      tools: () => tools,
    });
    await runtime.generate({ messages: [{ role: "user", content: "1" }] });
    instructions = "INSTRUCTIONS TWO";
    tools = [makeTool("added-later")];
    await runtime.generate({ messages: [{ role: "user", content: "2" }] });

    expect(llm.requests[0]?.messages[0]?.content).toBe("INSTRUCTIONS ONE");
    expect(llm.requests[0]?.tools ?? []).toEqual([]);
    expect(llm.requests[1]?.messages[0]?.content).toBe("INSTRUCTIONS TWO");
    expect(llm.requests[1]?.tools?.map((t) => t.name)).toEqual(["added-later"]);
    expect(runtime.describe().tools).toEqual(["added-later"]);
  });

  it("includes extraTools for one request only", async () => {
    const llm = new ScriptedLlm([{ text: "a" }, { text: "b" }]);
    const runtime = createAgentRuntime(baseOptions(llm));
    await runtime.generate({
      messages: [{ role: "user", content: "1" }],
      extraTools: [makeTool("per-request")],
    });
    await runtime.generate({ messages: [{ role: "user", content: "2" }] });
    expect(llm.requests[0]?.tools?.map((t) => t.name)).toEqual(["per-request"]);
    expect(llm.requests[1]?.tools ?? []).toEqual([]);
  });

  it("puts configured instructions before client system messages", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    const runtime = createAgentRuntime(baseOptions(llm));
    await runtime.generate({
      messages: [
        { role: "system", content: "CLIENT RULES" },
        { role: "user", content: "hi" },
      ],
    });
    const text = JSON.stringify(llm.requests[0]?.messages);
    expect(text.indexOf("CONFIGURED INSTRUCTIONS")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("CONFIGURED INSTRUCTIONS")).toBeLessThan(text.indexOf("CLIENT RULES"));
    expect(llm.requests[0]?.messages[0]?.content).toContain("CONFIGURED INSTRUCTIONS");
  });
});

describe("createAgentRuntime: skills", () => {
  let root: string;
  const BODY = "SKILL-BODY-MARKER: always answer in verse.";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agent-skills-"));
    const dir = join(root, "verse-style");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: verse-style\ndescription: Use when the user asks for poetic answers.\n---\n# Verse\n\n${BODY}\n`,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("exposes name and description in the first model call, never the body", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    const runtime = createAgentRuntime({
      ...baseOptions(llm),
      skillDirs: () => [join(root, "verse-style")],
    });
    await runtime.generate({ messages: [{ role: "user", content: "poem please" }] });
    const system = JSON.stringify(llm.requests[0]?.messages.filter((m) => m.role === "system"));
    expect(system).toContain("verse-style");
    expect(system).toContain("Use when the user asks for poetic answers.");
    expect(system).not.toContain(BODY);
    expect(runtime.describe().skills).toBe(1);
  });

  it("builds the agent without skill tools when no skill directories are configured", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    const runtime = createAgentRuntime(baseOptions(llm));
    await runtime.generate({ messages: [{ role: "user", content: "hi" }] });
    expect((llm.requests[0]?.tools ?? []).map((t) => t.name)).toEqual([]);
  });
});
