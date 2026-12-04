import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenAiCompatibleProvider } from "../../../src/adapters/llm/openai-compatible.js";
import type { AgentTool } from "../../../src/core/ports.js";
import { type AgentEvent, createAgentRuntime } from "../../../src/mastra/agent.js";
import { type FakeOpenAi, startFakeOpenAi } from "../../helpers/fake-openai.js";
import { RecordingLogger } from "./helpers.js";

let fake: FakeOpenAi;

beforeEach(async () => {
  fake = await startFakeOpenAi();
});

afterEach(async () => {
  await fake.close();
});

/**
 * Builds a runtime whose model is the real OpenAI-compatible adapter pointed at the fake server.
 * @param tools Tools the agent may call.
 * @returns The runtime and the provider it uses.
 */
function runtimeOverHttp(tools: AgentTool[]) {
  const provider = new OpenAiCompatibleProvider({
    id: "fake-http",
    baseUrl: fake.url,
    model: "fake-chat",
    requestTimeoutMs: 5000,
  });
  const llm = Object.assign(provider, { profile: () => "full" as const });
  const runtime = createAgentRuntime({
    name: "http-agent",
    instructions: () => "HTTP INSTRUCTIONS",
    llm,
    tools: () => tools,
    skillDirs: () => [],
    maxSteps: 4,
    logger: new RecordingLogger(),
  });
  return { runtime };
}

const echo: AgentTool = {
  name: "echo",
  description: "Echoes the word back.",
  inputSchema: {
    type: "object",
    properties: { word: { type: "string" } },
    required: ["word"],
  },
  sideEffects: false,
  source: "test",
  execute: async (args) => ({ echoed: (args as { word: string }).word }),
};

describe("agent runtime over OpenAiCompatibleProvider and the fake OpenAI server", () => {
  it("runs a tool round over HTTP and returns the final answer", async () => {
    fake.script([
      { toolCalls: [{ name: "echo", arguments: '{"word":"hi"}' }] },
      { text: "final answer over http" },
    ]);
    const { runtime } = runtimeOverHttp([echo]);
    const result = await runtime.generate({ messages: [{ role: "user", content: "echo hi" }] });

    expect(result.text).toBe("final answer over http");
    expect(result.toolCalls).toEqual([
      { name: "echo", args: { word: "hi" }, result: { echoed: "hi" } },
    ]);
    expect(fake.requests).toHaveLength(2);
    const first = fake.requests[0]?.body as {
      model: string;
      messages: Array<{ role: string }>;
      tools: Array<{ function: { name: string } }>;
    };
    expect(first.model).toBe("fake-chat");
    expect(first.messages[0]?.role).toBe("system");
    expect(first.tools.map((t) => t.function.name)).toEqual(["echo"]);
    const second = fake.requests[1]?.body as { messages: Array<{ role: string }> };
    expect(second.messages.map((m) => m.role)).toContain("tool");
  });

  it("streams text and tool events over HTTP", async () => {
    fake.script([
      { toolCalls: [{ name: "echo", arguments: '{"word":"yo"}' }] },
      { text: "streamed over http" },
    ]);
    const { runtime } = runtimeOverHttp([echo]);
    const events: AgentEvent[] = [];
    for await (const event of runtime.stream({ messages: [{ role: "user", content: "x" }] })) {
      events.push(event);
    }
    const text = events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    expect(text).toBe("streamed over http");
    expect(events).toContainEqual({ type: "tool", name: "echo", phase: "start" });
    expect(events.at(-1)?.type).toBe("finish");
  });
});
