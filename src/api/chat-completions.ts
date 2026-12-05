/**
 * OpenAI-compatible chat completions and model listing, in front of the service's single agent.
 *
 * Clients send conversation messages; they never supply tools, because the agent uses the tools
 * configured for it. The chat route is registered raw so the handler reads the body itself: a
 * streamed answer can outlive the server's request timeout, and a raw route has none.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { LlmHttpError } from "../adapters/llm/openai-compatible.js";
import { LlmUnavailableError } from "../adapters/llm/resilient.js";
import type { ChatMessage, Logger, ToolCall } from "../core/ports.js";
import type { AgentEvent, AgentInput, AgentResult, AgentRuntime } from "../mastra/agent.js";
import {
  collectBody,
  HttpError,
  type HttpServer,
  type RequestContext,
  type SseStream,
  sendJson,
  startSse,
} from "./server.js";

/** Dependencies of the chat routes. */
export interface ChatRouteDeps {
  /** The agent that answers requests. */
  agent: AgentRuntime;
  /** Returns the agent's name, used as the model name. Read on every request. */
  agentName: () => string;
  /** Logger for failed requests. */
  logger: Logger;
  /** Largest accepted request body, in bytes. */
  maxRequestBytes: number;
  /** Clock in milliseconds since the epoch; defaults to `Date.now`. */
  now?: () => number;
}

/** Header that reports the prompt profile the answer was produced with. */
const PROFILE_HEADER = "x-agent-profile";
const COMPLETIONS_PATH = "/v1/chat/completions";
const MODELS_PATH = "/v1/models";
const OWNER = "configurable-agent";
const RETRY_AFTER_SECONDS = "5";
const TOOLS_REJECTED =
  "this agent uses its own configured tools; client-supplied tools, functions and tool_choice other than none or auto are not supported";

const MessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.null(), z.array(z.unknown())]).optional(),
  tool_calls: z
    .array(
      z.object({
        id: z.string().min(1),
        function: z.object({ name: z.string().min(1), arguments: z.string() }),
      }),
    )
    .nullish(),
  tool_call_id: z.string().nullish(),
  name: z.string().nullish(),
});

const RequestSchema = z.object({
  messages: z.array(MessageSchema).min(1),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().nullish() }).nullish(),
  model: z.string().nullish(),
  temperature: z.number().nullish(),
  max_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  user: z.string().nullish(),
  tools: z.array(z.unknown()).nullish(),
  functions: z.array(z.unknown()).nullish(),
  tool_choice: z.unknown().optional(),
});

/** A validated request, ready for the agent. */
interface ParsedRequest {
  messages: ChatMessage[];
  stream: boolean;
  includeUsage: boolean;
}

/** Identity shared by every chunk of one streamed answer. */
interface ChunkMeta {
  id: string;
  created: number;
  model: string;
}

/** An OpenAI-shaped error response. */
interface ErrorResponse {
  status: number;
  body: { error: { message: string; type: string; code: string } };
  headers: Record<string, string>;
}

/**
 * Registers `POST /v1/chat/completions` and `GET /v1/models`. Both sit behind bearer auth.
 * @param server Server to register the routes on.
 * @param deps Agent, name getter, logger, body limit and optional clock.
 * @throws Error when a route is already registered on the server.
 */
export function registerChatRoutes(server: HttpServer, deps: ChatRouteDeps): void {
  const now = deps.now ?? Date.now;
  server.route("POST", COMPLETIONS_PATH, (ctx) => handleCompletion(ctx, deps, now), { raw: true });
  server.route("GET", MODELS_PATH, async () => ({
    status: 200,
    body: {
      object: "list",
      data: [{ id: deps.agentName(), object: "model", created: 0, owned_by: OWNER }],
    },
  }));
}

/**
 * Answers one chat completion request, streamed or not. Writes the response itself.
 * @param ctx Raw request context.
 * @param deps Route dependencies.
 * @param now Clock in milliseconds.
 */
async function handleCompletion(
  ctx: RequestContext,
  deps: ChatRouteDeps,
  now: () => number,
): Promise<void> {
  try {
    const request = parseRequest(await readJson(ctx, deps.maxRequestBytes));
    const meta: ChunkMeta = {
      id: `chatcmpl-${randomUUID()}`,
      created: Math.floor(now() / 1000),
      model: deps.agentName(),
    };
    const input: AgentInput = { messages: request.messages, signal: ctx.signal };
    if (request.stream) {
      await streamReply(ctx, deps.agent, input, meta, request.includeUsage);
    } else {
      await sendReply(ctx, deps.agent, input, meta);
    }
  } catch (err) {
    failBeforeStart(ctx, err);
  }
}

/**
 * Runs the agent and sends one `chat.completion` object.
 * @param ctx Raw request context.
 * @param agent Agent runtime.
 * @param input Messages and abort signal.
 * @param meta Response identity.
 * @throws HttpError 502 when the run finished with an error.
 */
async function sendReply(
  ctx: RequestContext,
  agent: AgentRuntime,
  input: AgentInput,
  meta: ChunkMeta,
): Promise<void> {
  const result = await agent.generate(input);
  if (result.finishReason === "error") throw upstreamFailure();
  sendJson(
    ctx.res,
    200,
    {
      id: meta.id,
      object: "chat.completion",
      created: meta.created,
      model: meta.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: result.text },
          finish_reason: finishReasonOf(result.finishReason),
        },
      ],
      usage: usageBody(result.usage),
    },
    { [PROFILE_HEADER]: result.profile },
  );
}

/**
 * Runs the agent and streams its answer as SSE chunks. The first event is pulled before any byte
 * is written, so a failure at that point is answered as an ordinary error response. A later
 * failure is sent as a final error event, with no `[DONE]`.
 * @param ctx Raw request context.
 * @param agent Agent runtime.
 * @param input Messages and abort signal.
 * @param meta Response identity.
 * @param includeUsage Whether to send a usage chunk before `[DONE]`.
 */
async function streamReply(
  ctx: RequestContext,
  agent: AgentRuntime,
  input: AgentInput,
  meta: ChunkMeta,
  includeUsage: boolean,
): Promise<void> {
  const events = agent.stream(input)[Symbol.asyncIterator]();
  const first = await events.next();
  ctx.res.setHeader(PROFILE_HEADER, agent.describe().profile);
  const sse = startSse(ctx.res);
  sse.send(chunk(meta, [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]));
  try {
    await relayEvents(first, events, sse, meta, includeUsage);
  } catch (err) {
    if (ctx.signal.aborted) return;
    const response = errorResponseOf(err);
    logFailure(ctx, err, response.status);
    sse.send({ error: response.body.error });
    ctx.res.end();
  }
}

/**
 * Writes the text deltas of a run, then the finish chunk, usage and `[DONE]`.
 * @param first Event already pulled from the stream.
 * @param events Remaining events of the run.
 * @param sse Open SSE stream.
 * @param meta Response identity.
 * @param includeUsage Whether to send a usage chunk.
 * @throws HttpError 502 when the run ends without a result or with an error.
 */
async function relayEvents(
  first: IteratorResult<AgentEvent>,
  events: AsyncIterator<AgentEvent>,
  sse: SseStream,
  meta: ChunkMeta,
  includeUsage: boolean,
): Promise<void> {
  let step = first;
  while (!step.done) {
    const event = step.value;
    if (event.type === "text" && event.delta !== "") {
      sse.send(chunk(meta, [{ index: 0, delta: { content: event.delta }, finish_reason: null }]));
    }
    if (event.type === "finish") {
      finishStream(sse, meta, event.result, includeUsage);
      return;
    }
    step = await events.next();
  }
  throw upstreamFailure();
}

/**
 * Sends the closing chunks of a successful stream.
 * @param sse Open SSE stream.
 * @param meta Response identity.
 * @param result Final result of the run.
 * @param includeUsage Whether to send a usage chunk.
 * @throws HttpError 502 when the run finished with an error.
 */
function finishStream(
  sse: SseStream,
  meta: ChunkMeta,
  result: AgentResult,
  includeUsage: boolean,
): void {
  if (result.finishReason === "error") throw upstreamFailure();
  sse.send(
    chunk(meta, [{ index: 0, delta: {}, finish_reason: finishReasonOf(result.finishReason) }]),
  );
  if (includeUsage) {
    sse.send(chunk(meta, [], { usage: usageBody(result.usage) }));
  }
  sse.done();
}

/**
 * Builds one streamed chunk object.
 * @param meta Response identity.
 * @param choices Choices of the chunk; empty for the usage chunk.
 * @param extra Extra fields, such as usage.
 * @returns The chunk.
 */
function chunk(
  meta: ChunkMeta,
  choices: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices,
    ...extra,
  };
}

/**
 * Reads and parses the JSON body, enforcing the content type and the size limit.
 * @param ctx Raw request context.
 * @param maxBytes Largest accepted body.
 * @returns The parsed value; not yet validated.
 * @throws HttpError 415 for a non-JSON type, 413 when too large, 400 when not valid JSON.
 */
async function readJson(ctx: RequestContext, maxBytes: number): Promise<unknown> {
  const { req, signal } = ctx;
  if (mediaType(req.headers["content-type"]) !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json", "unsupported_media_type");
  }
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, `request body exceeds ${maxBytes} bytes`, "payload_too_large", {
      connection: "close",
    });
  }
  const text = await collectBody(req, maxBytes, signal);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "request body is not valid JSON", "invalid_request");
  }
}

/**
 * Validates a parsed body and converts it to ports messages.
 * @param raw Parsed JSON body.
 * @returns The request ready for the agent.
 * @throws HttpError 400 for an invalid body, or one that asks for client tools.
 */
function parseRequest(raw: unknown): ParsedRequest {
  const parsed = RequestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw invalid(`${path === "" ? "body" : path}: ${issue?.message ?? "is invalid"}`);
  }
  const body = parsed.data;
  if (hasItems(body.tools) || hasItems(body.functions) || !isAllowedToolChoice(body.tool_choice)) {
    throw invalid(TOOLS_REJECTED);
  }
  return {
    messages: body.messages.map((message, index) => toChatMessage(message, index)),
    stream: body.stream === true,
    includeUsage: body.stream_options?.include_usage === true,
  };
}

/** A client message after validation by {@link MessageSchema}. */
type ClientMessage = z.infer<typeof MessageSchema>;

/**
 * Converts one client message to a ports message.
 * @param message Validated client message.
 * @param index Position in the request, for error messages.
 * @returns The ports message.
 * @throws HttpError 400 for a tool message without an id or a tool call with bad arguments.
 */
function toChatMessage(message: ClientMessage, index: number): ChatMessage {
  const path = `messages.${index}`;
  const content = textOf(message.content, path);
  switch (message.role) {
    case "assistant": {
      const toolCalls = (message.tool_calls ?? []).map((call, i) =>
        toolCallOf(call, `${path}.tool_calls.${i}`),
      );
      return toolCalls.length > 0
        ? { role: "assistant", content, toolCalls }
        : { role: "assistant", content };
    }
    case "tool": {
      if (!message.tool_call_id) throw invalid(`${path}.tool_call_id: required for tool messages`);
      return {
        role: "tool",
        content,
        toolCallId: message.tool_call_id,
        name: message.name ?? "tool",
      };
    }
    default:
      return { role: message.role, content };
  }
}

/**
 * Flattens message content to text. Only text parts are accepted; they are concatenated.
 * @param content Content as sent by the client.
 * @param path Path of the message, for error messages.
 * @returns The text, or null when the client sent null or no content.
 * @throws HttpError 400 when a content part is not a text part.
 */
function textOf(content: unknown, path: string): string | null {
  if (content === undefined || content === null) return null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw invalid(`${path}.content: must be a string or an array`);
  return content
    .map((part: unknown) => {
      const isText =
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string";
      if (!isText) throw invalid(`${path}.content: only text content parts are supported`);
      return (part as { text: string }).text;
    })
    .join("");
}

/**
 * Converts a client tool call to a ports tool call, checking its arguments are JSON.
 * @param call Validated client tool call.
 * @param path Path of the call, for error messages.
 * @returns The ports tool call.
 * @throws HttpError 400 when the arguments are not valid JSON.
 */
function toolCallOf(
  call: NonNullable<ClientMessage["tool_calls"]>[number],
  path: string,
): ToolCall {
  try {
    JSON.parse(call.function.arguments);
  } catch {
    throw invalid(`${path}.function.arguments: must be valid JSON`);
  }
  return { id: call.id, name: call.function.name, arguments: call.function.arguments };
}

/**
 * Whether a client-supplied tool tool_choice value is one this agent accepts.
 * @param choice Value of tool_choice.
 * @returns True when absent, null, "none" or "auto".
 */
function isAllowedToolChoice(choice: unknown): boolean {
  return choice === undefined || choice === null || choice === "none" || choice === "auto";
}

/**
 * Whether an optional list has at least one entry.
 * @param list Optional list from the request.
 * @returns True when the list is present and non-empty.
 */
function hasItems(list: unknown[] | null | undefined): boolean {
  return Array.isArray(list) && list.length > 0;
}

/**
 * Maps a finish reason to the OpenAI vocabulary. A run that hit its step cap is reported as
 * `length`, since the answer is cut short.
 * @param reason Agent finish reason, already known not to be an error.
 * @returns `stop` or `length`.
 */
function finishReasonOf(reason: AgentResult["finishReason"]): "stop" | "length" {
  return reason === "length" || reason === "tool_calls" ? "length" : "stop";
}

/**
 * Builds the OpenAI usage object; zeros when the provider reported none.
 * @param usage Usage from the run, when known.
 * @returns prompt, completion and total token counts.
 */
function usageBody(usage: AgentResult["usage"]): Record<string, number> {
  const prompt = usage?.promptTokens ?? 0;
  const completion = usage?.completionTokens ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
}

/**
 * Builds the error for a run that finished without a usable answer.
 * @returns A 502 error with a fixed client message.
 */
function upstreamFailure(): HttpError {
  return new HttpError(502, "the model provider failed to produce an answer", "upstream_error");
}

/**
 * Builds a 400 error for invalid input.
 * @param message Client-facing message naming the offending field.
 * @returns The error.
 */
function invalid(message: string): HttpError {
  return new HttpError(400, message, "invalid_request");
}

/**
 * Lower-cased media type of a Content-Type header, without parameters.
 * @param header Raw header value.
 * @returns The media type, or undefined when absent.
 */
function mediaType(header: string | string[] | undefined): string | undefined {
  return typeof header === "string" ? header.split(";")[0]?.trim().toLowerCase() : undefined;
}

/**
 * Maps any thrown value to the HTTP response that describes it. Client-facing messages are
 * fixed or come from validation; upstream detail is never copied.
 * @param err Thrown value.
 * @returns Status, OpenAI error body and extra headers.
 */
function errorResponseOf(err: unknown): ErrorResponse {
  if (err instanceof HttpError) {
    return responseFor(err.status, err.message, err.code, err.headers);
  }
  if (err instanceof LlmUnavailableError) {
    return responseFor(
      503,
      "the model is temporarily unavailable; retry shortly",
      "service_unavailable",
      { "retry-after": RETRY_AFTER_SECONDS },
    );
  }
  if (err instanceof LlmHttpError) {
    return err.status === 429
      ? responseFor(
          429,
          "the model provider is rate limiting requests; retry shortly",
          "rate_limit_exceeded",
        )
      : responseFor(502, "the model provider failed to answer", "upstream_error");
  }
  return responseFor(500, "internal server error", "internal_error");
}

/**
 * Builds an error response with the OpenAI error type for its status.
 * @param status HTTP status.
 * @param message Client-facing message.
 * @param code Machine-readable code.
 * @param headers Extra headers.
 * @returns The error response.
 */
function responseFor(
  status: number,
  message: string,
  code: string,
  headers: Record<string, string> = {},
): ErrorResponse {
  return { status, body: { error: { message, type: typeFor(status), code } }, headers };
}

/**
 * OpenAI error type for an HTTP status.
 * @param status HTTP status.
 * @returns `rate_limit_error`, `server_error` or `invalid_request_error`.
 */
function typeFor(status: number): string {
  if (status === 429) return "rate_limit_error";
  return status >= 500 ? "server_error" : "invalid_request_error";
}

/**
 * Answers an error that happened before any response byte was written. Nothing is sent when
 * the client has already gone.
 * @param ctx Raw request context.
 * @param err Thrown value.
 */
function failBeforeStart(ctx: RequestContext, err: unknown): void {
  if (ctx.signal.aborted) return;
  const response = errorResponseOf(err);
  logFailure(ctx, err, response.status);
  sendJson(ctx.res, response.status, response.body, response.headers);
}

/**
 * Logs a failed request. Upstream detail is already masked by the adapters.
 * @param ctx Raw request context.
 * @param err Thrown value.
 * @param status Status sent to the client.
 */
function logFailure(ctx: RequestContext, err: unknown, status: number): void {
  const message = err instanceof Error ? err.message : String(err);
  if (status >= 500) {
    ctx.log.error("chat completion failed", { status, error: message });
  } else {
    ctx.log.warn("chat completion rejected", { status, error: message });
  }
}
