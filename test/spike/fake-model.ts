/**
 * Spike helper: a LanguageModelV2 bridge that delegates to an in-test fake provider.
 * No network. The provider is a plain function that receives the raw AI SDK v2 call
 * options (prompt, tools, ...) and returns the next scripted reply.
 */
import type { MastraModelConfig } from "@mastra/core/llm";

/** The AI SDK v2 model interface, derived from the type Mastra accepts (it is not re-exported). */
export type LanguageModelV2 = Extract<MastraModelConfig, { specificationVersion: "v2" }>;
export type LanguageModelV2CallOptions = Parameters<LanguageModelV2["doGenerate"]>[0];
export type LanguageModelV2StreamPart =
  Awaited<ReturnType<LanguageModelV2["doStream"]>> extends { stream: ReadableStream<infer P> }
    ? P
    : never;

/** One scripted model turn. */
export type FakeReply =
  | { kind: "text"; text: string }
  | { kind: "tool-call"; toolName: string; input: Record<string, unknown>; toolCallId?: string };

/** Records every call the agent makes so tests can inspect what the model received. */
export interface FakeCall {
  options: LanguageModelV2CallOptions;
  mode: "generate" | "stream";
}

export type FakeResponder = (call: FakeCall, callIndex: number) => FakeReply;

/** Splits text into small chunks to simulate token streaming. */
function chunk(text: string, size = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/**
 * Minimal LanguageModelV2 implementation. Mastra calls doGenerate / doStream with the
 * standardized prompt; we answer from `responder`.
 */
export class FakeChatModel {
  readonly specificationVersion = "v2" as const;
  readonly provider = "fake";
  readonly modelId = "fake-model-1";
  readonly supportedUrls: Record<string, RegExp[]> = {};
  readonly calls: FakeCall[] = [];

  constructor(private readonly responder: FakeResponder) {}

  private next(options: LanguageModelV2CallOptions, mode: FakeCall["mode"]): FakeReply {
    const call: FakeCall = { options, mode };
    this.calls.push(call);
    return this.responder(call, this.calls.length - 1);
  }

  async doGenerate(options: LanguageModelV2CallOptions) {
    const reply = this.next(options, "generate");
    if (reply.kind === "text") {
      return {
        content: [{ type: "text" as const, text: reply.text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      };
    }
    return {
      content: [
        {
          type: "tool-call" as const,
          toolCallId: reply.toolCallId ?? `call-${this.calls.length}`,
          toolName: reply.toolName,
          input: JSON.stringify(reply.input),
        },
      ],
      finishReason: "tool-calls" as const,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV2CallOptions) {
    const reply = this.next(options, "stream");
    const parts: Array<Record<string, unknown>> = [{ type: "stream-start", warnings: [] }];
    if (reply.kind === "text") {
      parts.push({ type: "text-start", id: "t1" });
      for (const delta of chunk(reply.text)) parts.push({ type: "text-delta", id: "t1", delta });
      parts.push({ type: "text-end", id: "t1" });
    } else {
      parts.push({
        type: "tool-call",
        toolCallId: reply.toolCallId ?? `call-${this.calls.length}`,
        toolName: reply.toolName,
        input: JSON.stringify(reply.input),
      });
    }
    const finishReason = reply.kind === "text" ? "stop" : "tool-calls";
    parts.push({
      type: "finish",
      finishReason,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const stream = new ReadableStream({
      start(controller) {
        for (const p of parts) controller.enqueue(p);
        controller.close();
      },
    });
    return { stream: stream as never };
  }
}
