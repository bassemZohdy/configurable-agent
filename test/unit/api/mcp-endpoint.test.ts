import { MCPClient } from "@mastra/mcp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withBusyRetry } from "../../../src/adapters/state/busy-retry.js";
import { IdempotencyStore } from "../../../src/adapters/state/idempotency.js";
import { registerMcpRoute } from "../../../src/api/mcp-endpoint.js";
import { createHttpServer, type HttpServer } from "../../../src/api/server.js";
import type { RunService } from "../../../src/core/runs.js";
import { createAgentRuntime } from "../../../src/mastra/agent.js";
import { createMcpHandler } from "../../../src/mastra/mcp-server.js";
import { createRunService } from "../../../src/mastra/run-workflow.js";
import { createIdempotentToolWrapper } from "../../../src/mastra/runtime.js";
import { openTempState, RunLlm, type RunReply, type TempState } from "../runs/helpers.js";
import { createCapturingLogger } from "./helpers.js";

const TOKEN = "endpoint-test-token";

let temp: TempState;
let server: HttpServer;
let runs: RunService;
let base: string;

/**
 * Builds a run service on the temporary database with a model that is never called here.
 * @returns The run service.
 */
async function buildRuns(): Promise<RunService> {
  const logger = createCapturingLogger();
  const llm = new RunLlm([{ text: "unused" } as RunReply]);
  const idempotency = new IdempotencyStore(withBusyRetry(temp.state));
  const toolWrapper = createIdempotentToolWrapper(idempotency);
  const agent = createAgentRuntime({
    name: "test-agent",
    instructions: () => "You are a test agent.",
    llm,
    tools: () => [],
    skillDirs: () => [],
    maxSteps: 2,
    logger,
    wrapToolCall: toolWrapper,
  });
  return createRunService({
    state: temp.state,
    agent,
    idempotency,
    toolWrapper,
    logger,
    maxConcurrentRuns: () => 4,
    leaseTtlMs: 1000,
    recoveryScanIntervalMs: 300,
    recoveryGraceMs: 200,
  });
}

beforeEach(async () => {
  temp = await openTempState("mcp-");
  runs = await buildRuns();
  server = createHttpServer({
    logger: createCapturingLogger(),
    auth: { disabled: false, token: TOKEN },
    limits: { maxRequestBytes: 1_000_000, requestTimeoutMs: 5_000 },
  });
  registerMcpRoute(server, createMcpHandler(runs));
  const { port } = await server.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await server.close();
  await runs.close();
  await temp.dispose();
});

describe("MCP endpoint", () => {
  it("answers 401 to a request without the bearer token", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("answers 401 to a wrong token", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer not-the-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("lists the agent workflow as a run_ tool to an authorised client", async () => {
    const client = new MCPClient({
      id: "endpoint-test",
      servers: {
        runs: {
          url: new URL(`${base}/mcp`),
          requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
        },
      },
    });
    try {
      const tools = await client.listTools();
      const names = Object.keys(tools);
      expect(names.some((name) => name.endsWith("run_agent-run"))).toBe(true);
    } finally {
      await client.disconnect();
    }
  }, 30_000);
});
