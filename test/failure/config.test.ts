/**
 * Process-level configuration rules: invalid configuration exits 2 with a message on stderr,
 * configured-but-unreachable dependencies exit 1 with one `startup failed` line, absent settings
 * start with the embedded defaults, and secrets never reach the output.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import {
  freePort,
  removeDir,
  runCli,
  type ServiceProcess,
  startService,
  stopAllServices,
  tempDir,
} from "../helpers/service-process.js";

/** Token that must never appear in any output. */
const TOKEN = "TOKEN-SENTINEL-4f1c";
/** Secret from the environment that must never appear in any output. */
const ENV_KEY = "ENVKEY-SENTINEL-9b2d";
/** Literal secret written into a config file, which must be rejected without echoing it. */
const FILE_SECRET = "FILESECRET-SENTINEL-7e3a";

let fake: FakeOpenAi;
let svc: ServiceProcess | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  fake = await startFakeOpenAi();
});

afterEach(async () => {
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
  for (const dir of dirs) removeDir(dir);
});

/**
 * Writes a config file into a fresh temporary directory.
 *
 * @param yaml the file body
 * @returns the path of the file
 */
function configFile(yaml: string): string {
  const dir = tempDir("cfg-");
  dirs.push(dir);
  const path = join(dir, "agent.yaml");
  writeFileSync(path, yaml);
  return path;
}

/** Runs `serve` with the given environment and returns the result. */
async function serve(env: Record<string, string | undefined>) {
  return runCli(["serve"], { PORT: String(await freePort()), ...env });
}

describe("invalid configuration exits 2", () => {
  it("rejects an unknown key in the file and names it", async () => {
    const path = configFile("schemaVersion: 1\nauth:\n  disabled: true\nserver:\n  host: x\n");
    const res = await serve({ CONFIG_FILE: path });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("invalid configuration:");
    expect(res.stderr).toMatch(/server.*unknown key "host"/);
  });

  it("rejects a wrong schemaVersion", async () => {
    const path = configFile("schemaVersion: 2\nauth:\n  disabled: true\n");
    const res = await serve({ CONFIG_FILE: path });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/schemaVersion.*supports schemaVersion 1/);
  });

  it("rejects LLM_MODE=api without an endpoint", async () => {
    const res = await serve({ AUTH_DISABLED: "true", LLM_MODE: "api" });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/llm\.mode is 'api' but llm\.primary is not configured/);
  });

  it("rejects AUTH_TOKEN together with AUTH_DISABLED=true", async () => {
    const res = await serve({ AUTH_TOKEN: TOKEN, AUTH_DISABLED: "true" });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/auth\.token and auth\.disabled: true conflict/);
  });

  it("rejects a service with neither an auth token nor an explicit disable", async () => {
    const res = await serve({});
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/set AUTH_TOKEN or explicitly AUTH_DISABLED=true/);
  });

  it("rejects a literal secret in the file without echoing it", async () => {
    const path = configFile(
      `schemaVersion: 1\nauth:\n  disabled: true\nllm:\n  primary:\n    apiKey: ${FILE_SECRET}\n`,
    );
    const res = await serve({ CONFIG_FILE: path });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/literal secret is not allowed/);
    expect(res.stdout + res.stderr).not.toContain(FILE_SECRET);
  });
});

describe("configured but unreachable at startup exits 1", () => {
  /** Returns a loopback port with nothing listening on it. */
  async function closedPort(): Promise<number> {
    return freePort();
  }

  /** Asserts one `startup failed` line with the given port and setting. */
  function expectStartupLine(stderr: string, port: string, setting: string): void {
    const lines = stderr.split("\n").filter((line) => line.startsWith("startup failed:"));
    expect(lines).toHaveLength(1);
    const prefix = `startup failed: ${port}: ${setting}: `;
    expect(lines[0]?.startsWith(prefix), lines[0]).toBe(true);
  }

  it("fails when the primary LLM endpoint is down", async () => {
    const port = await closedPort();
    const res = await serve({
      AUTH_DISABLED: "true",
      LLM_MODE: "api",
      LLM_API_BASE_URL: `http://127.0.0.1:${port}/v1`,
      LLM_MODEL: "m",
      DATA_DIR: tempDir("data-"),
    });
    expect(res.code).toBe(1);
    expectStartupLine(res.stderr, "llm", "LLM_API_BASE_URL");
  });

  it("fails when DATABASE_URL points at a closed port, without the password", async () => {
    const port = await closedPort();
    const res = await serve({
      AUTH_DISABLED: "true",
      LLM_MODE: "api",
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "m",
      DATABASE_URL: `postgres://svc:dbpass-sentinel@127.0.0.1:${port}/agent`,
    });
    expect(res.code).toBe(1);
    expectStartupLine(res.stderr, "state", "DATABASE_URL");
    expect(res.stderr).not.toContain("dbpass-sentinel");
  });

  it("fails when a RAG folder does not exist", async () => {
    const path = configFile(
      "schemaVersion: 1\nauth:\n  disabled: true\nrag:\n  sources:\n    - id: docs\n      type: folder\n      path: /no/such/rag/folder\n",
    );
    const res = await serve({
      CONFIG_FILE: path,
      LLM_MODE: "api",
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "m",
      DATA_DIR: tempDir("data-"),
    });
    expect(res.code).toBe(1);
    expectStartupLine(res.stderr, "rag-sources", "rag.sources[docs].path");
  });

  it("fails when an MCP server command does not exist", async () => {
    const path = configFile(
      "schemaVersion: 1\nauth:\n  disabled: true\ntools:\n  mcp:\n    - id: ghost\n      command: /nonexistent/mcp-binary\n",
    );
    const res = await serve({
      CONFIG_FILE: path,
      LLM_MODE: "api",
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "m",
      DATA_DIR: tempDir("data-"),
    });
    expect(res.code).toBe(1);
    expectStartupLine(res.stderr, "tools", "tools.mcp[ghost]");
  });

  it("fails when OTEL_EXPORTER_OTLP_ENDPOINT points at a closed port", async () => {
    const port = await closedPort();
    const res = await serve({
      AUTH_DISABLED: "true",
      LLM_MODE: "api",
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "m",
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      DATA_DIR: tempDir("data-"),
    });
    expect(res.code).toBe(1);
    expectStartupLine(res.stderr, "telemetry", "OTEL_EXPORTER_OTLP_ENDPOINT");
  });
});

describe("absent settings use the embedded defaults", () => {
  it("starts with auth and a fake LLM, reports defaults, and prints the config once", async () => {
    svc = await startService({
      AUTH_TOKEN: TOKEN,
      LLM_MODE: "api",
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "fake-chat",
      LLM_API_KEY: ENV_KEY,
    });
    await svc.waitReady();
    const res = await fetch(`${svc.url}/capabilities`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      capabilities: Record<string, { active: string; state: string; reasons: string[] }>;
    };
    expect(doc.capabilities.state).toMatchObject({ active: "libsql", state: "ok" });
    const embeddings = doc.capabilities.embeddings;
    // The local embedder may not load on this machine; vectors must then say why it is offline.
    const embedderOk = embeddings?.state === "ok";
    expect(doc.capabilities.vectors?.state).toBe(embedderOk ? "ok" : "degraded");
    if (!embedderOk) {
      expect(doc.capabilities.vectors?.reasons.join(" ")).toMatch(/embeddings are not available/);
    }
    expect(doc.capabilities.telemetry).toMatchObject({ active: "stdout", state: "ok" });
    expect(doc.capabilities.tools).toMatchObject({ desired: "none", state: "ok" });
    expect(doc.capabilities.skills?.state).toBeDefined();
    expect(["ok", "unavailable"]).toContain(embeddings?.state);
    if (embeddings?.state === "unavailable") {
      expect(embeddings.reasons.length).toBeGreaterThan(0);
    }
    const chat = await fetch(`${svc.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chat.status).toBe(200);
    expect(svc.logs.filter((line) => line.includes("resolved configuration"))).toHaveLength(1);
  });

  it("never prints the token or the API key from the environment", async () => {
    svc = await startService({
      AUTH_TOKEN: TOKEN,
      LLM_MODE: "api",
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "fake-chat",
      LLM_API_KEY: ENV_KEY,
    });
    await svc.waitReady();
    const output = svc.logs.join("\n");
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(ENV_KEY);
  });
});
