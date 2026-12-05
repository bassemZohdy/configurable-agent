/**
 * Crash and shutdown recovery across real service processes. A SIGKILL in the middle of a run
 * must not repeat a side effect, a SIGTERM must let an in-flight chat finish, a long run must be
 * checkpointed within the grace period, and a run that waits for a person must survive a restart.
 * Runs resume after their lease (15 s by default) expires, so these tests wait for recovery.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeHandler, type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import {
  apiCall,
  chat,
  configYaml,
  countRequests,
  eventually,
  fakeMcpYaml,
  getRun,
  logEntries,
} from "../helpers/service-client.js";
import {
  type ServiceProcess,
  startService,
  stopAllServices,
  tempDir,
} from "../helpers/service-process.js";

/** Bearer token shared by every service in this suite. */
const TOKEN = "crash-suite-token";
/** Time allowed for a run to finish after a restart: lease expiry plus a recovery scan. */
const RECOVERY_TIMEOUT_MS = 150_000;
/** Test timeout for scenarios that restart a process. */
const SCENARIO_TIMEOUT_MS = 200_000;

/** What the scripted model does, by how many tool results the conversation already holds. */
type Script = "hang" | "record-then-hang" | "finish" | "ask";

let fake: FakeOpenAi;
let svc: ServiceProcess | undefined;
let recordDir: string;
let recordFile: string;

beforeAll(async () => {
  fake = await startFakeOpenAi();
  recordDir = tempDir("crash-record-");
  recordFile = join(recordDir, "calls.jsonl");
});

afterEach(async () => {
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
  rmSync(recordDir, { recursive: true, force: true });
});

/**
 * Returns the tool results a chat request carries.
 *
 * @param body parsed request body
 * @returns the tool messages, in order
 */
function toolResults(body: unknown): Array<{ content: string }> {
  const messages = (body as { messages?: Array<{ role: string; content: unknown }> })?.messages;
  return (messages ?? [])
    .filter((m) => m.role === "tool")
    .map((m) => ({ content: String(m.content) }));
}

/**
 * Scripts the model for one phase of a scenario.
 *
 * @param mode the behaviour to use
 */
function script(mode: Script): void {
  const call = (name: string, args: unknown) => ({
    toolCalls: [{ name, arguments: JSON.stringify(args) }],
  });
  const handler: FakeHandler = (req) => {
    const results = toolResults(req.body);
    const n = results.length;
    switch (mode) {
      case "hang":
        return n === 0 ? call("fake_slow", { ms: 60_000 }) : { text: "finished" };
      case "record-then-hang":
        if (n === 0) return call("fake_record", { value: "order-42" });
        return n === 1 ? call("fake_slow", { ms: 60_000 }) : { text: "finished" };
      case "finish":
        return n === 0 ? call("fake_record", { value: "order-42" }) : { text: "finished" };
      case "ask":
        return n === 0
          ? call("ask_human", { question: "Which colour?" })
          : { text: `you chose ${results[0]?.content ?? ""}` };
    }
  };
  fake.setHandler(handler);
}

/**
 * Starts a service with the fake LLM and the fake MCP server, optionally on an existing data
 * directory so a restart sees the state of the previous process.
 *
 * @param dataDir existing data directory, or undefined for a new one
 * @param extra extra YAML sections
 * @returns the running service
 */
async function start(dataDir?: string, ...extra: string[]): Promise<ServiceProcess> {
  const service = await startService(
    {
      AUTH_TOKEN: TOKEN,
      RECORD_FILE: recordFile,
      ...(dataDir === undefined ? {} : { DATA_DIR: dataDir }),
    },
    configYaml(fake.url, fakeMcpYaml(), ...extra),
  );
  svc = service;
  await service.waitReady();
  return service;
}

/**
 * Reads the lines the recording MCP tool wrote.
 *
 * @returns the parsed record lines, or none before the first call
 */
function recordedCalls(): Array<{ args: { value?: string } }> {
  try {
    return readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { args: { value?: string } });
  } catch {
    return [];
  }
}

/**
 * Counts the chat requests the fake model has received so far, across the whole suite.
 *
 * @returns the count
 */
function chatCalls(): number {
  return countRequests(fake.requests, "/chat/completions");
}

/**
 * Starts a run with the given id and conversation.
 *
 * @param service the running service
 * @param runId stable run identifier
 * @param input the user message
 */
async function startRun(service: ServiceProcess, runId: string, input: string): Promise<void> {
  const res = await apiCall(service, "POST", "/v1/runs", { input, run_id: runId });
  expect(res.status).toBe(202);
}

describe("crash and shutdown recovery", () => {
  it(
    "SIGKILL mid-workflow: restart resumes the run and the record side effect happens once",
    async () => {
      rmSync(recordFile, { force: true });
      script("record-then-hang");
      const first = await start();
      const base = chatCalls();
      await startRun(first, "crash-1", "process order 42");
      await eventually(() => recordedCalls().length >= 1, "the record tool to run");
      await eventually(() => chatCalls() >= base + 2, "the slow call");
      first.kill9();
      await first.exited;
      expect(recordedCalls()).toHaveLength(1);

      script("finish");
      const second = await start(first.dataDir);
      await eventually(
        async () => (await getRun(second, "crash-1")).status === "completed",
        "the resumed run to complete",
        RECOVERY_TIMEOUT_MS,
      );
      expect((await getRun(second, "crash-1")).output).toBe("finished");
      expect(recordedCalls()).toHaveLength(1);
      expect(recordedCalls()[0]?.args.value).toBe("order-42");
    },
    SCENARIO_TIMEOUT_MS,
  );

  it("SIGTERM during an in-flight chat request: request completes 200, exit 0, logs shutdown complete", async () => {
    fake.setHandler(() => ({ text: "slow answer" }));
    const service = await start();
    fake.setLatency(2_000);
    const base = chatCalls();
    const pending = chat(service, "hello");
    await eventually(() => chatCalls() > base, "chat in flight");

    const exited = service.stop("SIGTERM", 60_000);
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe("slow answer");
    expect((await exited).code).toBe(0);
    expect(logEntries(service.logs, "shutdown complete")).toHaveLength(1);
  }, 120_000);

  it(
    "SIGTERM with a long run and short shutdownGraceMs: exit 0, run resumes and completes after restart",
    async () => {
      script("hang");
      const first = await start(undefined, "limits:\n  shutdownGraceMs: 500");
      const base = chatCalls();
      await startRun(first, "long-1", "take your time");
      await eventually(() => chatCalls() > base, "long run");

      const started = Date.now();
      const exit = await first.stop("SIGTERM", 30_000);
      expect(exit.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(20_000);
      const done = logEntries(first.logs, "shutdown complete");
      expect(done).toHaveLength(1);
      expect(done[0]?.checkpointedRuns).toBeGreaterThanOrEqual(1);

      script("finish");
      const second = await start(first.dataDir);
      await eventually(
        async () => (await getRun(second, "long-1")).status === "completed",
        "the checkpointed run to complete",
        RECOVERY_TIMEOUT_MS,
      );
      expect((await getRun(second, "long-1")).output).toBe("finished");
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a run waiting for human input survives a restart and can be resumed",
    async () => {
      script("ask");
      const first = await start();
      await startRun(first, "ask-1", "pick a colour for me");
      await eventually(async () => {
        const run = await getRun(first, "ask-1");
        return run.status === "waiting_for_input" && run.question === "Which colour?";
      }, "the run to wait for an answer");
      first.kill9();
      await first.exited;

      const second = await start(first.dataDir);
      const waiting = await getRun(second, "ask-1");
      expect(waiting.status).toBe("waiting_for_input");
      expect(waiting.question).toBe("Which colour?");
      expect(waiting.waiting_reason).toBe("agent_question");

      const resumed = await apiCall(second, "POST", "/v1/runs/ask-1/resume", { input: "blue" });
      expect(resumed.status).toBe(202);
      await eventually(
        async () => (await getRun(second, "ask-1")).status === "completed",
        "the resumed run to complete",
        RECOVERY_TIMEOUT_MS,
      );
      expect((await getRun(second, "ask-1")).output).toBe("you chose blue");
    },
    SCENARIO_TIMEOUT_MS,
  );
});
