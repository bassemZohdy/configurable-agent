/**
 * Assumption A: a hand-written LanguageModelV2 bridge drives a Mastra Agent
 * (generate, stream, one tool round-trip, and a one-round cap) with no network.
 */
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeChatModel, type FakeReply, type LanguageModelV2 } from "./fake-model.js";

let toolRuns = 0;
const echoTool = createTool({
  id: "echo",
  description: "Echoes the given word back.",
  inputSchema: z.object({ word: z.string() }),
  outputSchema: z.object({ echoed: z.string() }),
  execute: async ({ word }) => {
    toolRuns++;
    return { echoed: `echo:${word}` };
  },
});

/** Turn 1 calls the tool; once a tool result is in the prompt, answer with final text. */
function toolThenText(): FakeReply {
  return { kind: "tool-call", toolName: "echo", input: { word: "hi" } };
}

function makeAgent(model: FakeChatModel, extra: Record<string, unknown> = {}) {
  return new Agent({
    id: "spike-a",
    name: "spike-a",
    instructions: "You are a spike agent.",
    model: model as unknown as LanguageModelV2,
    tools: { echo: echoTool },
    ...extra,
  });
}

describe("Assumption A: custom LanguageModelV2 bridge", () => {
  it("agent.generate returns fake text", async () => {
    const model = new FakeChatModel(() => ({ kind: "text", text: "hello from fake" }));
    const agent = makeAgent(model, { tools: {} });
    const result = await agent.generate("say hello");
    expect(result.text).toBe("hello from fake");
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]?.mode).toBe("generate");
  });

  it("agent.stream yields text deltas", async () => {
    const model = new FakeChatModel(() => ({ kind: "text", text: "streamed reply text" }));
    const agent = makeAgent(model, { tools: {} });
    const out = await agent.stream("stream please");
    const deltas: string[] = [];
    for await (const part of out.fullStream) {
      if (part.type === "text-delta") deltas.push(part.payload.text);
    }
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("")).toBe("streamed reply text");
    expect(await out.text).toBe("streamed reply text");
  });

  it("tool-call round-trip: tool runs, model is re-called with the result, final text returned", async () => {
    const model = new FakeChatModel((_call, i) =>
      i === 0 ? toolThenText() : { kind: "text", text: "final after tool" },
    );
    const agent = makeAgent(model);
    const result = await agent.generate("use the echo tool with hi", { maxSteps: 3 });
    expect(result.text).toBe("final after tool");
    expect(model.calls).toHaveLength(2);
    // The second call's prompt must contain the tool result message.
    const secondPrompt = model.calls[1]?.options.prompt ?? [];
    const toolMsg = secondPrompt.find((m) => m.role === "tool");
    expect(toolMsg).toBeDefined();
    expect(JSON.stringify(toolMsg)).toContain("echo:hi");
  });

  it("maxSteps caps the loop to ONE tool-call round", async () => {
    toolRuns = 0;
    // The model would call the tool forever; maxSteps must stop it.
    const model = new FakeChatModel(() => toolThenText());
    const agent = makeAgent(model);
    const result = await agent.generate("loop", { maxSteps: 2 });
    // 2 model calls = tool round + the capped follow-up. No third call.
    expect(model.calls).toHaveLength(2);
    expect(result.steps.length).toBeLessThanOrEqual(2);
    // Finding: every model step that returns a tool call executes it, including the last allowed
    // step. The loop stops after step 2 without a third model call, so the tool ran twice here.
    expect(toolRuns).toBe(2);
  });

  it("maxSteps: 1 makes exactly one model call; the tool still executes in that step and no follow-up call happens", async () => {
    let executed = 0;
    const counting = createTool({
      id: "count",
      description: "counts",
      inputSchema: z.object({}),
      execute: async () => {
        executed++;
        return { ok: true };
      },
    });
    const model = new FakeChatModel(() => ({ kind: "tool-call", toolName: "count", input: {} }));
    const agent = makeAgent(model, { tools: { count: counting } });
    const result = await agent.generate("x", { maxSteps: 1 });
    expect(model.calls).toHaveLength(1);
    // Finding: maxSteps counts model calls; the tool runs in the last allowed step.
    expect(executed).toBe(1);
    expect(result.steps.length).toBe(1);
  });

  it("records what the model receives: prompt parts and tool schema format", async () => {
    const model = new FakeChatModel((_c, i) =>
      i === 0 ? toolThenText() : { kind: "text", text: "done" },
    );
    const agent = makeAgent(model);
    await agent.generate("inspect", { maxSteps: 3 });
    const first = model.calls[0]?.options ?? { prompt: [] };
    // eslint-disable-next-line no-console
    console.log(
      "PROMPT ROLES",
      first.prompt.map((m) => m.role),
    );
    // eslint-disable-next-line no-console
    console.log("TOOLS", JSON.stringify(first.tools));
    expect(first.tools?.some((t) => t.type === "function" && t.name === "echo")).toBe(true);
    const tool = first.tools?.find((t) => t.type === "function" && t.name === "echo");
    expect(tool && "inputSchema" in tool).toBe(true);
  });
});
