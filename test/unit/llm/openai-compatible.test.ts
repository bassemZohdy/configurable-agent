import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LlmHttpError,
  OpenAiCompatibleProvider,
} from "../../../src/adapters/llm/openai-compatible.js";
import type { ChatChunk, ChatRequest } from "../../../src/core/ports.js";
import { type FakeOpenAi, startFakeOpenAi } from "../../helpers/fake-openai.js";

const SECRET = "sk-test-SECRET-value-123";

let fake: FakeOpenAi;

beforeEach(async () => {
  fake = await startFakeOpenAi({ dimension: 4 });
});

afterEach(async () => {
  await fake.close();
});

/**
 * Builds a provider pointing at the fake server.
 * @param overrides Options that replace the defaults.
 * @returns A provider under test.
 */
function provider(
  overrides: Partial<ConstructorParameters<typeof OpenAiCompatibleProvider>[0]> = {},
) {
  return new OpenAiCompatibleProvider({
    id: "test-endpoint",
    baseUrl: fake.url,
    model: "chat-model",
    requestTimeoutMs: 2000,
    ...overrides,
  });
}

/**
 * Returns the body of the most recent recorded request.
 * @returns Parsed body.
 * @throws Error when no request was recorded.
 */
function lastBody(): Record<string, unknown> {
  const last = fake.requests[fake.requests.length - 1];
  if (last === undefined) {
    throw new Error("no request recorded");
  }
  return last.body as Record<string, unknown>;
}

/**
 * Collects every chunk of a stream into an array.
 * @param stream Stream to drain.
 * @returns The chunks in order.
 */
async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of stream) {
    out.push(chunk);
  }
  return out;
}

const USER_REQUEST: ChatRequest = { messages: [{ role: "user", content: "hi" }] };

describe("OpenAiCompatibleProvider constructor", () => {
  it("rejects a non-positive request timeout", () => {
    expect(() => provider({ requestTimeoutMs: 0 })).toThrow(RangeError);
  });

  it("rejects a base URL with userinfo and tells the caller to use apiKey", () => {
    const attempt = () => provider({ baseUrl: "https://user:CREDSECRET@llm.test/v1" });
    expect(attempt).toThrow(RangeError);
    expect(attempt).toThrow(/apiKey/);
    try {
      attempt();
    } catch (err) {
      expect(String(err)).not.toContain("CREDSECRET");
      expect((err as Error).stack ?? "").not.toContain("CREDSECRET");
    }
  });

  it("rejects an invalid base URL without echoing it", () => {
    expect(() => provider({ baseUrl: "not a url user:pw@" })).toThrow(RangeError);
    expect(() => provider({ baseUrl: "not a url user:pw@" })).not.toThrow(/user:pw/);
  });
});

describe("chat", () => {
  it("maps messages, tools and options to the wire format and tool calls back", async () => {
    const p = provider({ apiKey: SECRET });
    fake.script([
      {
        toolCalls: [{ id: "call_1", name: "lookup", arguments: '{"q":"x"}' }],
        usage: { promptTokens: 10, completionTokens: 5 },
      },
    ]);

    const res = await p.chat({
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "find x" },
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "call_0", name: "prev", arguments: "{}" }],
        },
        { role: "tool", content: "result", toolCallId: "call_0" },
      ],
      tools: [{ name: "lookup", description: "Looks up", parameters: { type: "object" } }],
      toolChoice: "auto",
      temperature: 0.2,
      maxTokens: 64,
    });

    expect(lastBody()).toEqual({
      model: "chat-model",
      stream: false,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "find x" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_0", type: "function", function: { name: "prev", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_0", content: "result" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "lookup", description: "Looks up", parameters: { type: "object" } },
        },
      ],
      tool_choice: "auto",
      temperature: 0.2,
      max_tokens: 64,
    });
    expect(fake.requests[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(res).toEqual({
      content: null,
      toolCalls: [{ id: "call_1", name: "lookup", arguments: '{"q":"x"}' }],
      finishReason: "tool_calls",
      usage: { promptTokens: 10, completionTokens: 5 },
    });
  });

  it("omits optional fields and usage when they are not given", async () => {
    const res = await provider().chat(USER_REQUEST);
    expect(lastBody()).not.toHaveProperty("tools");
    expect(lastBody()).not.toHaveProperty("temperature");
    expect(lastBody()).not.toHaveProperty("max_tokens");
    expect(fake.requests[0]?.headers.authorization).toBeUndefined();
    expect(res.content).toBe("ok");
    expect(res.usage).toBeUndefined();
  });

  it("rejects a tool message without a tool call id before sending", async () => {
    await expect(provider().chat({ messages: [{ role: "tool", content: "x" }] })).rejects.toThrow(
      RangeError,
    );
    expect(fake.requests).toHaveLength(0);
  });

  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["content_filter", "stop"],
  ])("maps finish_reason %s to %s", async (raw, expected) => {
    fake.script([{ text: "x", finishReason: raw }]);
    const res = await provider().chat(USER_REQUEST);
    expect(res.finishReason).toBe(expected);
  });

  it("maps an unknown finish reason to tool_calls when tool calls are present", async () => {
    fake.script([{ toolCalls: [{ name: "t", arguments: "{}" }], finishReason: "weird" }]);
    const res = await provider().chat(USER_REQUEST);
    expect(res.finishReason).toBe("tool_calls");
  });

  it("accepts a base URL with a trailing slash", async () => {
    const res = await provider({ baseUrl: `${fake.url}/` }).chat(USER_REQUEST);
    expect(res.content).toBe("ok");
    expect(fake.requests[0]?.path).toBe("/v1/chat/completions");
  });
});

describe("chat errors", () => {
  it.each([408, 409, 425, 429, 500, 503])("marks HTTP %i as retryable", async (status) => {
    fake.setStatus(status);
    await expect(provider().chat(USER_REQUEST)).rejects.toMatchObject({
      name: "LlmHttpError",
      status,
      retryable: true,
      providerId: "test-endpoint",
    });
  });

  it.each([400, 401, 403, 404, 422])("marks HTTP %i as not retryable", async (status) => {
    fake.setStatus(status);
    const err = await provider()
      .chat(USER_REQUEST)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err).toMatchObject({ status, retryable: false });
  });

  it("marks a refused connection as retryable with no status", async () => {
    fake.setDown(true);
    const err = await provider()
      .chat(USER_REQUEST)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err).toMatchObject({ retryable: true, status: undefined, providerId: "test-endpoint" });
  });

  it("marks a request that exceeds the timeout as retryable", async () => {
    fake.setLatency(300);
    const err = await provider({ requestTimeoutMs: 50 })
      .chat(USER_REQUEST)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err).toMatchObject({ retryable: true });
    expect((err as Error).message).toContain("timed out");
  });

  it("surfaces a caller abort as an abort, not as an LlmHttpError", async () => {
    fake.setLatency(500);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const err = await provider()
      .chat({ ...USER_REQUEST, signal: controller.signal })
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(LlmHttpError);
    expect(err).toMatchObject({ name: "AbortError" });
  });

  it("never includes the API key in an error", async () => {
    const p = provider({ apiKey: SECRET });
    for (const status of [401, 500]) {
      fake.setStatus(status);
      const err = await p.chat(USER_REQUEST).catch((e: unknown) => e);
      expect(String(err)).not.toContain(SECRET);
      expect((err as Error).stack ?? "").not.toContain(SECRET);
    }
    fake.setStatus(undefined);
    fake.setDown(true);
    const err = await p.chat(USER_REQUEST).catch((e: unknown) => e);
    expect(String(err)).not.toContain(SECRET);
  });
});

describe("chatStream", () => {
  it("reassembles text from pathological SSE splits and emits one finish last", async () => {
    fake.script([
      {
        text: "héllo 🙂 world",
        usage: { promptTokens: 3, completionTokens: 4 },
        stream: { deltaChars: 3, wireChunkBytes: 1, crlf: true, keepalive: true },
      },
    ]);
    const chunks = await collect(
      provider({ apiKey: SECRET }).chatStream({ messages: [{ role: "user", content: "hi" }] }),
    );

    const text = chunks.flatMap((c) => (c.type === "text" ? [c.delta] : [])).join("");
    expect(text).toBe("héllo 🙂 world");
    expect(lastBody()).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    const finishes = chunks.filter((c) => c.type === "finish");
    expect(finishes).toEqual([
      { type: "finish", finishReason: "stop", usage: { promptTokens: 3, completionTokens: 4 } },
    ]);
    expect(chunks.at(-1)?.type).toBe("finish");
  });

  it("streams tool call deltas that reassemble to the full arguments", async () => {
    fake.script([
      {
        toolCalls: [{ id: "call_9", name: "lookup", arguments: '{"q":"abcdef"}' }],
        stream: { deltaChars: 2, wireChunkBytes: 7 },
      },
    ]);
    const chunks = await collect(provider().chatStream(USER_REQUEST));

    const calls = chunks.filter((c) => c.type === "tool_call");
    expect(calls[0]).toEqual({
      type: "tool_call",
      index: 0,
      id: "call_9",
      name: "lookup",
      argumentsDelta: "",
    });
    const args = calls
      .map((c) => (c.type === "tool_call" ? (c.argumentsDelta ?? "") : ""))
      .join("");
    expect(args).toBe('{"q":"abcdef"}');
    expect(chunks.at(-1)).toEqual({ type: "finish", finishReason: "tool_calls" });
  });

  it("ends with a truncation error when the body stops before completion", async () => {
    fake.script([{ text: "partial answer", stream: { deltaChars: 2, truncateAfterEvents: 2 } }]);
    const seen: ChatChunk[] = [];
    const run = async () => {
      for await (const chunk of provider().chatStream(USER_REQUEST)) {
        seen.push(chunk);
      }
    };
    await expect(run()).rejects.toMatchObject({ name: "LlmHttpError", retryable: true });
    expect(seen.some((c) => c.type === "finish")).toBe(false);
  });

  it("rejects before any chunk when the server answers with an error status", async () => {
    fake.setStatus(503);
    await expect(collect(provider().chatStream(USER_REQUEST))).rejects.toMatchObject({
      retryable: true,
      status: 503,
    });
  });
});

describe("embed", () => {
  it("returns vectors in input order and sends the embedding model", async () => {
    const p = provider({ embeddingModel: "embed-model" });
    const many = await p.embed(["alpha", "beta", "gamma"]);
    const first = await p.embed(["alpha"]);

    expect(many).toHaveLength(3);
    expect(many.every((v) => v.length === 4)).toBe(true);
    expect(many[0]).toEqual(first[0]);
    expect(lastBody()).toEqual({ model: "embed-model", input: ["alpha"] });
    expect(fake.requests[0]?.path).toBe("/v1/embeddings");
  });

  it("returns an empty list without calling the server for no input", async () => {
    await expect(provider().embed([])).resolves.toEqual([]);
    expect(fake.requests).toHaveLength(0);
  });

  it("uses the chat model for embeddings when no embedding model is set", async () => {
    await provider().embed(["x"]);
    expect(lastBody()).toMatchObject({ model: "chat-model" });
  });
});

describe("health", () => {
  it("resolves on any 2xx from /models", async () => {
    await expect(provider().health()).resolves.toBeUndefined();
    expect(fake.requests[0]?.path).toBe("/v1/models");
  });

  it("rejects with a retryable error when the server is unavailable", async () => {
    fake.setStatus(503);
    await expect(provider().health()).rejects.toMatchObject({ retryable: true, status: 503 });
  });

  it("rejects when the server is down", async () => {
    fake.setDown(true);
    await expect(provider().health()).rejects.toBeInstanceOf(LlmHttpError);
  });
});

describe("error sanitisation", () => {
  const TOKEN = "QUERYTOKEN-4471";
  const KEY = "sk-KEY-LITERAL-9920";
  const leakyUrl = `https://gw.test/v1/chat/completions?access_token=${TOKEN}&api_key=${KEY}`;

  /**
   * Builds a provider whose fetch rejects with an error that echoes the URL and the key.
   * @returns the provider under test
   */
  function leakingProvider(): OpenAiCompatibleProvider {
    const fetchImpl = (async () => {
      throw new TypeError(`fetch failed for ${leakyUrl} using ${KEY}`);
    }) as unknown as typeof fetch;
    return provider({ baseUrl: "https://gw.test/v1", apiKey: KEY, fetch: fetchImpl });
  }

  it("keeps the URL secrets and the api key out of the error message, string and stack", async () => {
    const err = await leakingProvider()
      .chat(USER_REQUEST)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    const text = [(err as Error).message, String(err), (err as Error).stack ?? ""].join("\n");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(KEY);
    expect((err as LlmHttpError).message).toContain("network error");
    expect((err as LlmHttpError).retryable).toBe(true);
  });

  it("keeps the cause free of the secrets too", async () => {
    const err = (await leakingProvider()
      .chat(USER_REQUEST)
      .catch((e: unknown) => e)) as LlmHttpError;
    const cause = String((err.cause as Error).message);
    expect(cause).not.toContain(TOKEN);
    expect(cause).not.toContain(KEY);
  });

  it("masks the api key echoed by a malformed response body", async () => {
    const fetchImpl = (async () =>
      new Response(`oops ${KEY} not json`, {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const err = await provider({ apiKey: KEY, fetch: fetchImpl })
      .chat(USER_REQUEST)
      .catch((e: unknown) => e);
    expect(String(err)).not.toContain(KEY);
    expect(String(err)).not.toContain("sk-KE");
    expect(String(err)).toContain("malformed response: body is not JSON");
  });
});
