import { describe, expect, it } from "vitest";
import type { AgentTool } from "../../../src/core/ports.js";
import { type AgentEvent, createAgentRuntime } from "../../../src/mastra/agent.js";
import { RecordingLogger, ScriptedLlm } from "./helpers.js";

/** Options with a silent logger and one echo tool that can be made to fail. */
function options(llm: ScriptedLlm, failTool = false) {
  const echo: AgentTool = {
    name: "echo",
    description: "echo",
    inputSchema: { type: "object", properties: { word: { type: "string" } } },
    sideEffects: false,
    source: "test",
    execute: async (args) => {
      if (failTool) throw new Error("tool exploded");
      return { echoed: args };
    },
  };
  return {
    name: "stream-agent",
    instructions: () => "STREAM INSTRUCTIONS",
    llm,
    tools: () => [echo],
    skillDirs: () => [],
    maxSteps: 4,
    logger: new RecordingLogger(),
  };
}

/**
 * Collects every event from a stream.
 * @param events Async iterable of agent events.
 * @returns The events in order.
 */
async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("createAgentRuntime.stream", () => {
  it("emits text deltas and a finish event with the full result", async () => {
    const llm = new ScriptedLlm([{ text: "streamed answer" }]);
    const runtime = createAgentRuntime(options(llm));
    const events = await collect(runtime.stream({ messages: [{ role: "user", content: "hi" }] }));
    const text = events
      .filter((e): e is Extract<AgentEvent, { type: "text" }> => e.type === "text")
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("streamed answer");
    const last = events.at(-1);
    expect(last?.type).toBe("finish");
    if (last?.type === "finish") {
      expect(last.result.text).toBe("streamed answer");
      expect(last.result.finishReason).toBe("stop");
      expect(last.result.profile).toBe("full");
    }
  });

  it("emits tool start and end events around a tool round", async () => {
    const llm = new ScriptedLlm([
      { toolCalls: [{ id: "c1", name: "echo", arguments: '{"word":"hi"}' }] },
      { text: "final" },
    ]);
    const runtime = createAgentRuntime(options(llm));
    const events = await collect(runtime.stream({ messages: [{ role: "user", content: "x" }] }));
    const tool = events.filter((e) => e.type === "tool");
    expect(tool).toEqual([
      { type: "tool", name: "echo", phase: "start" },
      { type: "tool", name: "echo", phase: "end" },
    ]);
    const finish = events.at(-1);
    expect(finish?.type === "finish" && finish.result.toolCalls[0]?.name).toBe("echo");
  });

  it("reports a failing tool as an end event with its error", async () => {
    const llm = new ScriptedLlm([
      { toolCalls: [{ id: "c1", name: "echo", arguments: '{"word":"hi"}' }] },
      { text: "recovered" },
    ]);
    const runtime = createAgentRuntime(options(llm, true));
    const events = await collect(runtime.stream({ messages: [{ role: "user", content: "x" }] }));
    expect(events).toContainEqual({
      type: "tool",
      name: "echo",
      phase: "end",
      error: "echo failed: tool exploded",
    });
    const finish = events.at(-1);
    expect(finish?.type === "finish" && finish.result.text).toBe("recovered");
  });

  it("surfaces a provider error raised mid-stream instead of ending quietly", async () => {
    const llm = new ScriptedLlm([
      {
        chunks: [{ type: "text", delta: "partial" }],
        errorAfterChunks: new Error("provider dropped the stream"),
      },
    ]);
    const runtime = createAgentRuntime(options(llm));
    await expect(
      collect(runtime.stream({ messages: [{ role: "user", content: "x" }] })),
    ).rejects.toThrow("provider dropped the stream");
  });
});
