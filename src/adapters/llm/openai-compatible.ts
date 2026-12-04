import { hasUserinfo, MASK, maskUrlsInText } from "../../core/mask.js";
import type {
  ChatChunk,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  FinishReason,
  LlmProvider,
  ToolCall,
  Usage,
} from "../../core/ports.js";
import { TimeoutError, withTimeout } from "../../core/resilience.js";

/** Configuration for {@link OpenAiCompatibleProvider}. */
export interface OpenAiCompatibleOptions {
  /** Identifier of this endpoint, used in logs and errors. */
  id: string;
  /** Base URL including the API version path, such as `https://host/v1`. A trailing slash is allowed. */
  baseUrl: string;
  /** Chat model name. */
  model: string;
  /** Bearer token sent with every request. It never appears in errors. */
  apiKey?: string;
  /** Embedding model name. Defaults to `model`. */
  embeddingModel?: string;
  /** Time limit for each request in milliseconds. For streams it applies to each read. */
  requestTimeoutMs: number;
  /** Fetch implementation, for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/**
 * Failure of a call to an OpenAI-compatible endpoint.
 * `retryable` is true for network errors, timeouts, 408, 409, 425, 429, 5xx and malformed
 * responses (an endpoint that answers badly should be failed over from).
 */
export class LlmHttpError extends Error {
  /** HTTP status, or undefined when no response was received. */
  readonly status: number | undefined;
  /** Whether the same call may succeed later or on another endpoint. */
  readonly retryable: boolean;
  /** Identifier of the endpoint that failed. */
  readonly providerId: string;
  /** Description of the failure without the provider prefix, with URLs already masked. */
  readonly detail: string;

  /**
   * URLs in the message are masked on construction. The provider also removes the api key
   * from errors before they leave its public methods.
   *
   * @param providerId Identifier of the endpoint.
   * @param message Description of the failure.
   * @param opts HTTP status, retryability and underlying cause.
   */
  constructor(
    providerId: string,
    message: string,
    opts: { status?: number; retryable: boolean; cause?: unknown },
  ) {
    const detail = maskUrlsInText(message);
    super(`${providerId}: ${detail}`, { cause: opts.cause });
    this.name = "LlmHttpError";
    this.providerId = providerId;
    this.detail = detail;
    this.status = opts.status;
    this.retryable = opts.retryable;
  }
}

/** Parsed fields of a streamed response that are needed after the last event. */
interface StreamState {
  sawToolCalls: boolean;
  sawDone: boolean;
  finishReason?: FinishReason;
  usage?: Usage;
}

/** Adapter for any server that speaks the OpenAI chat, embeddings and models API. */
export class OpenAiCompatibleProvider implements LlmProvider {
  /** Identifier of this endpoint. */
  readonly id: string;
  /** Chat model name. */
  readonly model: string;
  private readonly endpoint: string;
  private readonly embeddingModel: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  /**
   * @param opts Endpoint address, models, credentials and timeout.
   * @throws RangeError when an option is missing, the base URL is invalid or carries credentials, or the timeout is not positive.
   */
  constructor(opts: OpenAiCompatibleOptions) {
    requireText("id", opts.id);
    requireText("model", opts.model);
    requireText("baseUrl", opts.baseUrl);
    if (!(opts.requestTimeoutMs > 0) || !Number.isFinite(opts.requestTimeoutMs)) {
      throw new RangeError(
        `requestTimeoutMs must be a positive finite number, got ${opts.requestTimeoutMs}`,
      );
    }
    if (!isUrl(opts.baseUrl)) {
      throw new RangeError(`baseUrl of ${opts.id} is not a valid URL`);
    }
    if (hasUserinfo(opts.baseUrl)) {
      throw new RangeError(
        `baseUrl of ${opts.id} must not contain credentials; pass the key via apiKey instead`,
      );
    }
    this.id = opts.id;
    this.model = opts.model;
    this.endpoint = opts.baseUrl.replace(/\/+$/, "");
    this.embeddingModel = opts.embeddingModel || opts.model;
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.requestTimeoutMs;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  /**
   * Performs a non-streamed chat completion.
   * @param req Conversation, tools and sampling options.
   * @returns The model's text and tool calls.
   * @throws RangeError when a message is malformed.
   * @throws LlmHttpError on HTTP, network, timeout or malformed-response failure.
   * @throws The abort reason when the caller aborts.
   */
  async chat(req: ChatRequest): Promise<ChatResponse> {
    try {
      const json = await this.postJson(
        "/chat/completions",
        { ...chatFields(this.model, req), stream: false },
        req.signal,
        "chat",
      );
      return parseChatResponse(this.id, json);
    } catch (err) {
      throw this.sanitize(err);
    }
  }

  /**
   * Performs a streamed chat completion. Yields text and tool-call deltas, then exactly one
   * finish chunk.
   * @param req Conversation, tools and sampling options.
   * @returns Async iterable of chunks.
   * @throws LlmHttpError when the request fails or the stream ends before completion.
   * @throws The abort reason when the caller aborts.
   */
  async *chatStream(req: ChatRequest): AsyncGenerator<ChatChunk> {
    try {
      yield* this.streamChunks(req);
    } catch (err) {
      throw this.sanitize(err);
    }
  }

  /**
   * Reads the streamed completion. {@link chatStream} sanitises what this throws.
   * @param req Conversation, tools and sampling options.
   * @yields Text and tool-call deltas, then one finish chunk.
   */
  private async *streamChunks(req: ChatRequest): AsyncGenerator<ChatChunk> {
    const body = {
      ...chatFields(this.model, req),
      stream: true,
      stream_options: { include_usage: true },
    };
    const response = await this.run("chat stream", req.signal, async (signal) => {
      const res = await this.fetchImpl(this.url("/chat/completions"), {
        method: "POST",
        headers: this.headers("text/event-stream"),
        body: JSON.stringify(body),
        signal,
      });
      await assertOk(this.id, res);
      return res;
    });
    const reader = response.body?.getReader();
    if (reader === undefined) {
      throw malformed(this.id, "stream response has no body");
    }
    const readChunk = async (): Promise<Uint8Array | undefined> => {
      const result = await this.run("chat stream read", req.signal, async () => reader.read());
      return result.done ? undefined : result.value;
    };
    const state: StreamState = { sawToolCalls: false, sawDone: false };
    try {
      for await (const payload of sseDataPayloads(readChunk)) {
        if (payload === "[DONE]") {
          state.sawDone = true;
          break;
        }
        yield* mapStreamPayload(this.id, payload, state);
      }
      if (!state.sawDone && state.finishReason === undefined) {
        throw new LlmHttpError(this.id, "stream ended before completion", { retryable: true });
      }
      yield {
        type: "finish",
        finishReason: state.finishReason ?? (state.sawToolCalls ? "tool_calls" : "stop"),
        ...(state.usage === undefined ? {} : { usage: state.usage }),
      };
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  /**
   * Embeds texts with the embedding model.
   * @param texts Texts to embed.
   * @param signal Optional abort signal.
   * @returns One vector per text, in input order.
   * @throws LlmHttpError on HTTP, network, timeout or malformed-response failure.
   */
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    try {
      const json = await this.postJson(
        "/embeddings",
        { model: this.embeddingModel, input: texts },
        signal,
        "embeddings",
      );
      return parseEmbeddings(this.id, json, texts.length);
    } catch (err) {
      throw this.sanitize(err);
    }
  }

  /**
   * Checks reachability with `GET /models`.
   * @param signal Optional abort signal.
   * @throws LlmHttpError when the endpoint does not answer with a 2xx status.
   */
  async health(signal?: AbortSignal): Promise<void> {
    try {
      await this.run("health", signal, async (sigForFetch) => {
        const res = await this.fetchImpl(this.url("/models"), {
          method: "GET",
          headers: this.headers("application/json"),
          signal: sigForFetch,
        });
        await assertOk(this.id, res);
        await res.body?.cancel().catch(() => undefined);
      });
    } catch (err) {
      throw this.sanitize(err);
    }
  }

  /**
   * Removes the api key from an error before it leaves the provider. URLs were already
   * masked when the {@link LlmHttpError} was built. Other errors pass through unchanged.
   * @param err Thrown value.
   * @returns A copy of the error without the api key, or the original value.
   */
  private sanitize(err: unknown): unknown {
    if (!(err instanceof LlmHttpError)) {
      return err;
    }
    return new LlmHttpError(this.id, this.clean(err.detail), {
      status: err.status,
      retryable: err.retryable,
      cause: err.cause instanceof Error ? new Error(this.clean(err.cause.message)) : undefined,
    });
  }

  /**
   * Masks URLs and replaces every literal occurrence of the api key.
   * @param text Text that may echo a URL or the key.
   * @returns The cleaned text.
   */
  private clean(text: string): string {
    const withoutKey = this.apiKey ? text.split(this.apiKey).join(MASK) : text;
    return maskUrlsInText(withoutKey);
  }

  private url(path: string): string {
    return `${this.endpoint}${path}`;
  }

  private headers(accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      accept,
      "content-type": "application/json",
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async postJson(
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    label: string,
  ): Promise<unknown> {
    return this.run(label, signal, async (sigForFetch) => {
      const res = await this.fetchImpl(this.url(path), {
        method: "POST",
        headers: this.headers("application/json"),
        body: JSON.stringify(body),
        signal: sigForFetch,
      });
      await assertOk(this.id, res);
      return parseJson(this.id, await res.text());
    });
  }

  /**
   * Runs one request step under the timeout and converts failures to {@link LlmHttpError}.
   * @param label Operation name for the timeout message.
   * @param parent Caller's signal. Caller aborts are rethrown as the abort reason.
   * @param fn Step to run; receives a signal that aborts on timeout or caller abort.
   * @returns The step's result.
   */
  private async run<T>(
    label: string,
    parent: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await withTimeout(fn, this.timeoutMs, `${this.id} ${label}`, parent);
    } catch (err) {
      throw this.classify(err, parent);
    }
  }

  private classify(err: unknown, parent: AbortSignal | undefined): unknown {
    if (parent?.aborted) {
      return parent.reason;
    }
    if (err instanceof LlmHttpError) {
      return err;
    }
    if (err instanceof TimeoutError) {
      return new LlmHttpError(this.id, `timed out after ${this.timeoutMs}ms`, {
        retryable: true,
        cause: err,
      });
    }
    return new LlmHttpError(this.id, `network error: ${describeCause(err)}`, {
      retryable: true,
      cause: err,
    });
  }
}

/**
 * Throws a RangeError when a required text option is empty.
 * @param name Option name used in the message.
 * @param value Value to check.
 */
function requireText(name: string, value: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RangeError(`${name} must be a non-empty string`);
  }
}

/**
 * Tells whether a string parses as an absolute URL.
 * @param value Candidate URL.
 * @returns true when parsing succeeds.
 */
function isUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tells whether an HTTP status is worth retrying or failing over from.
 * @param status HTTP status code.
 * @returns true for 408, 409, 425, 429 and 5xx.
 */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/**
 * Throws an {@link LlmHttpError} for a non-2xx response. The body is discarded because it
 * may echo credentials.
 * @param providerId Endpoint identifier.
 * @param res Response to check.
 */
async function assertOk(providerId: string, res: Response): Promise<void> {
  if (res.ok) {
    return;
  }
  await res.body?.cancel().catch(() => undefined);
  throw new LlmHttpError(providerId, `HTTP ${res.status}`, {
    status: res.status,
    retryable: isRetryableStatus(res.status),
  });
}

/**
 * Builds a malformed-response error. Such a response is retryable so that the caller can
 * fail over from an endpoint that answers badly.
 * @param providerId Endpoint identifier.
 * @param detail What was wrong with the response.
 * @returns The error to throw.
 */
function malformed(providerId: string, detail: string): LlmHttpError {
  return new LlmHttpError(providerId, `malformed response: ${detail}`, { retryable: true });
}

/**
 * Renders an error's message and its cause for diagnostics.
 * @param err Thrown value.
 * @returns Text without request headers or credentials.
 */
function describeCause(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const cause = err.cause instanceof Error ? `: ${err.cause.message}` : "";
  return `${err.message}${cause}`;
}

/**
 * Parses JSON text from an endpoint. The parser's own message is not used because it
 * quotes part of the body, which may echo credentials.
 * @param providerId Endpoint identifier.
 * @param text Response text.
 * @returns Parsed value.
 * @throws LlmHttpError when the text is not JSON.
 */
function parseJson(providerId: string, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw malformed(providerId, "body is not JSON");
  }
}

/**
 * Tells whether a value is a plain JSON object.
 * @param value Value to check.
 * @returns true for non-null, non-array objects.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Asserts that a parsed value is an object.
 * @param providerId Endpoint identifier.
 * @param value Parsed value.
 * @param what Description used in the error.
 * @returns The value as a record.
 * @throws LlmHttpError when the value is not an object.
 */
function asRecord(providerId: string, value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw malformed(providerId, `${what} is not an object`);
  }
  return value;
}

/**
 * Reads an optional object field, treating absence as an empty object.
 * @param providerId Endpoint identifier.
 * @param value Parsed value, possibly undefined or null.
 * @param what Description used in the error.
 * @returns The record, or an empty record when absent.
 */
function optionalRecord(providerId: string, value: unknown, what: string): Record<string, unknown> {
  return value === undefined || value === null ? {} : asRecord(providerId, value, what);
}

/**
 * Converts usage counts to the port shape.
 * @param raw Usage object from the wire.
 * @returns Usage, or undefined when the wire value is absent or incomplete.
 */
function mapUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const prompt = raw.prompt_tokens;
  const completion = raw.completion_tokens;
  if (typeof prompt !== "number" || typeof completion !== "number") {
    return undefined;
  }
  return { promptTokens: prompt, completionTokens: completion };
}

/**
 * Maps a wire finish reason to the port's reason. Unknown reasons map to `tool_calls` when
 * tool calls are present and to `stop` otherwise.
 * @param raw Wire finish reason.
 * @param hasToolCalls Whether the response contains tool calls.
 * @returns The port finish reason.
 */
function mapFinish(raw: unknown, hasToolCalls: boolean): FinishReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    default:
      return hasToolCalls ? "tool_calls" : "stop";
  }
}

/**
 * Converts one conversation message to the wire format.
 * @param message Port message.
 * @returns Wire message.
 * @throws RangeError when a tool message has no tool call id.
 */
function toWireMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === "tool") {
    if (!message.toolCallId) {
      throw new RangeError("a tool message requires toolCallId");
    }
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content ?? "" };
  }
  const name = message.name ? { name: message.name } : {};
  if (message.role === "assistant") {
    const calls = message.toolCalls ?? [];
    return {
      role: "assistant",
      content: message.content,
      ...name,
      ...(calls.length === 0
        ? {}
        : {
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          }),
    };
  }
  return { role: message.role, content: message.content ?? "", ...name };
}

/**
 * Builds the request fields shared by the streamed and non-streamed chat calls.
 * @param model Chat model name.
 * @param req Port request.
 * @returns Wire request fields.
 */
function chatFields(model: string, req: ChatRequest): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    model,
    messages: req.messages.map(toWireMessage),
  };
  if (req.tools !== undefined && req.tools.length > 0) {
    fields.tools = req.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    if (req.toolChoice !== undefined) {
      fields.tool_choice = req.toolChoice;
    }
  }
  if (req.temperature !== undefined) {
    fields.temperature = req.temperature;
  }
  if (req.maxTokens !== undefined) {
    fields.max_tokens = req.maxTokens;
  }
  return fields;
}

/**
 * Parses a non-streamed chat completion.
 * @param providerId Endpoint identifier.
 * @param json Parsed response body.
 * @returns The port response.
 * @throws LlmHttpError when the body does not have the expected shape.
 */
function parseChatResponse(providerId: string, json: unknown): ChatResponse {
  const root = asRecord(providerId, json, "response");
  const choices: unknown = root.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw malformed(providerId, "response has no choices");
  }
  const choice = asRecord(providerId, choices[0], "choice");
  const message = asRecord(providerId, choice.message, "message");
  const toolCalls = parseToolCalls(providerId, message.tool_calls);
  const usage = mapUsage(root.usage);
  return {
    content: typeof message.content === "string" ? message.content : null,
    toolCalls,
    finishReason: mapFinish(choice.finish_reason, toolCalls.length > 0),
    ...(usage === undefined ? {} : { usage }),
  };
}

/**
 * Parses the tool calls of a message.
 * @param providerId Endpoint identifier.
 * @param raw Wire `tool_calls` value.
 * @returns The tool calls, or an empty list when absent.
 * @throws LlmHttpError when an entry is malformed.
 */
function parseToolCalls(providerId: string, raw: unknown): ToolCall[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw malformed(providerId, "tool_calls is not a list");
  }
  return raw.map((item: unknown) => {
    const call = asRecord(providerId, item, "tool call");
    const fn = asRecord(providerId, call.function, "tool call function");
    if (typeof fn.name !== "string") {
      throw malformed(providerId, "tool call has no name");
    }
    return {
      id: typeof call.id === "string" ? call.id : "",
      name: fn.name,
      arguments:
        typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    };
  });
}

/**
 * Parses an embeddings response and returns vectors in input order.
 * @param providerId Endpoint identifier.
 * @param json Parsed response body.
 * @param count Number of inputs sent.
 * @returns One vector per input.
 * @throws LlmHttpError when the indexes or vectors are missing, duplicated or invalid.
 */
function parseEmbeddings(providerId: string, json: unknown, count: number): number[][] {
  const data: unknown = asRecord(providerId, json, "embeddings response").data;
  if (!Array.isArray(data) || data.length !== count) {
    throw malformed(providerId, `expected ${count} embeddings`);
  }
  const byIndex: (number[] | undefined)[] = new Array<number[] | undefined>(count);
  for (const item of data) {
    const record = asRecord(providerId, item, "embedding item");
    const index = record.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) {
      throw malformed(providerId, "embedding index out of range");
    }
    if (byIndex[index] !== undefined) {
      throw malformed(providerId, "duplicate embedding index");
    }
    const vector = record.embedding;
    if (!Array.isArray(vector) || !vector.every((n) => typeof n === "number")) {
      throw malformed(providerId, "embedding is not a list of numbers");
    }
    byIndex[index] = vector as number[];
  }
  return byIndex.map((vector) => {
    if (vector === undefined) {
      throw malformed(providerId, "missing embedding");
    }
    return vector;
  });
}

/**
 * Splits an SSE byte stream into the `data:` payloads of its events. Handles chunks split
 * anywhere, CRLF line endings, comment lines and an event that is not followed by a blank line.
 * @param readChunk Returns the next bytes, or undefined at the end of the stream.
 * @returns Event payloads in order, each the joined `data:` lines of one event.
 */
async function* sseDataPayloads(
  readChunk: () => Promise<Uint8Array | undefined>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const data: string[] = [];
  for (let chunk = await readChunk(); chunk !== undefined; chunk = await readChunk()) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      const payload = feedSseLine(line, data);
      if (payload !== undefined) {
        yield payload;
      }
    }
  }
  buffer += decoder.decode();
  const payload = buffer.length > 0 ? feedSseLine(buffer.replace(/\r$/, ""), data) : undefined;
  if (payload !== undefined) {
    yield payload;
  }
  if (data.length > 0) {
    yield data.join("\n");
  }
}

/**
 * Applies one SSE line to the pending data lines.
 * @param line Line without its line ending.
 * @param data Pending `data:` values of the current event; cleared when an event completes.
 * @returns The completed event payload when the line is the blank line that ends an event.
 */
function feedSseLine(line: string, data: string[]): string | undefined {
  if (line === "") {
    if (data.length === 0) {
      return undefined;
    }
    const payload = data.join("\n");
    data.length = 0;
    return payload;
  }
  if (line.startsWith("data:")) {
    data.push(line.slice(5).replace(/^ /, ""));
  }
  return undefined;
}

/**
 * Maps one streamed JSON event to port chunks and records what the finish chunk needs.
 * @param providerId Endpoint identifier.
 * @param payload Event payload (JSON text).
 * @param state Stream state, updated in place.
 * @yields Text and tool-call chunks for the event.
 * @throws LlmHttpError when the event is not valid JSON or has the wrong shape.
 */
function* mapStreamPayload(
  providerId: string,
  payload: string,
  state: StreamState,
): Generator<ChatChunk> {
  const root = asRecord(providerId, parseJson(providerId, payload), "stream event");
  const usage = mapUsage(root.usage);
  if (usage !== undefined) {
    state.usage = usage;
  }
  const choices: unknown = root.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return;
  }
  const choice = asRecord(providerId, choices[0], "stream choice");
  const delta = optionalRecord(providerId, choice.delta, "stream delta");
  if (typeof delta.content === "string" && delta.content.length > 0) {
    yield { type: "text", delta: delta.content };
  }
  if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
    if (!Array.isArray(delta.tool_calls)) {
      throw malformed(providerId, "stream tool_calls is not a list");
    }
    for (const item of delta.tool_calls) {
      state.sawToolCalls = true;
      yield toolCallDelta(providerId, item);
    }
  }
  if (typeof choice.finish_reason === "string") {
    state.finishReason = mapFinish(choice.finish_reason, state.sawToolCalls);
  }
}

/**
 * Converts one streamed tool-call delta to a port chunk.
 * @param providerId Endpoint identifier.
 * @param item Wire tool-call delta.
 * @returns The tool-call chunk.
 */
function toolCallDelta(providerId: string, item: unknown): ChatChunk {
  const delta = asRecord(providerId, item, "stream tool call");
  const fn = optionalRecord(providerId, delta.function, "stream tool call function");
  return {
    type: "tool_call",
    index: typeof delta.index === "number" ? delta.index : 0,
    ...(typeof delta.id === "string" ? { id: delta.id } : {}),
    ...(typeof fn.name === "string" ? { name: fn.name } : {}),
    ...(typeof fn.arguments === "string" ? { argumentsDelta: fn.arguments } : {}),
  };
}
