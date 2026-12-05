import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/config/schema.js";
import { StartupError } from "../../../src/core/resilience.js";
import type { RunningService } from "../../../src/lifecycle.js";
import { eventually, freePort, type Harness, makeHarness } from "./harness.js";

let h: Harness;
let running: RunningService | undefined;

beforeEach(async () => {
  h = await makeHarness();
});

afterEach(async () => {
  await running?.shutdown("test cleanup");
  running = undefined;
  await h.dispose();
});

/** Fetches a path on the running service and returns status and parsed JSON. */
async function get(path: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://127.0.0.1:${portOf()}${path}`);
  return { status: res.status, body: await res.json().catch(() => undefined) };
}

/** Port of the running service, which the tests always start. */
function portOf(): number {
  if (running === undefined) throw new Error("service not started");
  return running.port;
}

describe("startService happy path", () => {
  it("serves health, readiness, capabilities, chat and runs from env and file config", async () => {
    h.llm.script([{ text: "hello there" }, { text: "run answer" }]);
    running = await h.start();

    expect((await get("/health")).status).toBe(200);
    expect((await get("/ready")).status).toBe(200);

    const caps = (await get("/capabilities")).body as {
      capabilities: Record<string, { desired: string; active: string; state: string }>;
      skills: { loaded: Array<{ name: string }>; skipped: unknown[] };
      profile: string;
    };
    expect(Object.keys(caps.capabilities).sort()).toEqual(
      [
        "embeddings",
        "llm",
        "rag-sources",
        "skills",
        "state",
        "telemetry",
        "tools",
        "vectors",
      ].sort(),
    );
    for (const cap of Object.values(caps.capabilities)) {
      expect(cap.state).toBe("ok");
    }
    expect(caps.capabilities.llm?.active).toBe("primary");
    expect(caps.skills.loaded.map((s) => s.name)).toEqual(["greeter"]);
    expect(caps.profile).toBe("full");

    const chat = await fetch(`http://127.0.0.1:${portOf()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-agent", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chat.status).toBe(200);
    const answer = (await chat.json()) as { choices: Array<{ message: { content: string } }> };
    expect(answer.choices[0]?.message.content).toBe("hello there");
    expect(h.llm.requests.at(-1)?.body).toMatchObject({ model: "fake-chat" });
  });

  it("completes a durable run", async () => {
    h.llm.script([{ text: "run answer" }]);
    running = await h.start();
    const started = await fetch(`http://127.0.0.1:${portOf()}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "do it", run_id: "run-1" }),
    });
    expect([200, 202]).toContain(started.status);
    await eventually(async () => {
      const view = (await get("/v1/runs/run-1")).body as { status?: string };
      return view.status === "completed";
    });
  });

  it("logs one listening line and the resolved configuration with the API key redacted", async () => {
    running = await h.start({ LLM_API_KEY: "sekret-value-123" });
    const listening = h.records.filter((r) => r.msg === "listening");
    expect(listening).toHaveLength(1);
    const resolved = h.records.find((r) => r.msg === "resolved configuration");
    const text = JSON.stringify(resolved);
    expect(text).not.toContain("sekret-value-123");
    expect(text).toContain("***");
  });
});

describe("startService startup failures", () => {
  /** Asserts a rejection of the given class and returns it. */
  async function rejects<E extends Error>(
    promise: Promise<unknown>,
    type: new (...a: never[]) => E,
  ): Promise<E> {
    const error = await promise.then(
      () => {
        throw new Error("expected startup to fail");
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(type);
    return error as E;
  }

  it("rejects an invalid configuration with ConfigError", async () => {
    const error = await rejects(h.start({ LLM_MODE: "nonsense" }), ConfigError);
    expect((error as ConfigError).issues.join("\n")).toMatch(
      /llm\.mode|LLM_MODE|nonsense|expected/,
    );
  });

  it("rejects an unreachable primary LLM with StartupError naming llm and the setting", async () => {
    const port = await freePort();
    const error = await rejects(
      h.start({ LLM_API_BASE_URL: `http://127.0.0.1:${port}/v1` }),
      StartupError,
    );
    expect(error.port).toBe("llm");
    expect(error.setting).toBe("LLM_API_BASE_URL");
  });

  it("rejects a missing skills directory", async () => {
    h.writeConfig(
      `schemaVersion: 1\nstate:\n  dataDir: ${h.dataDir}\nskills:\n  dirs: [/definitely/missing/skills]\n`,
    );
    const error = await rejects(h.start(), StartupError);
    expect(error.message).toMatch(/skills|missing/);
  });

  it("rejects an unreachable MCP command", async () => {
    h.writeConfig(
      [
        "schemaVersion: 1",
        `state:\n  dataDir: ${h.dataDir}`,
        `skills:\n  dirs: [${h.skillsDir}]`,
        "tools:",
        "  mcp:",
        "    - id: broken",
        "      command: /definitely/not/a/binary",
        "",
      ].join("\n"),
    );
    const error = await rejects(h.start(), StartupError);
    expect(error.port).toBe("tools");
  });

  it("rejects mode slm when the local model is not installed", async () => {
    const error = await rejects(
      h.start({ LLM_MODE: "slm", SLM_MODEL_PATH: "/definitely/missing.gguf" }),
      StartupError,
    );
    expect(error.port).toBe("llm");
    expect(error.message).toMatch(/slm image flavor/);
  });

  it("rejects auto with no API and no local model", async () => {
    const error = await rejects(
      h.start({
        LLM_MODE: "auto",
        LLM_API_BASE_URL: undefined,
        LLM_MODEL: undefined,
        SLM_MODEL_PATH: "/definitely/missing.gguf",
      }),
      StartupError,
    );
    expect(error.port).toBe("llm");
  });

  it("rejects an unreachable OTLP endpoint", async () => {
    const port = await freePort();
    const error = await rejects(
      h.start({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` }),
      StartupError,
    );
    expect(error.port).toBe("telemetry");
    expect(error.setting).toBe("OTEL_EXPORTER_OTLP_ENDPOINT");
  });

  it("rejects a missing RAG folder", async () => {
    h.writeConfig(
      [
        "schemaVersion: 1",
        `state:\n  dataDir: ${h.dataDir}`,
        `skills:\n  dirs: [${h.skillsDir}]`,
        "rag:",
        "  sources:",
        "    - id: docs",
        "      type: folder",
        "      path: /definitely/missing/docs",
        "",
      ].join("\n"),
    );
    await rejects(h.start(), StartupError);
  });

  it("starts with the local embedder unavailable and reports it unavailable and RAG offline", async () => {
    const broken = {
      id: "broken",
      modelId: "broken/model",
      dimension: async () => 8,
      embed: async () => [],
      health: async () => {
        throw new Error("model files missing");
      },
    };
    running = await h.start({}, { embedder: broken });
    const caps = (await get("/capabilities")).body as {
      capabilities: Record<string, { state: string; reasons: string[] }>;
    };
    expect(caps.capabilities.embeddings?.state).toBe("unavailable");
    expect(caps.capabilities.embeddings?.reasons).toEqual(["model files missing"]);
    expect(caps.capabilities.vectors?.state).toBe("degraded");
    expect((await get("/ready")).status).toBe(200);
  });

  it("accepts an OTLP endpoint that answers with any HTTP status", async () => {
    const collector = createServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const { port } = collector.address() as AddressInfo;
    try {
      running = await h.start({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` });
      const caps = (await get("/capabilities")).body as {
        capabilities: Record<string, { state: string; desired: string }>;
      };
      expect(caps.capabilities.telemetry?.desired).toMatch(/^otlp\(/);
    } finally {
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
  });
});
