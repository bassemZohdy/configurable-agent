import { afterEach, describe, expect, it, vi } from "vitest";
import { McpToolProvider, McpToolRegistry } from "../../../src/adapters/tools/mcp.js";
import { StatusRegistry } from "../../../src/core/status.js";
import { recordingLogger } from "../../helpers/skill-fixtures.js";

const { failure } = vi.hoisted(() => ({
  failure: new Error("upstream refused https://user:tok123@host/mcp?api_key=SECRETQ"),
}));

// Fake @mastra/mcp client whose only tool always fails with a credentialed URL in its message.
vi.mock("@mastra/mcp", () => ({
  MCPClient: class {
    async listToolsWithErrors() {
      return { tools: { srv_fail: { execute: async () => Promise.reject(failure) } }, errors: {} };
    }
    async listToolDefinitions() {
      return { srv: { fail: { description: "always fails", inputSchema: { type: "object" } } } };
    }
    async disconnect() {}
  },
}));

const LEAK = /tok123|SECRETQ/;
let registry: McpToolRegistry | undefined;

afterEach(async () => {
  await registry?.closeAll();
  registry = undefined;
});

describe("McpToolProvider secret masking", () => {
  it("keeps credentials out of lastError, the thrown error, status reasons and logs", async () => {
    const { logger, records } = recordingLogger();
    const status = new StatusRegistry();
    const provider = new McpToolProvider({
      server: {
        id: "srv",
        url: "https://mcp.test/mcp",
        timeoutMs: 5_000,
        breaker: { failureThreshold: 1, openMs: 60_000 },
      },
      logger,
    });
    registry = new McpToolRegistry({ providers: [provider], status, logger });
    await registry.startAll();

    const tool = provider.tools().find((t) => t.name === "srv_fail");
    const err = await tool?.execute({}, {}).catch((e: unknown) => e);

    expect(provider.lastError).toBeDefined();
    expect(provider.lastError).not.toMatch(LEAK);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(LEAK);
    expect((err as Error).message).toContain("https://***@host/mcp?api_key=***");
    expect(JSON.stringify(status.get("tools"))).not.toMatch(LEAK);
    expect(status.get("tools")?.state).toBe("degraded");
    expect(JSON.stringify(records)).not.toMatch(LEAK);
  });
});
