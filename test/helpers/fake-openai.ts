import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A reusable fake of an OpenAI-compatible HTTP server built on `node:http`. It serves
 * `POST /v1/chat/completions`, `POST /v1/embeddings` and `GET /v1/models`, records every
 * request, and can simulate outages, latency and forced HTTP errors.
 *
 * It has no top-level side effects, so it can also be started from a standalone script.
 */

/** A tool call the fake model returns. */
export interface FakeToolCall {
  /** Call identifier. Generated as `call_<index>` when omitted. */
  id?: string;
  /** Name of the tool. */
  name: string;
  /** Arguments as JSON text. */
  arguments: string;
}

/** Token usage the fake reports. */
export interface FakeUsage {
  /** Prompt tokens. */
  promptTokens: number;
  /** Completion tokens. */
  completionTokens: number;
}

/** How a reply is rendered when the request asks for `stream: true`. */
export interface FakeStreamOptions {
  /** Characters per text or argument delta. Defaults to 4. */
  deltaChars?: number;
  /** Bytes per socket write, so lines can split anywhere. Defaults to a single write. */
  wireChunkBytes?: number;
  /** End lines with CRLF instead of LF. */
  crlf?: boolean;
  /** Send a `: keepalive` comment before each event. */
  keepalive?: boolean;
  /** Send only the first N events and end the body without a finish event or `[DONE]`. */
  truncateAfterEvents?: number;
  /** Omit the usage chunk even when the reply has usage. */
  omitUsage?: boolean;
}

/** One scripted chat reply. */
export interface FakeReply {
  /** Text content, or null for tool-call-only replies. */
  text?: string | null;
  /** Tool calls to return. */
  toolCalls?: FakeToolCall[];
  /** Finish reason. Defaults to `tool_calls` when tool calls exist, otherwise `stop`. */
  finishReason?: string;
  /** Usage to report. Omitted when undefined. */
  usage?: FakeUsage;
  /** Streaming rendering, used only when the request sets `stream: true`. */
  stream?: FakeStreamOptions;
}

/** A request as the fake server received it. */
export interface RecordedRequest {
  /** HTTP method. */
  method: string;
  /** URL path without query string. */
  path: string;
  /** Request headers, lower-cased by Node. */
  headers: IncomingHttpHeaders;
  /** Raw request body text. */
  rawBody: string;
  /** Parsed JSON body, or undefined when the body is not JSON. */
  body: unknown;
}

/** Produces the reply for a chat request when no scripted reply is queued. */
export type FakeHandler = (req: RecordedRequest) => FakeReply | Promise<FakeReply>;

/** Options for {@link startFakeOpenAi}. */
export interface FakeOpenAiOptions {
  /** Length of the vectors returned by `/v1/embeddings`. Defaults to 8. */
  dimension?: number;
}

/** Control handle returned by {@link startFakeOpenAi}. */
export interface FakeOpenAi {
  /** Base URL including `/v1`, such as `http://127.0.0.1:12345/v1`. */
  readonly url: string;
  /** Every request received, in order. Requests dropped by {@link FakeOpenAi.setDown} are not recorded. */
  readonly requests: RecordedRequest[];
  /** Appends replies used, in order, by the next chat requests. */
  script(replies: FakeReply[]): void;
  /** Sets the reply source used once the script queue is empty. Pass undefined to clear it. */
  setHandler(handler: FakeHandler | undefined): void;
  /** When true, requests are answered by destroying the socket, like a dropped connection. */
  setDown(down: boolean): void;
  /**
   * Forces every chat, embedding and model request to fail with `code`.
   * @param code HTTP status to return, or undefined to stop forcing errors.
   * @param times Number of requests to fail before the forced status clears. Unlimited when omitted.
   */
  setStatus(code: number | undefined, times?: number): void;
  /** Delays every response by `ms` milliseconds. */
  setLatency(ms: number): void;
  /** Stops the server and closes every connection. */
  close(): Promise<void>;
}

/** Mutable state shared by the request handlers. */
interface ServerState {
  readonly dimension: number;
  readonly requests: RecordedRequest[];
  readonly queue: FakeReply[];
  handler: FakeHandler | undefined;
  down: boolean;
  forcedStatus: number | undefined;
  forcedRemaining: number;
  latencyMs: number;
}

type Route = "chat" | "embeddings" | "models";

/**
 * Starts a fake OpenAI-compatible server on a random loopback port.
 * @param opts Server options.
 * @returns A handle for scripting the server and reading what it received.
 * @throws RangeError when `dimension` is not a positive integer.
 */
export async function startFakeOpenAi(opts: FakeOpenAiOptions = {}): Promise<FakeOpenAi> {
  const dimension = opts.dimension ?? 8;
  if (!Number.isInteger(dimension) || dimension < 1) {
    throw new RangeError(`dimension must be a positive integer, got ${dimension}`);
  }
  const state: ServerState = {
    dimension,
    requests: [],
    queue: [],
    handler: undefined,
    down: false,
    forcedStatus: undefined,
    forcedRemaining: 0,
    latencyMs: 0,
  };
  const server = createServer((req, res) => {
    res.on("error", () => undefined);
    serve(state, req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
      } else {
        sendJson(res, 500, { error: { message: String(err) } });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests: state.requests,
    script: (replies) => {
      state.queue.push(...replies);
    },
    setHandler: (handler) => {
      state.handler = handler;
    },
    setDown: (down) => {
      state.down = down;
    },
    setStatus: (code, times) => {
      state.forcedStatus = code;
      state.forcedRemaining = times ?? Number.POSITIVE_INFINITY;
    },
    setLatency: (ms) => {
      state.latencyMs = ms;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

/**
 * Reads a request body to a string.
 * @param req Incoming request.
 * @returns The body decoded as UTF-8.
 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Handles one request: records it, applies down/latency/forced status, then routes it.
 * @param state Server state.
 * @param req Incoming request.
 * @param res Outgoing response.
 */
async function serve(state: ServerState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawBody = await readBody(req);
  if (state.down) {
    req.socket.destroy();
    return;
  }
  const path = new URL(req.url ?? "/", "http://fake.local").pathname;
  const record: RecordedRequest = {
    method: req.method ?? "",
    path,
    headers: req.headers,
    rawBody,
    body: parseJson(rawBody),
  };
  state.requests.push(record);
  if (state.latencyMs > 0) {
    await delay(state.latencyMs);
  }
  const route = routeFor(record.method, path);
  if (route === undefined) {
    sendJson(res, 404, { error: { message: "not found" } });
    return;
  }
  const forced = takeForcedStatus(state);
  if (forced !== undefined) {
    sendJson(res, forced, { error: { message: `forced status ${forced}` } });
    return;
  }
  await respond(state, route, record, res);
}

/**
 * Sends the response for a routed request.
 * @param state Server state.
 * @param route Matched route.
 * @param record Recorded request.
 * @param res Outgoing response.
 */
async function respond(
  state: ServerState,
  route: Route,
  record: RecordedRequest,
  res: ServerResponse,
): Promise<void> {
  if (route === "models") {
    sendJson(res, 200, {
      object: "list",
      data: [{ id: "fake-model", object: "model", owned_by: "fake" }],
    });
    return;
  }
  if (route === "embeddings") {
    sendJson(res, 200, embeddingsBody(state.dimension, record.body));
    return;
  }
  const reply = await nextReply(state, record);
  const model = String(bodyField(record.body, "model") ?? "fake-model");
  if (bodyField(record.body, "stream") === true) {
    await writeStream(res, reply, model, reply.stream ?? {});
  } else {
    sendJson(res, 200, completionBody(reply, model));
  }
}

/**
 * Picks the reply for a chat request: queued script first, then the handler, then "ok".
 * @param state Server state.
 * @param record Recorded request.
 * @returns The reply to send.
 */
async function nextReply(state: ServerState, record: RecordedRequest): Promise<FakeReply> {
  const queued = state.queue.shift();
  if (queued !== undefined) {
    return queued;
  }
  if (state.handler !== undefined) {
    return state.handler(record);
  }
  return { text: "ok", finishReason: "stop" };
}

/**
 * Maps a method and path to a route.
 * @param method HTTP method.
 * @param path URL path.
 * @returns The route, or undefined when none matches.
 */
function routeFor(method: string, path: string): Route | undefined {
  if (method === "POST" && path === "/v1/chat/completions") {
    return "chat";
  }
  if (method === "POST" && path === "/v1/embeddings") {
    return "embeddings";
  }
  if (method === "GET" && path === "/v1/models") {
    return "models";
  }
  return undefined;
}

/**
 * Consumes one forced-status use.
 * @param state Server state.
 * @returns The status to return, or undefined when no error is forced.
 */
function takeForcedStatus(state: ServerState): number | undefined {
  const code = state.forcedStatus;
  if (code === undefined) {
    return undefined;
  }
  state.forcedRemaining -= 1;
  if (state.forcedRemaining <= 0) {
    state.forcedStatus = undefined;
  }
  return code;
}

/**
 * Builds a non-streamed chat completion body.
 * @param reply Scripted reply.
 * @param model Model name echoed back.
 * @returns JSON-serialisable response body.
 */
function completionBody(reply: FakeReply, model: string): Record<string, unknown> {
  const toolCalls = reply.toolCalls ?? [];
  const message: Record<string, unknown> = { role: "assistant", content: reply.text ?? null };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map(toWireToolCall);
  }
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message, finish_reason: finishFor(reply) }],
    ...(reply.usage === undefined ? {} : { usage: usageBody(reply.usage) }),
  };
}

/**
 * Builds the events of a streamed completion, before SSE framing.
 * @param reply Scripted reply.
 * @param model Model name echoed back.
 * @param opts Streaming options.
 * @returns One object per SSE `data:` event, in order.
 */
function streamEvents(
  reply: FakeReply,
  model: string,
  opts: FakeStreamOptions,
): Record<string, unknown>[] {
  const size = opts.deltaChars ?? 4;
  const events: Record<string, unknown>[] = [];
  const meta = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model };
  const choice = (delta: Record<string, unknown>, finish: string | null) => ({
    ...meta,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  for (const piece of splitChars(reply.text ?? "", size)) {
    events.push(choice({ content: piece }, null));
  }
  (reply.toolCalls ?? []).forEach((call, index) => {
    const id = call.id ?? `call_${index}`;
    events.push(
      choice(
        {
          tool_calls: [
            { index, id, type: "function", function: { name: call.name, arguments: "" } },
          ],
        },
        null,
      ),
    );
    for (const piece of splitChars(call.arguments, size)) {
      events.push(choice({ tool_calls: [{ index, function: { arguments: piece } }] }, null));
    }
  });
  events.push(choice({}, finishFor(reply)));
  if (reply.usage !== undefined && !opts.omitUsage) {
    events.push({ ...meta, choices: [], usage: usageBody(reply.usage) });
  }
  return events;
}

/**
 * Writes a streamed reply as SSE, splitting the wire bytes as configured.
 * @param res Outgoing response.
 * @param reply Scripted reply.
 * @param model Model name echoed back.
 * @param opts Streaming options.
 */
async function writeStream(
  res: ServerResponse,
  reply: FakeReply,
  model: string,
  opts: FakeStreamOptions,
): Promise<void> {
  const eol = opts.crlf ? "\r\n" : "\n";
  const truncated = opts.truncateAfterEvents !== undefined;
  const events = streamEvents(reply, model, opts);
  const kept = truncated ? events.slice(0, opts.truncateAfterEvents) : events;
  let wire = "";
  for (const event of kept) {
    if (opts.keepalive) {
      wire += `: keepalive${eol}${eol}`;
    }
    wire += `data: ${JSON.stringify(event)}${eol}${eol}`;
  }
  if (!truncated) {
    wire += `data: [DONE]${eol}${eol}`;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const bytes = Buffer.from(wire, "utf8");
  const step = opts.wireChunkBytes ?? Math.max(bytes.length, 1);
  for (let offset = 0; offset < bytes.length; offset += step) {
    res.write(bytes.subarray(offset, offset + step));
    await new Promise((resolve) => setImmediate(resolve));
  }
  res.end();
}

/**
 * Builds an embeddings response. Items are returned in reverse index order so that
 * clients must sort them; vectors are derived from a hash of each input text.
 * @param dimension Vector length.
 * @param body Parsed request body.
 * @returns JSON-serialisable response body.
 */
function embeddingsBody(dimension: number, body: unknown): Record<string, unknown> {
  const input = bodyField(body, "input");
  const texts = Array.isArray(input) ? input.map(String) : [String(input)];
  const data = texts
    .map((text, index) => ({ object: "embedding", index, embedding: embedVector(text, dimension) }))
    .reverse();
  return { object: "list", data, model: bodyField(body, "model") };
}

/**
 * Derives a deterministic vector with components in [-1, 1].
 * @param text Input text.
 * @param dimension Vector length.
 * @returns The vector.
 */
function embedVector(text: string, dimension: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < dimension; i++) {
    const digest = createHash("sha256").update(`${i}\u0000${text}`).digest();
    out.push((digest.readUInt32BE(0) / 0xffffffff) * 2 - 1);
  }
  return out;
}

/**
 * Converts a scripted tool call to the wire shape.
 * @param call Tool call.
 * @param index Position, used for the default id.
 * @returns Wire tool call.
 */
function toWireToolCall(call: FakeToolCall, index: number): Record<string, unknown> {
  return {
    id: call.id ?? `call_${index}`,
    type: "function",
    function: { name: call.name, arguments: call.arguments },
  };
}

/**
 * Computes the finish reason of a reply.
 * @param reply Scripted reply.
 * @returns The explicit reason, or a default derived from tool calls.
 */
function finishFor(reply: FakeReply): string {
  if (reply.finishReason !== undefined) {
    return reply.finishReason;
  }
  return (reply.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop";
}

/**
 * Converts usage to the wire shape.
 * @param usage Usage to convert.
 * @returns Wire usage object.
 */
function usageBody(usage: FakeUsage): Record<string, number> {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.promptTokens + usage.completionTokens,
  };
}

/**
 * Splits text into chunks of `size` code points, never splitting a surrogate pair.
 * @param text Text to split.
 * @param size Code points per chunk.
 * @returns The chunks in order.
 */
function splitChars(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) {
    out.push(chars.slice(i, i + size).join(""));
  }
  return out;
}

/**
 * Reads one field of a parsed body.
 * @param body Parsed body.
 * @param name Field name.
 * @returns The field value, or undefined.
 */
function bodyField(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)[name]
    : undefined;
}

/**
 * Parses JSON, returning undefined instead of throwing.
 * @param text Text to parse.
 * @returns Parsed value, or undefined when the text is not JSON.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Sends a JSON response.
 * @param res Outgoing response.
 * @param status HTTP status.
 * @param body Body to serialise.
 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Resolves after a delay.
 * @param ms Delay in milliseconds.
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
