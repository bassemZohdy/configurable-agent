/**
 * LLM endpoints dropping and returning at runtime, as seen by a running service process: failover
 * to a secondary, degradation to the local SLM with a reduced profile and supervised restart, and
 * a 503 with `Retry-After` when every endpoint is down.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import {
  freePort,
  removeDir,
  type ServiceProcess,
  startService,
  stopAllServices,
  tempDir,
} from "../helpers/service-process.js";

/** Bearer token used for every request in this suite. */
const TOKEN = "llm-suite-token";
/** Fake llama server script, run through a wrapper so the service sees a plain binary. */
const FAKE_LLAMA = fileURLToPath(new URL("../helpers/fake-llama-server.mjs", import.meta.url));

/** Short retry, breaker and probe settings so the test windows are a few seconds. */
const RESILIENCE = [
  "  retry:",
  "    maxAttempts: 1",
  "    baseDelayMs: 10",
  "    maxDelayMs: 20",
  "  breaker:",
  "    failureThreshold: 1",
  "    openMs: 300",
  "  probe:",
  "    intervalMs: 300",
  "    healthyThreshold: 1",
];

/** Capability entry as the capabilities document reports it. */
interface Cap {
  desired: string;
  active: string;
  state: string;
  reasons: string[];
  details?: Record<string, unknown>;
}

let primary: FakeOpenAi;
let secondary: FakeOpenAi;
let svc: ServiceProcess | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  primary = await startFakeOpenAi();
  secondary = await startFakeOpenAi();
  primary.setHandler(() => ({ text: "from primary" }));
  secondary.setHandler(() => ({ text: "from secondary" }));
});

afterEach(async () => {
  primary.setDown(false);
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
});

afterAll(async () => {
  await stopAllServices();
  await primary.close();
  await secondary.close();
  for (const dir of dirs) removeDir(dir);
});

/**
 * Starts a service with the given configuration file body.
 *
 * @param yaml the config file body
 * @returns the started service, ready to serve
 */
async function start(yaml: string): Promise<ServiceProcess> {
  svc = await startService({ AUTH_TOKEN: TOKEN }, yaml);
  await svc.waitReady();
  return svc;
}

/**
 * Sends one chat request.
 *
 * @param text the user message
 * @param service the running service
 * @returns the response
 */
function chat(text: string, service: ServiceProcess): Promise<Response> {
  return fetch(`${service.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: text }] }),
  });
}

/**
 * Reads the capabilities document.
 *
 * @param service the running service
 * @returns the `llm` capability and the profile
 */
async function llmCaps(service: ServiceProcess): Promise<{ llm: Cap; profile: string }> {
  const res = await fetch(`${service.url}/capabilities`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  const doc = (await res.json()) as { capabilities: { llm: Cap }; profile: string };
  return { llm: doc.capabilities.llm, profile: doc.profile };
}

/**
 * Polls a condition until it holds or 15 seconds pass.
 *
 * @param check predicate evaluated on each poll
 * @param what description used in the failure message
 */
async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Counts chat requests a fake server received.
 *
 * @param fake the fake server
 * @returns number of chat completion requests
 */
function chatCount(fake: FakeOpenAi): number {
  return fake.requests.filter((r) => r.path.endsWith("/chat/completions")).length;
}

/**
 * Writes an executable wrapper that runs the fake llama server with node.
 *
 * @param dir directory for the wrapper
 * @returns the wrapper path
 */
function llamaWrapper(dir: string): string {
  const path = join(dir, "llama-server");
  writeFileSync(path, `#!/bin/sh\nexec node ${FAKE_LLAMA} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("failover to a secondary endpoint", () => {
  it("serves from the secondary, degrades, and returns to the primary", async () => {
    const service = await start(
      [
        "schemaVersion: 1",
        "llm:",
        "  mode: api",
        "  primary:",
        `    baseUrl: ${primary.url}`,
        "    model: fake-chat",
        "  secondary:",
        `    baseUrl: ${secondary.url}`,
        "    model: fake-chat",
        ...RESILIENCE,
        `state:`,
        `  dataDir: ${tempDir("data-")}`,
        "",
      ].join("\n"),
    );
    expect((await chat("one", service)).status).toBe(200);
    const beforePrimary = chatCount(primary);
    expect(beforePrimary).toBeGreaterThan(0);

    primary.setDown(true);
    const failover = await chat("two", service);
    expect(failover.status).toBe(200);
    expect(
      ((await failover.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]
        ?.message.content,
    ).toBe("from secondary");
    const degraded = await llmCaps(service);
    expect(degraded.llm.state).toBe("degraded");
    expect(degraded.llm.reasons.join(" ")).toMatch(/primary/);
    expect(degraded.llm.details).toMatchObject({ activeEndpoint: "secondary" });
    expect((await fetch(`${service.url}/ready`)).status).toBe(200);

    primary.setDown(false);
    await eventually(async () => (await llmCaps(service)).llm.state === "ok", "llm back to ok");
    const beforeReturn = chatCount(primary);
    expect((await chat("three", service)).status).toBe(200);
    expect(chatCount(primary)).toBeGreaterThan(beforeReturn);
  });
});

describe("SLM as last resort", () => {
  it("answers from the local model with a reduced profile, and restarts it after a kill", async () => {
    const dir = tempDir("slm-");
    dirs.push(dir);
    const model = join(dir, "model.gguf");
    writeFileSync(model, "not-a-real-model");
    const port = await freePort();
    const service = await start(
      [
        "schemaVersion: 1",
        "llm:",
        "  mode: auto",
        "  primary:",
        `    baseUrl: ${primary.url}`,
        "    model: fake-chat",
        "  slm:",
        `    binaryPath: ${llamaWrapper(dir)}`,
        `    modelPath: ${model}`,
        `    port: ${port}`,
        ...RESILIENCE,
        `state:`,
        `  dataDir: ${join(dir, "data")}`,
        "",
      ].join("\n"),
    );
    primary.setDown(true);
    const res = await chat("hello", service);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-agent-profile")).toBe("reduced");
    expect(
      ((await res.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]
        ?.message.content,
    ).toMatch(/^slm: /);
    const caps = await llmCaps(service);
    expect(caps.profile).toBe("reduced");
    expect(caps.llm.details).toMatchObject({ activeEndpoint: "slm" });

    const pids = await childPids(service.pid);
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) process.kill(pid, "SIGKILL");
    await eventually(async () => {
      const current = await llmCaps(service);
      const slm = current.llm.details?.slm as { restarts?: number } | undefined;
      return (slm?.restarts ?? 0) >= 1;
    }, "the SLM supervisor to restart the model");
    await eventually(
      async () => (await chat("again", service)).status === 200,
      "chat after restart",
    );
  });
});

describe("every endpoint down", () => {
  it("returns 503 with Retry-After, reports not ready, and keeps the process up", async () => {
    const service = await start(
      [
        "schemaVersion: 1",
        "llm:",
        "  mode: api",
        "  primary:",
        `    baseUrl: ${primary.url}`,
        "    model: fake-chat",
        ...RESILIENCE,
        `state:`,
        `  dataDir: ${tempDir("data-")}`,
        "",
      ].join("\n"),
    );
    primary.setDown(true);
    const res = await chat("anyone?", service);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    await eventually(async () => (await fetch(`${service.url}/ready`)).status === 503, "ready 503");
    expect(isAlive(service.pid)).toBe(true);
  });
});

/**
 * Tells whether a process is still running.
 *
 * @param pid the process id
 * @returns true when the process exists
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the llama child processes of the service.
 *
 * @param parent the service pid
 * @returns child pids, possibly empty
 */
async function childPids(parent: number): Promise<number[]> {
  const { execFileSync } = await import("node:child_process");
  try {
    const out = execFileSync("pgrep", ["-P", String(parent)], { encoding: "utf8" });
    return out.split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
