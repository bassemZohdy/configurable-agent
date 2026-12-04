/**
 * Adapts a ports-level {@link LlmProvider} to the AI SDK v2 language-model interface that
 * Mastra's `Agent` accepts as `model`. This module lives in the framework layer, so it may
 * import `@mastra/*`; the core and config layers must not.
 */
import type { MastraModelConfig } from "@mastra/core/llm";
import type {
  ChatChunk,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  FinishReason,
  LlmProvider,
  ToolCall,
  ToolSpec,
  Usage,
} from "../core/ports.js";

/** The AI SDK v2 model interface. Mastra does not re-export it, so it is derived here. */
export type LanguageModelV2 = Extract<MastraModelConfig, { specificationVersion: "v2" }>;
type CallOptions = Parameters<LanguageModelV2["doGenerate"]>[0];
type Prompt = CallOptions["prompt"];
type Part = Prompt[number]["content"] extends infer C
  ? C extends Array<infer P>
    ? P
    : never
  : never;
/** One stream part emitted by the V2 model. */
export type LanguageModelV2StreamPart =
  Awaited<ReturnType<LanguageModelV2["doStream"]>> extends { stream: ReadableStream<infer P> }
    ? P
    : never;

/** Options for {@link createModelBridge}. */
export interface ModelBridgeOptions {
  /** Provider name reported to Mastra. Defaults to the provider's `id`. */
  providerName?: string;
}

/** Text part id used for the single text block of a streamed response. */
const TEXT_ID = "text-0";

/**
 * Creates a V2 language model that delegates every call to `llm`.
 * `modelId` is read from the provider on each access, so a failover to another endpoint is
 * reflected at once.
 * @param llm Provider that serves the chat requests.
 * @param opts Optional naming overrides.
 * @returns An object Mastra's `Agent` accepts as `model`.
 * @throws Error from the calls when the prompt holds content the port cannot carry.
 */
export function createModelBridge(
  llm: LlmProvider,
  opts: ModelBridgeOptions = {},
): LanguageModelV2 {
  const model = {
    specificationVersion: "v2" as const,
    provider: opts.providerName ?? llm.id,
    supportedUrls: {},
    get modelId(): string {
      return llm.model;
    },
    async doGenerate(options: CallOptions) {
      const response = await llm.chat(toChatRequest(options));
      return {
        content: responseParts(response),
        finishReason: mapFinish(response.finishReason),
        usage: mapUsage(response.usage),
        warnings: [],
      };
    },
    async doStream(options: CallOptions) {
      return { stream: streamParts(llm, options) };
    },
  };
  return model as unknown as LanguageModelV2;
}

/**
 * Maps V2 call options to a ports request.
 * @param options Options Mastra passed to the model.
 * @returns The chat request for the provider.
 * @throws Error when the prompt or tool list holds content the port cannot represent.
 */
function toChatRequest(options: CallOptions): ChatRequest {
  const tools = (options.tools ?? []).map(toToolSpec);
  const req: ChatRequest = { messages: options.prompt.flatMap(toChatMessages) };
  if (tools.length > 0) req.tools = tools;
  const choice = mapToolChoice(options.toolChoice?.type);
  if (choice) req.toolChoice = choice;
  if (options.temperature !== undefined) req.temperature = options.temperature;
  if (options.maxOutputTokens !== undefined) req.maxTokens = options.maxOutputTokens;
  if (options.abortSignal) req.signal = options.abortSignal;
  return req;
}

/**
 * Maps one V2 tool declaration to a port tool spec.
 * @param tool Tool declared by Mastra.
 * @returns The tool spec.
 * @throws Error for provider-defined tools, which the port cannot carry.
 */
function toToolSpec(tool: NonNullable<CallOptions["tools"]>[number]): ToolSpec {
  if (tool.type !== "function") {
    throw new Error(`provider-defined tool "${tool.name}" is not supported by the LLM port`);
  }
  return {
    name: tool.name,
    description: tool.description ?? "",
    parameters: tool.inputSchema as Record<string, unknown>,
  };
}

/**
 * Maps the V2 tool choice to the port. The port has no way to force one named tool, so
 * `tool` is approximated as `required`.
 * @param type V2 tool choice type.
 * @returns The port tool choice, or undefined when the provider default applies.
 */
function mapToolChoice(type: string | undefined): ChatRequest["toolChoice"] {
  switch (type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "required":
    case "tool":
      return "required";
    default:
      return undefined;
  }
}

/**
 * Maps one V2 prompt message to port messages. A tool message with several results becomes
 * one port message per result, because the port carries one result per message.
 * @param message Message in the standardized prompt.
 * @returns The equivalent port messages.
 * @throws Error for roles or content the port cannot carry.
 */
function toChatMessages(message: Prompt[number]): ChatMessage[] {
  switch (message.role) {
    case "system":
      return [{ role: "system", content: message.content }];
    case "user":
      return [{ role: "user", content: userText(message.content) }];
    case "assistant":
      return [assistantMessage(message.content)];
    case "tool":
      return toolMessages(message.content);
    default:
      throw new Error(`message role "${(message as { role: string }).role}" is not supported`);
  }
}

/**
 * Joins the text parts of a user message. Any other part is rejected.
 * @param content User content parts.
 * @returns The joined text.
 * @throws Error naming the first unsupported part type.
 */
function userText(content: unknown): string {
  if (typeof content === "string") return content;
  const parts = content as Array<{ type: string; text?: string }>;
  for (const part of parts) {
    if (part.type !== "text") {
      throw new Error(`user content part "${part.type}" is not supported; only text is allowed`);
    }
  }
  return parts.map((part) => part.text ?? "").join("\n");
}

/**
 * Maps an assistant message with optional text and tool-call parts.
 * @param content Assistant content parts.
 * @returns The port assistant message.
 * @throws Error for part types other than text and tool-call.
 */
function assistantMessage(content: unknown): ChatMessage {
  if (typeof content === "string") return { role: "assistant", content };
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const part of content as Array<Part & { type: string }>) {
    if (part.type === "text") {
      texts.push((part as { text: string }).text);
    } else if (part.type === "tool-call") {
      const call = part as unknown as { toolCallId: string; toolName: string; input: unknown };
      toolCalls.push({
        id: call.toolCallId,
        name: call.toolName,
        arguments: JSON.stringify(call.input),
      });
    } else {
      throw new Error(`assistant content part "${part.type}" is not supported`);
    }
  }
  const message: ChatMessage = {
    role: "assistant",
    content: texts.length > 0 ? texts.join("") : null,
  };
  if (toolCalls.length > 0) message.toolCalls = toolCalls;
  return message;
}

/**
 * Maps a tool message to one port `tool` message per result.
 * @param content Tool-result parts.
 * @returns The port tool messages, in order.
 * @throws Error when a part is not a tool-result part.
 */
function toolMessages(content: unknown): ChatMessage[] {
  const parts = content as Array<{ type: string }>;
  return parts.map((part) => {
    if (part.type !== "tool-result") {
      throw new Error(`tool content part "${part.type}" is not supported`);
    }
    const result = part as unknown as { toolCallId: string; toolName: string; output: unknown };
    return {
      role: "tool",
      content: toolOutputText(result.output),
      toolCallId: result.toolCallId,
      name: result.toolName,
    };
  });
}

/**
 * Renders a tool output as text. Strings pass through; anything else is JSON-encoded.
 * @param output V2 tool output, either a bare value or a `{ type, value }` wrapper.
 * @returns The output as text.
 */
function toolOutputText(output: unknown): string {
  const value =
    typeof output === "object" && output !== null && "type" in output && "value" in output
      ? (output as { value: unknown }).value
      : output;
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
}

/**
 * Maps a complete port response to V2 content parts.
 * @param response Response from the provider.
 * @returns Text and tool-call parts.
 */
function responseParts(response: ChatResponse) {
  const parts: Array<
    | { type: "text"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
  > = [];
  if (response.content) parts.push({ type: "text", text: response.content });
  for (const call of response.toolCalls) {
    parts.push({
      type: "tool-call",
      toolCallId: call.id,
      toolName: call.name,
      input: call.arguments,
    });
  }
  return parts;
}

/**
 * Maps a port finish reason to the V2 vocabulary.
 * @param reason Port finish reason.
 * @returns The V2 finish reason.
 */
function mapFinish(reason: FinishReason): "stop" | "tool-calls" | "length" | "error" {
  switch (reason) {
    case "tool_calls":
      return "tool-calls";
    case "length":
      return "length";
    case "error":
      return "error";
    default:
      return "stop";
  }
}

/**
 * Maps port usage to the V2 usage shape.
 * @param usage Usage reported by the provider, if any.
 * @returns V2 usage, or undefined when the provider reported none.
 */
function mapUsage(usage: Usage | undefined) {
  if (!usage) return undefined;
  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    totalTokens: usage.promptTokens + usage.completionTokens,
  };
}

/**
 * Produces the V2 stream for one call. Errors from the provider error the stream, and an
 * abort from the caller cancels the upstream iteration.
 * @param llm Provider to stream from.
 * @param options V2 call options.
 * @returns A readable stream of V2 parts.
 */
function streamParts(
  llm: LlmProvider,
  options: CallOptions,
): ReadableStream<LanguageModelV2StreamPart> {
  const iterator = llm.chatStream(toChatRequest(options))[Symbol.asyncIterator]();
  const assembler = new StreamAssembler();
  const signal = options.abortSignal;
  return new ReadableStream<LanguageModelV2StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
    },
    async pull(controller) {
      try {
        await pumpUntilOutput(controller, iterator, assembler, signal);
      } catch (err) {
        controller.error(err);
        void iterator.return?.(undefined)?.catch(() => undefined);
      }
    },
    cancel() {
      void iterator.return?.(undefined)?.catch(() => undefined);
    },
  });
}

/**
 * Reads upstream chunks until at least one V2 part is ready, then enqueues the parts. Chunks
 * that produce no part (argument deltas) are consumed here so the stream never stalls on an
 * empty pull. Closes the stream after the finish part or when the upstream ends.
 * @param controller Controller of the outgoing stream.
 * @param iterator Upstream iterator.
 * @param assembler Assembler that turns chunks into parts.
 * @param signal Caller's abort signal, if any.
 */
async function pumpUntilOutput(
  controller: ReadableStreamDefaultController<LanguageModelV2StreamPart>,
  iterator: AsyncIterator<ChatChunk>,
  assembler: StreamAssembler,
  signal: AbortSignal | undefined,
): Promise<void> {
  for (;;) {
    const next = await untilAborted(iterator.next(), signal);
    const parts = next.done ? assembler.end() : assembler.push(next.value);
    if (parts.length === 0 && !next.done) continue;
    for (const part of parts) controller.enqueue(part);
    if (next.done || assembler.finished) {
      controller.close();
      void iterator.return?.(undefined)?.catch(() => undefined);
    }
    return;
  }
}

/**
 * Settles with `promise`, or rejects as soon as `signal` aborts, whichever comes first.
 * @param promise Pending upstream read.
 * @param signal Caller's abort signal, if any.
 * @returns The promise's result.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Returns the abort reason, or a generic error when the signal carries none.
 * @param signal Aborted signal.
 * @returns The error to reject with.
 */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("aborted");
}

/** A tool call being assembled from streamed argument deltas. */
interface PendingCall {
  id?: string;
  name?: string;
  args: string;
}

/**
 * Turns port chunks into V2 stream parts. Text is one text block; tool-call arguments are
 * assembled per index and emitted as complete calls just before the finish part.
 */
export class StreamAssembler {
  /** Whether the finish chunk has been seen. */
  finished = false;
  private textOpen = false;
  private readonly calls = new Map<number, PendingCall>();

  /**
   * Consumes one chunk.
   * @param chunk Chunk from the provider.
   * @returns Parts to emit now.
   */
  push(chunk: ChatChunk): LanguageModelV2StreamPart[] {
    if (this.finished) return [];
    switch (chunk.type) {
      case "text":
        return this.textDelta(chunk.delta);
      case "tool_call":
        this.accumulate(chunk);
        return [];
      case "finish":
        return this.finish(chunk.finishReason, chunk.usage);
    }
  }

  /**
   * Called when the provider ends without a finish chunk.
   * @returns Never returns normally.
   * @throws Error, because a stream without a finish chunk is truncated.
   */
  end(): LanguageModelV2StreamPart[] {
    if (this.finished) return [];
    throw new Error("LLM stream ended before a finish chunk; the response is incomplete");
  }

  private textDelta(delta: string): LanguageModelV2StreamPart[] {
    const out: LanguageModelV2StreamPart[] = [];
    if (!this.textOpen) {
      this.textOpen = true;
      out.push({ type: "text-start", id: TEXT_ID });
    }
    out.push({ type: "text-delta", id: TEXT_ID, delta });
    return out;
  }

  private accumulate(chunk: Extract<ChatChunk, { type: "tool_call" }>): void {
    const call = this.calls.get(chunk.index) ?? { args: "" };
    if (chunk.id !== undefined) call.id = chunk.id;
    if (chunk.name !== undefined) call.name = chunk.name;
    if (chunk.argumentsDelta) call.args += chunk.argumentsDelta;
    this.calls.set(chunk.index, call);
  }

  private finish(reason: FinishReason, usage: Usage | undefined): LanguageModelV2StreamPart[] {
    this.finished = true;
    const out: LanguageModelV2StreamPart[] = [];
    if (this.textOpen) out.push({ type: "text-end", id: TEXT_ID });
    out.push(...this.completedCalls());
    out.push({ type: "finish", finishReason: mapFinish(reason), usage: mapUsage(usage) } as never);
    return out;
  }

  private completedCalls(): LanguageModelV2StreamPart[] {
    const indices = [...this.calls.keys()].sort((a, b) => a - b);
    return indices.map((index) => {
      const call = this.calls.get(index) as PendingCall;
      if (!call.name) throw new Error(`tool call at index ${index} has no name`);
      return {
        type: "tool-call" as const,
        toolCallId: call.id ?? `call_${index}`,
        toolName: call.name,
        input: call.args.trim() === "" ? "{}" : call.args,
      } as LanguageModelV2StreamPart;
    });
  }
}
