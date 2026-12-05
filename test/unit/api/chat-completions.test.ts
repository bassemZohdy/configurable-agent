import { afterEach, describe, expect, it } from "vitest";
import { LlmHttpError } from "../../../src/adapters/llm/openai-compatible.js";
import { LlmUnavailableError } from "../../../src/adapters/llm/resilient.js";
import { type ChatRouteDeps, registerChatRoutes } from "../../../src/api/chat-completions.js";
import { createHttpServer, type HttpServer } from "../../../src/api/server.js";
import type {
  AgentEvent,
  AgentInput,
  AgentResult,
  AgentRuntime,
} from "../../../src/mastra/agent.js";
import { createAgentRuntime } from "../../../src/mastra/agent.js";
import { RecordingLogger, ScriptedLlm } from "../mastra/helpers.js";
import { type CapturingLogger, createCapturingLogger } from "./helpers.js";

const TOKEN = "chat-test-token";
const AUTH = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const NOW_MS = 1_700_000_000_000;
const AGENT_NAME = "test-agent";

let server: HttpServer | undefined;
let base = "";
let logger: CapturingLogger;

/** Options for {@link start}. */
interface StartOptions {
  agent: AgentRuntime;
  maxRequestBytes?: number;
}

/**
 * Starts a server with the chat routes on an ephemeral port.
 * @param opts Agent and optional body limit.
 */
async function start(opts: StartOptions): Promise<void> {
  logger = createCapturingLogger();
  server = createHttpServer({
    logger,
    auth: { disabled: false, token: TOKEN },
    limits: { maxRequestBytes: opts.maxRequestBytes ?? 65536, requestTimeoutMs: 5000 },
  });
  const deps: ChatRouteDeps = {
    agent: opts.agent,
    agentName: () => AGENT_NAME,
    logger,
    maxRequestBytes: opts.maxRequestBytes ?? 65536,
    now: () => NOW_MS,
  };
  registerChatRoutes(server, deps);
  const { port } = await server.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
}

/** Builds a real runtime over a scripted LLM. */
function runtimeFor(llm: ScriptedLlm): AgentRuntime {
  return createAgentRuntime({
    name: AGENT_NAME,
    instructions: () => "CONFIGURED INSTRUCTIONS",
    llm,
    tools: () => [],
    skillDirs: () => [],
    maxSteps: 4,
    logger: new RecordingLogger(),
  });
}

/**
 * Builds a runtime whose generate and stream behave as given.
 * @param generate Behaviour of generate.
 * @param stream Behaviour of stream.
 * @returns A hand fake of the runtime.
 */
function fakeRuntime(
  generate: (input: AgentInput) => Promise<AgentResult>,
  stream: (input: AgentInput) => AsyncIterable<AgentEvent> = failingStream,
): AgentRuntime {
  return {
    generate,
    stream,
    describe: () => ({ profile: "full", maxSteps: 4, tools: [], skills: 0 }),
  };
}

/**
 * A stream whose first pull rejects.
 * @param err Error to reject with.
 * @returns An async iterable.
 */
function streamThrowing(err: Error): AsyncIterable<AgentEvent> {
  return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }) };
}

/** A stream that is never expected to be used. */
const failingStream = (): AsyncIterable<AgentEvent> =>
  streamThrowing(new Error("stream not scripted"));

/** A parsed JSON response body or SSE frame. */
// biome-ignore lint/suspicious/noExplicitAny: parsed bodies are checked field by field in the assertions
type Json = Record<string, any>;

/**
 * A stream that yields one text delta and then waits for the run to be aborted.
 * @param signal Abort signal of the run.
 * @param onAbort Called once the signal aborts.
 * @yields One text event.
 */
async function* hangAfterText(
  signal: AbortSignal | undefined,
  onAbort: () => void,
): AsyncGenerator<AgentEvent> {
  yield { type: "text", delta: "Hi" };
  await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
  onAbort();
}

/**
 * Builds an agent result with the given finish reason.
 * @param finishReason Reason to report.
 * @returns A minimal result.
 */
function resultWith(finishReason: AgentResult["finishReason"]): AgentResult {
  return { text: "partial", finishReason, toolCalls: [], profile: "full" };
}

/**
 * Posts a chat completion request.
 * @param body Request body; strings are sent as-is.
 * @param headers Extra headers.
 * @returns The response.
 */
function post(body: unknown, headers: Record<string, string> = AUTH): Promise<Response> {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: payload });
}

/**
 * Splits an SSE body into its `data:` payloads.
 * @param text Raw SSE text.
 * @returns One string per frame.
 */
function frames(text: string): string[] {
  return text
    .split("\n\n")
    .filter((frame) => frame.length > 0)
    .map((frame) => frame.replace(/^data: /, ""));
}

/** Parsed JSON of every frame except the `[DONE]` terminator. */
function jsonFrames(text: string): Json[] {
  return frames(text)
    .filter((frame) => frame !== "[DONE]")
    .map((frame) => JSON.parse(frame) as Json);
}

/** A minimal valid request body. */
const simple = { messages: [{ role: "user", content: "hi" }] };

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("POST /v1/chat/completions, non-streamed", () => {
  it("returns an OpenAI chat.completion with the agent's answer and usage", async () => {
    const llm = new ScriptedLlm([
      { text: "Hello there", usage: { promptTokens: 11, completionTokens: 3 } },
    ]);
    await start({ agent: runtimeFor(llm) });

    const res = await post(simple);

    expect(res.status).toBe(200);
    expect(res.headers.get("x-agent-profile")).toBe("full");
    const body = (await res.json()) as Json;
    expect(body).toEqual({
      id: expect.stringMatching(/^chatcmpl-[0-9a-f-]{36}$/),
      object: "chat.completion",
      created: NOW_MS / 1000,
      model: AGENT_NAME,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello there" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
    });
  });

  it("reports the reduced profile in the header", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    llm.setProfile("reduced");
    await start({ agent: runtimeFor(llm) });

    const res = await post(simple);

    expect(res.headers.get("x-agent-profile")).toBe("reduced");
  });

  it("echoes any requested model name as the agent name", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const body = (await (await post({ ...simple, model: "gpt-anything" })).json()) as Json;

    expect(body.model).toBe(AGENT_NAME);
  });

  it("maps client history, including tool calls and tool results, to the agent's messages", async () => {
    const llm = new ScriptedLlm([{ text: "done" }]);
    await start({ agent: runtimeFor(llm) });

    await post({
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "find x" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "lookup", arguments: '{"q":"x"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", name: "lookup", content: "found" },
        { role: "user", content: "thanks" },
      ],
    });

    const sent = llm.requests[0]?.messages ?? [];
    expect(sent).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        toolCalls: [{ id: "call_1", name: "lookup", arguments: '{"q":"x"}' }],
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({ role: "tool", toolCallId: "call_1", content: "found" }),
    );
    expect(sent).toContainEqual(expect.objectContaining({ role: "user", content: "thanks" }));
  });

  it("joins text parts of a content array and accepts null content", async () => {
    const llm = new ScriptedLlm([{ text: "ok" }]);
    await start({ agent: runtimeFor(llm) });

    const res = await post({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Hel" },
            { type: "text", text: "lo" },
          ],
        },
        { role: "assistant", content: null },
        { role: "user", content: "again" },
      ],
    });

    expect(res.status).toBe(200);
    expect(llm.requests[0]?.messages).toContainEqual(
      expect.objectContaining({ role: "user", content: "Hello" }),
    );
  });

  it("ignores unknown fields and accepts sampling, user and empty tool lists", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await post({
      ...simple,
      temperature: 0.2,
      max_tokens: 50,
      max_completion_tokens: 50,
      user: "u-1",
      stream_options: { include_usage: false },
      tools: [],
      tool_choice: "auto",
      logprobs: true,
      unknown_field: { nested: 1 },
    });

    expect(res.status).toBe(200);
  });

  it("maps a length stop to finish_reason length", async () => {
    const agent = fakeRuntime(async () => resultWith("length"));
    await start({ agent });

    const body = (await (await post(simple)).json()) as Json;

    expect(body.choices[0].finish_reason).toBe("length");
  });
});

describe("request validation", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ["messages missing", { model: "x" }, /messages/],
    ["messages empty", { messages: [] }, /messages/],
    ["unknown role", { messages: [{ role: "function", content: "x" }] }, /role/],
    [
      "non-text content part",
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] },
      /text/,
    ],
    [
      "tool call with invalid JSON arguments",
      {
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{" } }],
          },
        ],
      },
      /arguments/,
    ],
    [
      "tool message without tool_call_id",
      { messages: [{ role: "tool", content: "x" }] },
      /tool_call_id/,
    ],
    ["stream is not a boolean", { ...simple, stream: "yes" }, /stream/],
    ["body is an array", [simple], /messages|object/],
  ];

  it.each(cases)("rejects %s with 400 invalid_request_error", async (_name, body, message) => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await post(body);

    expect(res.status).toBe(400);
    const err = ((await res.json()) as { error: Record<string, unknown> }).error;
    expect(err).toEqual({
      message: expect.stringMatching(message),
      type: "invalid_request_error",
      code: "invalid_request",
    });
  });

  it("rejects malformed JSON with 400", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await post("{not json");

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe(
      "invalid_request_error",
    );
  });

  it("rejects a non-JSON content type with 415", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await post(simple, {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "text/plain",
    });

    expect(res.status).toBe(415);
  });

  it("rejects a body over the limit with 413", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])), maxRequestBytes: 128 });

    const res = await post({ messages: [{ role: "user", content: "x".repeat(400) }] });

    expect(res.status).toBe(413);
  });

  it.each([
    ["tools", { tools: [{ type: "function", function: { name: "f", parameters: {} } }] }],
    ["functions", { functions: [{ name: "f", parameters: {} }] }],
    ["tool_choice required", { tool_choice: "required" }],
    ["tool_choice named function", { tool_choice: { type: "function", function: { name: "f" } } }],
  ])("rejects client %s with a message that this agent uses its own tools", async (_n, extra) => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await post({ ...simple, ...extra });

    expect(res.status).toBe(400);
    const err = ((await res.json()) as { error: { message: string } }).error;
    expect(err.message).toMatch(/configured tools/);
  });

  it("accepts tool_choice none and auto", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }, { text: "ok" }])) });

    expect((await post({ ...simple, tool_choice: "none" })).status).toBe(200);
    expect((await post({ ...simple, tool_choice: "auto" })).status).toBe(200);
  });
});

describe("POST /v1/chat/completions, streamed", () => {
  it("sends a role chunk, text deltas, a finish chunk and [DONE]", async () => {
    const llm = new ScriptedLlm([{ text: "Hello", finishReason: "stop" }]);
    await start({ agent: runtimeFor(llm) });

    const res = await post({ ...simple, stream: true });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const all = frames(text);
    expect(all.at(-1)).toBe("[DONE]");
    const chunks = jsonFrames(text);
    expect(chunks[0]).toEqual({
      id: expect.stringMatching(/^chatcmpl-/),
      object: "chat.completion.chunk",
      created: NOW_MS / 1000,
      model: AGENT_NAME,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
    const id = chunks[0]?.id;
    for (const chunk of chunks) {
      expect(chunk.id).toBe(id);
      expect(chunk.object).toBe("chat.completion.chunk");
    }
    const deltas = chunks.slice(1, -1).map((c) => c.choices[0].delta.content as string);
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every((d) => d.length > 0)).toBe(true);
    expect(deltas.join("")).toBe("Hello");
    expect(chunks.at(-1)?.choices).toEqual([{ index: 0, delta: {}, finish_reason: "stop" }]);
  });

  it("sends a usage chunk with empty choices when include_usage is set", async () => {
    const llm = new ScriptedLlm([{ text: "Hi", usage: { promptTokens: 5, completionTokens: 2 } }]);
    await start({ agent: runtimeFor(llm) });

    const text = await (
      await post({ ...simple, stream: true, stream_options: { include_usage: true } })
    ).text();

    const chunks = jsonFrames(text);
    expect(chunks.at(-1)).toEqual({
      id: chunks[0]?.id,
      object: "chat.completion.chunk",
      created: NOW_MS / 1000,
      model: AGENT_NAME,
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
    expect(frames(text).at(-1)).toBe("[DONE]");
  });

  it("omits the usage chunk when include_usage is not set", async () => {
    const llm = new ScriptedLlm([{ text: "Hi", usage: { promptTokens: 5, completionTokens: 2 } }]);
    await start({ agent: runtimeFor(llm) });

    const chunks = jsonFrames(await (await post({ ...simple, stream: true })).text());

    expect(chunks.some((c) => "usage" in c)).toBe(false);
  });

  it("sends an error event and closes without [DONE] when the stream fails mid-way", async () => {
    const llm = new ScriptedLlm([
      {
        chunks: [{ type: "text", delta: "Hi" }],
        errorAfterChunks: new LlmUnavailableError("chat", []),
      },
    ]);
    await start({ agent: runtimeFor(llm) });

    const res = await post({ ...simple, stream: true });
    const all = frames(await res.text());

    expect(res.status).toBe(200);
    expect(all.includes("[DONE]")).toBe(false);
    const last = JSON.parse(all.at(-1) ?? "null") as Json;
    expect(last.error).toEqual({
      message: expect.stringContaining("unavailable"),
      type: "server_error",
      code: "service_unavailable",
    });
  });

  it("aborts the LLM call when the client disconnects before the first token", async () => {
    const llm = new ScriptedLlm([{ chunks: [], hangUntilAborted: true }]);
    await start({ agent: runtimeFor(llm) });
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ ...simple, stream: true }),
      signal: controller.signal,
    });
    await waitFor(() => llm.requests.length > 0);
    controller.abort();
    await pending.catch(() => undefined);

    await waitFor(() => llm.requests[0]?.signal?.aborted === true);
    expect(llm.requests[0]?.signal?.aborted).toBe(true);
  });

  it("aborts the run when the client disconnects mid-stream", async () => {
    let aborted = false;
    const agent = fakeRuntime(
      async () => resultWith("stop"),
      (input) =>
        hangAfterText(input.signal, () => {
          aborted = true;
        }),
    );
    await start({ agent });
    const controller = new AbortController();
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify({ ...simple, stream: true }),
      signal: controller.signal,
    });
    await res.body?.getReader().read();
    controller.abort();

    await waitFor(() => aborted);
    expect(aborted).toBe(true);
  });

  it("aborts a non-streamed run when the client disconnects", async () => {
    let aborted = false;
    const agent = fakeRuntime(
      (input) =>
        new Promise<AgentResult>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    );
    await start({ agent });
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: AUTH,
      body: JSON.stringify(simple),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await pending.catch(() => undefined);

    await waitFor(() => aborted);
    expect(aborted).toBe(true);
  });

  it("answers with a normal error response when the stream fails before any byte", async () => {
    const agent = fakeRuntime(
      async () => resultWith("stop"),
      () => streamThrowing(new LlmUnavailableError("chat", [])),
    );
    await start({ agent });

    const res = await post({ ...simple, stream: true });

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});

describe("error mapping", () => {
  it("maps LlmUnavailableError to 503 with Retry-After", async () => {
    await start({
      agent: fakeRuntime(async () => {
        throw new LlmUnavailableError("chat", [
          { role: "primary", providerId: "p", message: "http://x" },
        ]);
      }),
    });

    const res = await post(simple);

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    const err = ((await res.json()) as { error: Record<string, unknown> }).error;
    expect(err).toEqual({
      message: expect.any(String),
      type: "server_error",
      code: "service_unavailable",
    });
    expect(JSON.stringify(err)).not.toContain("http://x");
  });

  it("maps an upstream 429 to 429 without the upstream detail", async () => {
    await start({
      agent: fakeRuntime(async () => {
        throw new LlmHttpError("primary", "https://user:key@upstream.example/v1 rate limited", {
          status: 429,
          retryable: true,
        });
      }),
    });

    const res = await post(simple);

    expect(res.status).toBe(429);
    const err = ((await res.json()) as { error: Record<string, unknown> }).error;
    expect(err).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
    expect(JSON.stringify(err)).not.toMatch(/upstream\.example|key/);
  });

  it("maps other upstream failures to 502 upstream_error without the cause text", async () => {
    await start({
      agent: fakeRuntime(async () => {
        throw new LlmHttpError("primary", "https://user:key@upstream.example/v1 exploded", {
          status: 500,
          retryable: true,
        });
      }),
    });

    const res = await post(simple);

    expect(res.status).toBe(502);
    const err = ((await res.json()) as { error: Record<string, unknown> }).error;
    expect(err).toEqual({
      message: expect.any(String),
      type: "server_error",
      code: "upstream_error",
    });
    expect(JSON.stringify(err)).not.toMatch(/upstream\.example|key|exploded/);
  });

  it("maps a run that finishes with an error to 502 upstream_error", async () => {
    await start({ agent: fakeRuntime(async () => resultWith("error")) });

    const res = await post(simple);

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("upstream_error");
  });

  it("maps any other failure to a generic 500 that leaks nothing", async () => {
    await start({
      agent: fakeRuntime(async () => {
        throw new Error("database password is hunter2");
      }),
    });

    const res = await post(simple);

    expect(res.status).toBe(500);
    const err = ((await res.json()) as { error: Record<string, unknown> }).error;
    expect(err).toEqual({
      message: "internal server error",
      type: "server_error",
      code: "internal_error",
    });
    expect(logger.dump()).toContain("hunter2");
  });
});

describe("authentication and models", () => {
  it("rejects a chat request without a token with 401", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await post(simple, { "content-type": "application/json" });

    expect(res.status).toBe(401);
  });

  it("rejects a wrong token on /v1/models with 401", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer nope" } });

    expect(res.status).toBe(401);
  });

  it("lists the single agent on GET /v1/models", async () => {
    await start({ agent: runtimeFor(new ScriptedLlm([{ text: "ok" }])) });

    const res = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      object: "list",
      data: [{ id: AGENT_NAME, object: "model", created: 0, owned_by: "configurable-agent" }],
    });
  });
});

/**
 * Polls a condition until it holds or two seconds pass.
 * @param condition Condition to poll.
 */
async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
