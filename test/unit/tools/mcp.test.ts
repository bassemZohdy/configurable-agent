import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type McpServerConfig, McpToolProvider } from "../../../src/adapters/tools/mcp.js";
import { StartupError } from "../../../src/core/resilience.js";
import { recordingLogger, tempDir } from "../../helpers/skill-fixtures.js";

const FAKE_SERVER = fileURLToPath(new URL("../../helpers/fake-mcp-server.mjs", import.meta.url));

let recordFile: string;
const providers: McpToolProvider[] = [];

/** Builds a stdio config for the fake server, with overrides. */
function fakeConfig(id: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id,
    command: process.execPath,
    args: [FAKE_SERVER],
    env: { RECORD_FILE: recordFile },
    timeoutMs: 5_000,
    breaker: { failureThreshold: 3, openMs: 30_000 },
    ...overrides,
  };
}

/** Creates a provider, tracks it for cleanup and starts it. */
async function startProvider(config: McpServerConfig): Promise<McpToolProvider> {
  const { logger } = recordingLogger();
  const provider = new McpToolProvider({ server: config, logger });
  providers.push(provider);
  await provider.start();
  return provider;
}

/** Finds a provider tool by its full name, failing the test when absent. */
function toolNamed(provider: McpToolProvider, name: string) {
  const tool = provider.tools().find((t) => t.name === name);
  if (tool === undefined) throw new Error(`tool ${name} not listed`);
  return tool;
}

beforeEach(async () => {
  recordFile = join(await tempDir("mcp-record-"), "calls.jsonl");
});

afterEach(async () => {
  while (providers.length > 0) {
    await providers.pop()?.close();
  }
  rmSync(recordFile, { force: true });
});

describe("McpToolProvider with the fake stdio server", { timeout: 20_000 }, () => {
  it("lists tools prefixed with the server id, with schemas and mcp source", async () => {
    const provider = await startProvider(fakeConfig("fake"));
    const names = provider
      .tools()
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(["fake_echo", "fake_fail", "fake_record", "fake_slow"]);
    const echo = toolNamed(provider, "fake_echo");
    expect(echo.sideEffects).toBe(true);
    expect(echo.source).toBe("mcp:fake");
    expect(echo.inputSchema).toMatchObject({ type: "object" });
    expect(toolNamed(provider, "fake_slow").inputSchema).toMatchObject({
      properties: { ms: { type: "integer" } },
      required: ["ms"],
    });
  });

  it("round-trips a call through echo", async () => {
    const provider = await startProvider(fakeConfig("fake"));
    const result = await toolNamed(provider, "fake_echo").execute({ message: "hello-mcp" }, {});
    expect(JSON.stringify(result)).toContain("hello-mcp");
  });

  it("enforces the per-server timeout on a slow tool", async () => {
    const provider = await startProvider(fakeConfig("fake", { timeoutMs: 300 }));
    const started = Date.now();
    const err = await toolNamed(provider, "fake_slow")
      .execute({ ms: 10_000 }, {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^mcp:fake: .*timed out/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("names the server in the error of a failing tool", async () => {
    const provider = await startProvider(fakeConfig("fake"));
    await expect(toolNamed(provider, "fake_fail").execute({}, {})).rejects.toThrow(/^mcp:fake: /);
  });

  it("opens the breaker after repeated failures, then hides tools", async () => {
    const provider = await startProvider(
      fakeConfig("fake", { breaker: { failureThreshold: 2, openMs: 60_000 } }),
    );
    const fail = toolNamed(provider, "fake_fail");
    await expect(fail.execute({}, {})).rejects.toThrow();
    await expect(fail.execute({}, {})).rejects.toThrow();
    expect(provider.breaker.state).toBe("open");
    expect(provider.tools()).toEqual([]);
    await expect(fail.execute({}, {})).rejects.toThrow(/circuit is open/);
  });

  it("recovers after openMs with a single half-open trial call", async () => {
    const provider = await startProvider(
      fakeConfig("fake", { breaker: { failureThreshold: 1, openMs: 200 } }),
    );
    await expect(toolNamed(provider, "fake_fail").execute({}, {})).rejects.toThrow();
    expect(provider.tools()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(provider.breaker.state).toBe("half-open");
    expect(provider.tools().length).toBeGreaterThan(0);
    const result = await toolNamed(provider, "fake_echo").execute({ ok: true }, {});
    expect(JSON.stringify(result)).toContain("ok");
    expect(provider.breaker.state).toBe("closed");
  });

  it("passes the idempotency key to the server in request _meta", async () => {
    const provider = await startProvider(fakeConfig("fake"));
    await toolNamed(provider, "fake_record").execute({ value: "x" }, { idempotencyKey: "key-42" });
    const lines = readFileSync(recordFile, "utf8").trim().split("\n");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      args: { value: "x" },
      meta: { idempotencyKey: "key-42" },
    });
  });

  it("closes the connection on close()", async () => {
    const provider = await startProvider(fakeConfig("fake"));
    await provider.close();
    expect(provider.tools()).toEqual([]);
  });

  it("throws StartupError when the command cannot be started", async () => {
    const { logger } = recordingLogger();
    const provider = new McpToolProvider({
      server: fakeConfig("broken", { command: "/nonexistent/definitely-not-here", args: [] }),
      logger,
    });
    const err = await provider.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect(err).toMatchObject({ port: "tools", setting: "tools.mcp[broken]" });
  });

  it("keeps two servers isolated: one slow or open server does not affect the other", async () => {
    const slow = await startProvider(
      fakeConfig("slowpoke", {
        timeoutMs: 200,
        breaker: { failureThreshold: 1, openMs: 60_000 },
      }),
    );
    const healthy = await startProvider(fakeConfig("steady"));
    await expect(toolNamed(slow, "slowpoke_slow").execute({ ms: 5_000 }, {})).rejects.toThrow();
    expect(slow.breaker.state).toBe("open");
    expect(slow.tools()).toEqual([]);
    expect(healthy.breaker.state).toBe("closed");
    const result = await toolNamed(healthy, "steady_echo").execute({ still: "up" }, {});
    expect(JSON.stringify(result)).toContain("still");
  });
});
