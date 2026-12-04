import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerRunRoutes } from "../../../src/api/runs.js";
import { createHttpServer, type HttpServer } from "../../../src/api/server.js";
import {
  RunDrainingError,
  RunInputError,
  RunLimitError,
  RunNotFoundError,
  type RunService,
  RunStateError,
  type RunView,
} from "../../../src/core/runs.js";
import { createCapturingLogger } from "./helpers.js";

let server: HttpServer;
let base: string;
let views: Map<string, RunView>;
let lastStart: unknown;
let failNext: Error | undefined;

/** In-memory run service whose behaviour the tests drive through `views` and `failNext`. */
function fakeRuns(): RunService {
  const runs = {
    async start(input: { messages: unknown[]; runId?: string }) {
      lastStart = input;
      if (failNext) throw failNext;
      const id = input.runId ?? "generated-1";
      const existing = views.get(id);
      if (existing) return { run: existing, created: false };
      const run: RunView = { id, status: "queued", createdAt: "2026-01-01T00:00:00.000Z" };
      views.set(id, run);
      return { run, created: true };
    },
    async get(id: string) {
      return views.get(id);
    },
    async pause(id: string) {
      const run = mustGet(id);
      return run;
    },
    async resume(id: string, input?: { answer?: string }) {
      lastStart = input;
      const run = mustGet(id);
      if (run.status !== "waiting_for_input") throw new RunStateError("not waiting");
      return { ...run, status: "running" as const };
    },
    async cancel(id: string) {
      const run = mustGet(id);
      const cancelled = { ...run, status: "cancelled" as const };
      views.set(id, cancelled);
      return cancelled;
    },
    async recover() {
      return { restarted: 0 };
    },
    active: () => 0,
    async drain() {
      return { finished: 0, checkpointed: 0 };
    },
    mcpWorkflows: () => ({}),
    async close() {
      return undefined;
    },
  };
  return runs;
}

/**
 * Returns the stored view or throws the not-found error the real service throws.
 * @param id Run identifier.
 * @returns The view.
 */
function mustGet(id: string): RunView {
  const run = views.get(id);
  if (!run) throw new RunNotFoundError(`no run with id "${id}"`);
  return run;
}

/**
 * Sends one JSON request to the test server.
 * @param method HTTP method.
 * @param path Path with query, if any.
 * @param body JSON body, when given.
 * @returns Status, headers and parsed body.
 */
async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>),
  };
}

beforeEach(async () => {
  views = new Map();
  lastStart = undefined;
  failNext = undefined;
  server = createHttpServer({
    logger: createCapturingLogger(),
    auth: { disabled: true },
    limits: { maxRequestBytes: 1_000_000, requestTimeoutMs: 5_000 },
  });
  registerRunRoutes(server, { runs: fakeRuns() });
  const { port } = await server.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await server.close();
});

describe("POST /v1/runs", () => {
  it("answers 202 with the new run and maps a string input to one user message", async () => {
    const res = await call("POST", "/v1/runs", { input: "plan a trip", run_id: "trip-1" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      id: "trip-1",
      status: "queued",
      created_at: "2026-01-01T00:00:00.000Z",
    });
    expect(lastStart).toEqual({
      messages: [{ role: "user", content: "plan a trip" }],
      runId: "trip-1",
    });
  });

  it("accepts a message array as input", async () => {
    const messages = [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ];
    const res = await call("POST", "/v1/runs", { input: messages });
    expect(res.status).toBe(202);
    expect(lastStart).toEqual({ messages, runId: undefined });
  });

  it("answers 200 when the run id already exists", async () => {
    await call("POST", "/v1/runs", { input: "a", run_id: "same" });
    const again = await call("POST", "/v1/runs", { input: "b", run_id: "same" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: "same" });
  });

  it("rejects a malformed body with 400 in the OpenAI error shape", async () => {
    const res = await call("POST", "/v1/runs", { input: "" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: { type: "invalid_request_error", code: "bad_request" },
    });
  });

  it("rejects a run id outside 1 to 128 characters of [A-Za-z0-9_-]", async () => {
    for (const run_id of ["", "has space", "dot.id", "x".repeat(129)]) {
      const res = await call("POST", "/v1/runs", { input: "a", run_id });
      expect(res.status, run_id).toBe(400);
    }
  });

  it("answers 429 with Retry-After when the concurrency limit is reached", async () => {
    failNext = new RunLimitError(2, 5);
    const res = await call("POST", "/v1/runs", { input: "a" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  it("answers 503 while draining", async () => {
    failNext = new RunDrainingError("draining");
    const res = await call("POST", "/v1/runs", { input: "a" });
    expect(res.status).toBe(503);
  });

  it("answers 400 for an input the service refuses", async () => {
    failNext = new RunInputError("messages must not be empty");
    const res = await call("POST", "/v1/runs", { input: "a" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { message: "messages must not be empty" } });
  });
});

describe("run read and control routes", () => {
  beforeEach(() => {
    views.set("r-wait", {
      id: "r-wait",
      status: "waiting_for_input",
      question: "Which city?",
      waitingReason: "agent_question",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    views.set("r-done", { id: "r-done", status: "completed", output: "ok", profile: "full" });
  });

  it("GET returns the view with snake_case fields", async () => {
    const res = await call("GET", "/v1/runs/r-wait");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: "r-wait",
      status: "waiting_for_input",
      question: "Which city?",
      waiting_reason: "agent_question",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:01.000Z",
    });
  });

  it("GET answers 404 for an unknown run", async () => {
    const res = await call("GET", "/v1/runs/nope");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: "not_found" } });
  });

  it("pause answers 202 with the view", async () => {
    const res = await call("POST", "/v1/runs/r-done/pause");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: "r-done" });
  });

  it("resume maps input to the answer and answers 202", async () => {
    const res = await call("POST", "/v1/runs/r-wait/resume", { input: "Paris" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: "r-wait", status: "running" });
    expect(lastStart).toEqual({ answer: "Paris" });
  });

  it("resume answers 409 when the run is not waiting", async () => {
    const res = await call("POST", "/v1/runs/r-done/resume", { input: "x" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "conflict" } });
  });

  it("resume answers 404 for an unknown run", async () => {
    const res = await call("POST", "/v1/runs/nope/resume", {});
    expect(res.status).toBe(404);
  });

  it("cancel answers 200 with the cancelled view", async () => {
    const res = await call("POST", "/v1/runs/r-wait/cancel");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: "r-wait", status: "cancelled" });
  });

  it("maps a run id with percent-encoded characters back to the id", async () => {
    views.set("a b", { id: "a b", status: "queued" });
    const res = await call("GET", "/v1/runs/a%20b");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: "a b" });
  });
});
