import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHttpServer,
  HttpError,
  type HttpServer,
  sendJson,
  startSse,
} from "../../../src/api/server.js";
import { type CapturingLogger, createCapturingLogger } from "./helpers.js";

const TOKEN = "s3cret-token-value";

interface Options {
  auth?: { disabled: boolean; token?: string };
  maxRequestBytes?: number;
  requestTimeoutMs?: number;
  isDraining?: () => boolean;
}

let server: HttpServer;
let logger: CapturingLogger;
let base: string;

/** Builds and starts a server on an ephemeral port. */
async function start(opts: Options = {}): Promise<void> {
  logger = createCapturingLogger();
  server = createHttpServer({
    logger,
    auth: opts.auth ?? { disabled: false, token: TOKEN },
    limits: {
      maxRequestBytes: opts.maxRequestBytes ?? 1024,
      requestTimeoutMs: opts.requestTimeoutMs ?? 2000,
    },
    ...(opts.isDraining ? { isDraining: opts.isDraining } : {}),
  });
  const { port } = await server.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
}

const auth = { authorization: `Bearer ${TOKEN}` };

afterEach(async () => {
  await server.close();
});

describe("routing", () => {
  beforeEach(async () => {
    await start({ auth: { disabled: true } });
    server.route("GET", "/items/:id/parts/:part", async ({ params, query }) => ({
      status: 200,
      body: { id: params.id, part: params.part, q: query.get("q") },
    }));
  });

  it("passes path params and query parameters to the handler", async () => {
    const res = await fetch(`${base}/items/42/parts/arm?q=blue`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "42", part: "arm", q: "blue" });
  });

  it("decodes percent-encoded params", async () => {
    const res = await fetch(`${base}/items/a%20b/parts/x`);
    expect(await res.json()).toMatchObject({ id: "a b" });
  });

  it("returns 404 for an unknown path", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { type: string; code: string } };
    expect(body.error).toMatchObject({ type: "invalid_request_error", code: "not_found" });
  });

  it("returns 405 with Allow when the path exists under another method", async () => {
    server.route("POST", "/items/:id/parts/:part", async () => ({ status: 201 }));
    const res = await fetch(`${base}/items/1/parts/2`, { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
  });

  it("does not match a param segment that is empty", async () => {
    const res = await fetch(`${base}/items//parts/x`);
    expect(res.status).toBe(404);
  });

  it("rejects a duplicate method and path registration", () => {
    expect(() => server.route("GET", "/items/:id/parts/:part", async () => undefined)).toThrow();
  });

  it("returns 400 for a malformed percent-encoding in a param", async () => {
    const res = await fetch(`${base}/items/%E0%A4%A/parts/x`);
    expect(res.status).toBe(400);
  });
});

describe("auth", () => {
  beforeEach(async () => {
    await start();
    server.route("GET", "/private", async () => ({ status: 200, body: { ok: true } }));
    server.route("GET", "/open", async () => ({ status: 200, body: { ok: true } }), {
      public: true,
    });
  });

  it("rejects a request with no Authorization header with 401 and WWW-Authenticate", async () => {
    const res = await fetch(`${base}/private`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("rejects a wrong scheme", async () => {
    const res = await fetch(`${base}/private`, {
      headers: { authorization: `Basic ${TOKEN}` },
    });
    expect(res.status).toBe(401);
  });

  it("rejects a wrong token", async () => {
    const res = await fetch(`${base}/private`, {
      headers: { authorization: "Bearer wrong-token-value" },
    });
    expect(res.status).toBe(401);
  });

  it("accepts the right token", async () => {
    const res = await fetch(`${base}/private`, { headers: auth });
    expect(res.status).toBe(200);
  });

  it("accepts a lower-case bearer scheme", async () => {
    const res = await fetch(`${base}/private`, {
      headers: { authorization: `bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it("serves a public route without a token", async () => {
    const res = await fetch(`${base}/open`);
    expect(res.status).toBe(200);
  });

  it("does not check the token when auth is disabled", async () => {
    await server.close();
    await start({ auth: { disabled: true } });
    server.route("GET", "/private", async () => ({ status: 200 }));
    const res = await fetch(`${base}/private`);
    expect(res.status).toBe(200);
  });

  it("refuses enabled auth without a token", () => {
    expect(() =>
      createHttpServer({
        logger: createCapturingLogger(),
        auth: { disabled: false },
        limits: { maxRequestBytes: 10, requestTimeoutMs: 10 },
      }),
    ).toThrow(/token/);
  });

  it("never logs the token, even on a rejected request", async () => {
    await fetch(`${base}/private`, { headers: { authorization: `Bearer ${TOKEN}x` } });
    await fetch(`${base}/private`, { headers: auth });
    expect(logger.dump()).not.toContain(TOKEN);
  });
});

describe("body parsing", () => {
  beforeEach(async () => {
    await start({ auth: { disabled: true }, maxRequestBytes: 64 });
    server.route("POST", "/echo", async ({ body }) => ({ status: 200, body: { body } }));
  });

  it("parses a JSON body", async () => {
    const res = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
    });
    expect(await res.json()).toEqual({ body: { a: 1 } });
  });

  it("passes undefined when there is no body", async () => {
    const res = await fetch(`${base}/echo`, { method: "POST" });
    expect(await res.json()).toEqual({});
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect((await res.json()) as object).toMatchObject({ error: { code: "invalid_json" } });
  });

  it("returns 415 when the body is not JSON", async () => {
    const res = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(res.status).toBe(415);
  });

  it("returns 413 when the declared length exceeds the limit", async () => {
    const res = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ big: "x".repeat(200) }),
    });
    expect(res.status).toBe(413);
  });

  it("returns 413 when a chunked body exceeds the limit", async () => {
    async function* chunks() {
      yield JSON.stringify({ big: "x".repeat(60) });
      yield JSON.stringify({ big: "y".repeat(60) });
    }
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chunks() as unknown as BodyInit,
      duplex: "half",
    };
    const res = await fetch(`${base}/echo`, init);
    expect(res.status).toBe(413);
  });
});

describe("timeout and cancellation", () => {
  it("returns 504 and aborts the signal when a handler runs too long", async () => {
    await start({ auth: { disabled: true }, requestTimeoutMs: 50 });
    let aborted = false;
    server.route("GET", "/slow", async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
      return undefined;
    });
    const res = await fetch(`${base}/slow`);
    expect(res.status).toBe(504);
    await waitFor(() => aborted);
    expect(aborted).toBe(true);
  });

  it("does not apply the timeout to raw routes", async () => {
    await start({ auth: { disabled: true }, requestTimeoutMs: 30 });
    server.route(
      "GET",
      "/raw",
      async ({ res }) => {
        await delay(80);
        sendJson(res, 200, { late: true });
      },
      { raw: true },
    );
    const res = await fetch(`${base}/raw`);
    expect(res.status).toBe(200);
  });

  it("aborts the signal when the client disconnects", async () => {
    await start({ auth: { disabled: true }, requestTimeoutMs: 5000 });
    let aborted = false;
    server.route(
      "GET",
      "/hang",
      async ({ signal, res }) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        startSse(res);
        return undefined;
      },
      { raw: true },
    );
    const controller = new AbortController();
    const pending = fetch(`${base}/hang`, { signal: controller.signal }).catch(() => undefined);
    await delay(50);
    controller.abort();
    await pending;
    await waitFor(() => aborted);
    expect(aborted).toBe(true);
  });
});

describe("errors", () => {
  beforeEach(async () => {
    await start({ auth: { disabled: true } });
    server.route("GET", "/boom", async () => {
      throw new Error("db password is hunter2");
    });
    server.route("GET", "/teapot", async () => {
      throw new HttpError(418, "short and stout", "teapot");
    });
  });

  it("returns a generic 500 without leaking the error message", async () => {
    const res = await fetch(`${base}/boom`);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toContain("hunter2");
    expect(JSON.parse(text)).toEqual({
      error: { message: "internal server error", type: "server_error", code: "internal_error" },
    });
  });

  it("logs the real error message for operators", async () => {
    await fetch(`${base}/boom`);
    expect(logger.dump()).toContain("hunter2");
  });

  it("maps HttpError to its status and code", async () => {
    const res = await fetch(`${base}/teapot`);
    expect(res.status).toBe(418);
    expect(await res.json()).toEqual({
      error: { message: "short and stout", type: "invalid_request_error", code: "teapot" },
    });
  });
});

describe("request id", () => {
  beforeEach(async () => {
    await start({ auth: { disabled: true } });
    server.route("GET", "/ping", async ({ requestId, log }) => {
      log.info("inside handler");
      return { status: 200, body: { requestId } };
    });
  });

  it("echoes a sane incoming x-request-id", async () => {
    const res = await fetch(`${base}/ping`, { headers: { "x-request-id": "abc-123_x.y" } });
    expect(res.headers.get("x-request-id")).toBe("abc-123_x.y");
    expect(await res.json()).toEqual({ requestId: "abc-123_x.y" });
  });

  it("generates an id when the incoming one is not a sane token", async () => {
    const res = await fetch(`${base}/ping`, { headers: { "x-request-id": "bad id with spaces!" } });
    const id = res.headers.get("x-request-id") ?? "";
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("generates an id when none is sent", async () => {
    const res = await fetch(`${base}/ping`);
    expect(res.headers.get("x-request-id")).toBeTruthy();
  });

  it("binds the request id into the handler log", async () => {
    await fetch(`${base}/ping`, { headers: { "x-request-id": "trace-1" } });
    const inside = logger.records.find((r) => r.msg === "inside handler");
    expect(inside?.fields).toMatchObject({ requestId: "trace-1" });
  });

  it("writes one info access log line per request without headers or bodies", async () => {
    await fetch(`${base}/ping`, { headers: { "x-request-id": "trace-2", ...auth } });
    const access = logger.records.filter((r) => r.msg === "request");
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ level: "info" });
    expect(access[0]?.fields).toMatchObject({
      requestId: "trace-2",
      method: "GET",
      path: "/ping",
      status: 200,
    });
    expect(typeof access[0]?.fields.durationMs).toBe("number");
    expect(logger.dump()).not.toContain("authorization");
  });
});

describe("SSE helper", () => {
  beforeEach(async () => {
    await start({ auth: { disabled: true } });
  });

  it("writes data frames and a [DONE] terminator with SSE headers", async () => {
    server.route(
      "GET",
      "/stream",
      async ({ res }) => {
        const sse = startSse(res);
        sse.send({ n: 1 });
        sse.send("plain");
        sse.send("line1\nline2");
        sse.done();
        return undefined;
      },
      { raw: true },
    );
    const res = await fetch(`${base}/stream`);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toBe(
      'data: {"n":1}\n\ndata: plain\n\ndata: line1\ndata: line2\n\ndata: [DONE]\n\n',
    );
  });

  it("reports closed after the client disconnects and ignores later sends", async () => {
    let observed: { closedAfter: boolean } | undefined;
    server.route(
      "GET",
      "/stream",
      async ({ res, signal }) => {
        const sse = startSse(res);
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        await delay(10);
        try {
          sse.send({ late: true });
          observed = { closedAfter: sse.closed };
        } catch {
          observed = { closedAfter: false };
        }
        return undefined;
      },
      { raw: true },
    );
    const controller = new AbortController();
    const pending = fetch(`${base}/stream`, { signal: controller.signal }).catch(() => undefined);
    await delay(30);
    controller.abort();
    await pending;
    await waitFor(() => observed !== undefined);
    expect(observed).toEqual({ closedAfter: true });
  });
});

describe("drain", () => {
  it("lets an in-flight request finish within the grace period", async () => {
    await start({ auth: { disabled: true } });
    server.route("GET", "/quick", async () => {
      await delay(100);
      return { status: 200, body: { done: true } };
    });
    const pending = fetch(`${base}/quick`);
    await delay(20);
    expect(server.inFlight()).toBe(1);
    const drained = server.drain(2000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await drained).toEqual({ forced: 0 });
  });

  it("forces a slow request after the grace period and fires its signal", async () => {
    await start({ auth: { disabled: true } });
    let aborted = false;
    server.route("GET", "/slow", async ({ signal }) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }),
      );
      return undefined;
    });
    const pending = fetch(`${base}/slow`).catch(() => "failed");
    await delay(20);
    const result = await server.drain(50);
    expect(result).toEqual({ forced: 1 });
    expect(aborted).toBe(true);
    expect(await pending).toBe("failed");
  });

  it("answers 503 with Retry-After and Connection: close while draining", async () => {
    await start({ auth: { disabled: true }, isDraining: () => true });
    server.route("GET", "/work", async () => ({ status: 200 }));
    server.route("GET", "/open", async () => ({ status: 200 }), { public: true });
    const refused = await fetch(`${base}/work`);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBeTruthy();
    expect(refused.headers.get("connection")).toBe("close");
    const open = await fetch(`${base}/open`);
    expect(open.status).toBe(200);
  });
});

/** Resolves after `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls until `predicate` holds or about one second passes. */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !predicate(); i++) {
    await delay(10);
  }
}

describe("live limits", () => {
  it("applies a changed maxRequestBytes and requestTimeoutMs without a restart", async () => {
    const live = { maxRequestBytes: 1024, requestTimeoutMs: 2000 };
    logger = createCapturingLogger();
    server = createHttpServer({
      logger,
      auth: { disabled: true },
      limits: {
        get maxRequestBytes() {
          return live.maxRequestBytes;
        },
        get requestTimeoutMs() {
          return live.requestTimeoutMs;
        },
      },
    });
    server.route("POST", "/echo", async ({ body }) => ({ status: 200, body: { body } }));
    server.route("GET", "/slow", async ({ signal }) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { status: 200, body: {} };
    });
    const { port } = await server.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;
    const post = (): Promise<Response> =>
      fetch(`${url}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ big: "x".repeat(200) }),
      });

    expect((await post()).status).toBe(200);
    live.maxRequestBytes = 50;
    expect((await post()).status).toBe(413);
    live.requestTimeoutMs = 50;
    expect((await fetch(`${url}/slow`)).status).toBe(504);
  });
});
