import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type McpServerConfig,
  McpToolProvider,
  McpToolRegistry,
} from "../../../src/adapters/tools/mcp.js";
import { StartupError } from "../../../src/core/resilience.js";
import { StatusRegistry } from "../../../src/core/status.js";
import { recordingLogger, tempDir } from "../../helpers/skill-fixtures.js";

const FAKE_SERVER = fileURLToPath(new URL("../../helpers/fake-mcp-server.mjs", import.meta.url));

let recordFile: string;
let status: StatusRegistry;
let registry: McpToolRegistry | undefined;

/** Builds a stdio config for the fake server. */
function fakeConfig(id: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id,
    command: process.execPath,
    args: [FAKE_SERVER],
    env: { RECORD_FILE: recordFile },
    timeoutMs: 5_000,
    breaker: { failureThreshold: 1, openMs: 300 },
    ...overrides,
  };
}

/** Creates a registry over providers for the given configs. */
function build(configs: McpServerConfig[]): { reg: McpToolRegistry; providers: McpToolProvider[] } {
  const { logger } = recordingLogger();
  const providers = configs.map((server) => new McpToolProvider({ server, logger }));
  const reg = new McpToolRegistry({ providers, status, logger });
  registry = reg;
  return { reg, providers };
}

/** Returns the current `tools` status, failing when it was never set. */
function toolsStatus() {
  const current = status.get("tools");
  if (current === undefined) throw new Error("tools status not set");
  return current;
}

beforeEach(async () => {
  recordFile = join(await tempDir("registry-record-"), "calls.jsonl");
  status = new StatusRegistry();
  registry = undefined;
});

afterEach(async () => {
  await registry?.closeAll();
  rmSync(recordFile, { force: true });
});

/** Spawning real stdio servers under a parallel run can take seconds; give each test room. */
const SPAWN_TIMEOUT_MS = 20_000;

describe("McpToolRegistry status", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("reports ok with desired and active none when no server is configured", async () => {
    const { reg } = build([]);
    await reg.startAll();
    expect(toolsStatus()).toEqual({ desired: "none", active: "none", state: "ok", reasons: [] });
    expect(reg.tools()).toEqual([]);
  });

  it("reports ok with mcp(n) and flattens the tools of every server", async () => {
    const { reg } = build([fakeConfig("one"), fakeConfig("two")]);
    await reg.startAll();
    expect(toolsStatus()).toMatchObject({ desired: "mcp(2)", active: "mcp(2)", state: "ok" });
    const names = reg.tools().map((t) => t.name);
    expect(names).toContain("one_echo");
    expect(names).toContain("two_echo");
  });

  it("degrades with one reason per failing server, and hides that server's tools", async () => {
    const { reg, providers } = build([fakeConfig("bad"), fakeConfig("good")]);
    await reg.startAll();
    const bad = providers[0];
    const failTool = bad?.tools().find((t) => t.name === "bad_fail");
    await expect(failTool?.execute({}, {})).rejects.toThrow(/^mcp:bad: /);
    expect(toolsStatus()).toMatchObject({
      desired: "mcp(2)",
      active: "mcp(1)",
      state: "degraded",
      reasons: [expect.stringMatching(/^mcp:bad: .*requested failure/)],
    });
    expect(reg.tools().some((t) => t.name.startsWith("bad_"))).toBe(false);
    expect(reg.tools().some((t) => t.name.startsWith("good_"))).toBe(true);
  });

  it("recovers to ok after a successful half-open trial call", async () => {
    const { reg, providers } = build([
      fakeConfig("flaky", { breaker: { failureThreshold: 1, openMs: 200 } }),
    ]);
    await reg.startAll();
    const provider = providers[0];
    await expect(
      provider
        ?.tools()
        .find((t) => t.name === "flaky_fail")
        ?.execute({}, {}),
    ).rejects.toThrow();
    expect(toolsStatus().state).toBe("degraded");
    await new Promise((resolve) => setTimeout(resolve, 250));
    await provider
      ?.tools()
      .find((t) => t.name === "flaky_echo")
      ?.execute({ hi: 1 }, {});
    expect(toolsStatus()).toMatchObject({ state: "ok", reasons: [] });
  });

  it("recovers automatically through the periodic re-list, without traffic", async () => {
    const { reg, providers } = build([
      fakeConfig("idle", { breaker: { failureThreshold: 1, openMs: 300 } }),
    ]);
    await reg.startAll();
    await expect(
      providers[0]
        ?.tools()
        .find((t) => t.name === "idle_fail")
        ?.execute({}, {}),
    ).rejects.toThrow();
    expect(toolsStatus().state).toBe("degraded");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(toolsStatus()).toMatchObject({ state: "ok", reasons: [] });
    expect(reg.tools().some((t) => t.name === "idle_echo")).toBe(true);
  });

  it("fails startup with StartupError and reports unavailable when a server cannot start", async () => {
    const { reg } = build([
      fakeConfig("fine"),
      fakeConfig("missing", { command: "/nonexistent/no-such-binary", args: [] }),
    ]);
    const err = await reg.startAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect(err).toMatchObject({ port: "tools", setting: "tools.mcp[missing]" });
    expect(toolsStatus()).toMatchObject({ state: "unavailable", active: "none" });
    expect(reg.tools()).toEqual([]);
  });

  it("closeAll drops every tool and stops the probes", async () => {
    const { reg } = build([fakeConfig("gone")]);
    await reg.startAll();
    expect(reg.tools().length).toBeGreaterThan(0);
    await reg.closeAll();
    expect(reg.tools()).toEqual([]);
  });
});
