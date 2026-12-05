import { describe, expect, it } from "vitest";
import { createModelBridge, type LanguageModelV2 } from "../../../src/mastra/model-bridge.js";
import { ScriptedLlm } from "./helpers.js";

type CallOptions = Parameters<LanguageModelV2["doGenerate"]>[0];
type StreamPart =
  Awaited<ReturnType<LanguageModelV2["doStream"]>> extends {
    stream: ReadableStream<infer P>;
  }
    ? P
    : never;

/** The generate result shape the bridge returns (the V2 type is a union with the stream result). */
interface GenerateResult {
  content: Array<Record<string, unknown>>;
  finishReason: string;
  usage?: Record<string, unknown>;
}

/**
 * Calls doGenerate and narrows the union result to the generate shape.
 * @param bridge Model under test.
 * @param o Call options.
 * @returns The generate result.
 */
async function generate(bridge: LanguageModelV2, o: CallOptions): Promise<GenerateResult> {
  return (await bridge.doGenerate(o)) as unknown as GenerateResult;
}

/**
 * Builds V2 call options with an empty prompt by default.
 * @param over Fields to override.
 * @returns Call options cast to the V2 type.
 */
function options(over: Partial<Record<string, unknown>> = {}): CallOptions {
  return { prompt: [], ...over } as unknown as CallOptions;
}

/**
 * Drains a V2 stream into an array of parts.
 * @param stream Stream to read.
 * @returns Every part in order.
 */
async function drain(stream: ReadableStream<StreamPart>): Promise<StreamPart[]> {
  const parts: StreamPart[] = [];
  for await (const part of stream as AsyncIterable<StreamPart>) parts.push(part);
  return parts;
}

describe("createModelBridge: specification", () => {
  it("exposes a V2 model whose provider name defaults to the llm id", () => {
    const bridge = createModelBridge(new ScriptedLlm([{ text: "x" }]));
    expect(bridge.specificationVersion).toBe("v2");
    expect(bridge.provider).toBe("scripted");
    expect(bridge.supportedUrls).toEqual({});
  });

  it("uses providerName when given", () => {
    const bridge = createModelBridge(new ScriptedLlm([{ text: "x" }]), {
      providerName: "custom-openai",
    });
    expect(bridge.provider).toBe("custom-openai");
  });

  it("reads modelId from the provider on every access, so failover is visible", () => {
    const llm = new ScriptedLlm([{ text: "x" }], "primary-model");
    const bridge = createModelBridge(llm);
    expect(bridge.modelId).toBe("primary-model");
    llm.setModel("secondary-model");
    expect(bridge.modelId).toBe("secondary-model");
  });
});

describe("createModelBridge: doGenerate prompt mapping", () => {
  it("maps system, user, assistant tool calls and tool results into ports messages", async () => {
    const llm = new ScriptedLlm([{ text: "done" }]);
    const bridge = createModelBridge(llm);
    await bridge.doGenerate(
      options({
        prompt: [
          { role: "system", content: "be brief" },
          { role: "user", content: [{ type: "text", text: "weather?" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "checking" },
              {
                type: "tool-call",
                toolCallId: "c1",
                toolName: "weather",
                input: { city: "Paris" },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "c1",
                toolName: "weather",
                output: { type: "json", value: { temp: 21 } },
              },
            ],
          },
        ],
      }),
    );
    const messages = llm.requests[0]?.messages ?? [];
    expect(messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "weather?" },
      {
        role: "assistant",
        content: "checking",
        toolCalls: [{ id: "c1", name: "weather", arguments: '{"city":"Paris"}' }],
      },
      { role: "tool", content: '{"temp":21}', toolCallId: "c1", name: "weather" },
    ]);
  });

  it("joins multiple user text parts and passes string tool outputs through", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    await createModelBridge(llm).doGenerate(
      options({
        prompt: [
          {
            role: "user",
            content: [
              { type: "text", text: "first" },
              { type: "text", text: "second" },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "c2",
                toolName: "echo",
                output: { type: "text", value: "plain" },
              },
            ],
          },
        ],
      }),
    );
    const messages = llm.requests[0]?.messages ?? [];
    expect(messages[0]).toEqual({ role: "user", content: "first\nsecond" });
    expect(messages[1]).toEqual({ role: "tool", content: "plain", toolCallId: "c2", name: "echo" });
  });

  it("splits a tool message holding parallel results into one port message per result", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    await createModelBridge(llm).doGenerate(
      options({
        prompt: [
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "p1",
                toolName: "a",
                output: { type: "text", value: "A" },
              },
              {
                type: "tool-result",
                toolCallId: "p2",
                toolName: "b",
                output: { type: "json", value: { n: 2 } },
              },
            ],
          },
        ],
      }),
    );
    expect(llm.requests[0]?.messages).toEqual([
      { role: "tool", content: "A", toolCallId: "p1", name: "a" },
      { role: "tool", content: '{"n":2}', toolCallId: "p2", name: "b" },
    ]);
  });

  it("rejects non-text user parts with a clear error", async () => {
    const bridge = createModelBridge(new ScriptedLlm([{ text: "x" }]));
    await expect(
      bridge.doGenerate(
        options({
          prompt: [
            {
              role: "user",
              content: [{ type: "file", data: "AAAA", mediaType: "image/png" }],
            },
          ],
        }),
      ),
    ).rejects.toThrow(/user content part "file" is not supported/);
  });
});

describe("createModelBridge: doGenerate request options and results", () => {
  it("maps tools, tool choice, temperature, max tokens and the abort signal", async () => {
    const llm = new ScriptedLlm([{ text: "x" }]);
    const controller = new AbortController();
    await createModelBridge(llm).doGenerate(
      options({
        tools: [
          {
            type: "function",
            name: "weather",
            description: "Weather lookup",
            inputSchema: { type: "object", properties: { city: { type: "string" } } },
          },
        ],
        toolChoice: { type: "required" },
        temperature: 0.2,
        maxOutputTokens: 64,
        abortSignal: controller.signal,
      }),
    );
    const req = llm.requests[0];
    expect(req?.tools).toEqual([
      {
        name: "weather",
        description: "Weather lookup",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    ]);
    expect(req?.toolChoice).toBe("required");
    expect(req?.temperature).toBe(0.2);
    expect(req?.maxTokens).toBe(64);
    expect(req?.signal).toBe(controller.signal);
  });

  it("omits tools when none are given and maps toolChoice none", async () => {
    const llm = new ScriptedLlm([{ text: "x" }]);
    await createModelBridge(llm).doGenerate(options({ toolChoice: { type: "none" } }));
    expect(llm.requests[0]?.tools).toBeUndefined();
    expect(llm.requests[0]?.toolChoice).toBe("none");
  });

  it("returns text with stop, and usage in V2 shape", async () => {
    const llm = new ScriptedLlm([
      { text: "hello", usage: { promptTokens: 7, completionTokens: 3 } },
    ]);
    const result = await generate(createModelBridge(llm), options());
    expect(result.content).toEqual([{ type: "text", text: "hello" }]);
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it("returns tool calls with JSON-string input and the tool-calls finish reason", async () => {
    const llm = new ScriptedLlm([
      { toolCalls: [{ id: "t9", name: "lookup", arguments: '{"q":"x"}' }] },
    ]);
    const result = await generate(createModelBridge(llm), options());
    expect(result.content).toEqual([
      { type: "tool-call", toolCallId: "t9", toolName: "lookup", input: '{"q":"x"}' },
    ]);
    expect(result.finishReason).toBe("tool-calls");
  });

  it("maps length and error finish reasons", async () => {
    const bridge = createModelBridge(
      new ScriptedLlm([
        { text: "cut", finishReason: "length" },
        { text: "", finishReason: "error" },
      ]),
    );
    expect((await generate(bridge, options())).finishReason).toBe("length");
    expect((await generate(bridge, options())).finishReason).toBe("error");
  });
});

describe("createModelBridge: doStream", () => {
  it("streams text deltas between text-start and text-end, then finish", async () => {
    const llm = new ScriptedLlm([{ text: "streamed reply" }]);
    const { stream } = await createModelBridge(llm).doStream(options());
    const parts = await drain(stream);
    expect(parts[0]).toMatchObject({ type: "stream-start" });
    const deltas = parts.filter((p) => p.type === "text-delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((p) => (p as { delta: string }).delta).join("")).toBe("streamed reply");
    expect(parts.map((p) => p.type)).toEqual([
      "stream-start",
      "text-start",
      ...deltas.map(() => "text-delta"),
      "text-end",
      "finish",
    ]);
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: "stop" });
  });

  it("assembles a tool call from argument deltas and emits it before finish", async () => {
    const llm = new ScriptedLlm([
      { toolCalls: [{ id: "call-a", name: "weather", arguments: '{"city":"Lyon"}' }] },
    ]);
    const { stream } = await createModelBridge(llm).doStream(options());
    const parts = await drain(stream);
    const calls = parts.filter((p) => p.type === "tool-call");
    expect(calls).toEqual([
      { type: "tool-call", toolCallId: "call-a", toolName: "weather", input: '{"city":"Lyon"}' },
    ]);
    const finishIndex = parts.findIndex((p) => p.type === "finish");
    expect(parts.indexOf(calls[0] as StreamPart)).toBeLessThan(finishIndex);
    expect(parts[finishIndex]).toMatchObject({ finishReason: "tool-calls" });
  });

  it("keeps parallel tool calls apart by index", async () => {
    const llm = new ScriptedLlm([
      {
        chunks: [
          { type: "tool_call", index: 1, id: "b", name: "second", argumentsDelta: '{"n":' },
          { type: "tool_call", index: 0, id: "a", name: "first", argumentsDelta: '{"m":1}' },
          { type: "tool_call", index: 1, argumentsDelta: "2}" },
          { type: "finish", finishReason: "tool_calls" },
        ],
      },
    ]);
    const { stream } = await createModelBridge(llm).doStream(options());
    const calls = (await drain(stream)).filter((p) => p.type === "tool-call");
    expect(calls).toEqual([
      { type: "tool-call", toolCallId: "a", toolName: "first", input: '{"m":1}' },
      { type: "tool-call", toolCallId: "b", toolName: "second", input: '{"n":2}' },
    ]);
  });

  it("errors the stream when the provider fails mid-stream instead of hanging", async () => {
    const llm = new ScriptedLlm([
      {
        chunks: [{ type: "text", delta: "partial" }],
        errorAfterChunks: new Error("upstream broke"),
      },
    ]);
    const { stream } = await createModelBridge(llm).doStream(options());
    await expect(drain(stream)).rejects.toThrow("upstream broke");
  });

  it("cancels the upstream iteration when the caller aborts", async () => {
    const llm = new ScriptedLlm([
      { chunks: [{ type: "text", delta: "a" }], hangUntilAborted: true },
    ]);
    const controller = new AbortController();
    const { stream } = await createModelBridge(llm).doStream(
      options({ abortSignal: controller.signal }),
    );
    const reader = stream.getReader();
    await reader.read(); // stream-start
    await reader.read(); // text-start
    await reader.read(); // text-delta
    const pending = reader.read(); // waits on the hanging upstream
    controller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
    expect(llm.requests[0]?.signal?.aborted).toBe(true);
  });

  it("rejects a tool call that never got a name", async () => {
    const llm = new ScriptedLlm([
      {
        chunks: [
          { type: "tool_call", index: 0, argumentsDelta: "{}" },
          { type: "finish", finishReason: "tool_calls" },
        ],
      },
    ]);
    const { stream } = await createModelBridge(llm).doStream(options());
    await expect(drain(stream)).rejects.toThrow(/tool call at index 0 has no name/);
  });
});
