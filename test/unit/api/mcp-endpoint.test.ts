import { request as httpRequest } from "node:http";
import { MCPClient } from "@mastra/mcp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdempotencyStore } from "../../../src/adapters/state/idempotency.js";
import { type McpRequestHandler, registerMcpRoute } from "../../../src/api/mcp-endpoint.js";
import { createHttpServer, type HttpServer } from "../../../src/api/server.js";
import type { RunService } from "../../../src/core/runs.js";
import { createAgentRuntime } from "../../../src/mastra/agent.js";
import { createMcpHandler } from "../../../src/mastra/mcp-server.js";
import { createRunService } from "../../../src/mastra/run-workflow.js";
import { createIdempotentToolWrapper } from "../../../src/mastra/runtime.js";
import { openTempState, RunLlm, type RunReply, type TempState } from "../runs/helpers.js";
import { createCapturingLogger } from "./helpers.js";

const TOKEN = "endpoint-test-token";
const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 500;

let temp: TempState;
let server: HttpServer;
let runs: RunService;
let base: string;
let client: MCPClient | undefined;

/**
 * Builds a run service on the temporary database.
 * @param replies Scripted model replies.
 * @param limit Concurrent run limit.
 * @returns The run service.
 */
async function buildRuns(replies: RunReply[], limit = 4): Promise<RunService> {
  const logger = createCapturingLogger();
  const llm = new RunLlm(replies);
  const idempotency = new IdempotencyStore(temp.state);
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
    maxConcurrentRuns: () => limit,
    leaseTtlMs: 1000,
    recoveryScanIntervalMs: 300,
    recoveryGraceMs: 200,
  });
}

/**
 * Starts the HTTP server with the MCP route mounted, on a free port.
 * @param replies Scripted model replies.
 * @param limit Concurrent run limit.
 * @param handlerFor Builds the MCP handler from the run service; defaults to the real one.
 */
async function start(
  replies: RunReply[],
  limit = 4,
  handlerFor: (service: RunService) => McpRequestHandler = (service) => createMcpHandler(service),
): Promise<void> {
  runs = await buildRuns(replies, limit);
  server = createHttpServer({
    logger: createCapturingLogger(),
    auth: { disabled: false, token: TOKEN },
    limits: { maxRequestBytes: MAX_BODY_BYTES, requestTimeoutMs: REQUEST_TIMEOUT_MS },
  });
  registerMcpRoute(server, handlerFor(runs), {
    maxRequestBytes: MAX_BODY_BYTES,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  });
  const { port } = await server.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
}

/**
 * Connects an authorised MCP client to the test server.
 * @returns The connected client.
 */
function connect(): MCPClient {
  client ??= new MCPClient({
    id: "endpoint-test",
    servers: {
      runs: {
        url: new URL(`${base}/mcp`),
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      },
    },
  });
  return client;
}

/**
 * Calls one MCP tool by its short name through an authorised client and parses its JSON text.
 * @param name Tool name as the server registers it, such as `run_agent`.
 * @param args Tool arguments.
 * @returns The parsed JSON the tool returned.
 * @throws Error when the tool is not listed or reports an error.
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const tools = await connect().listTools();
  const key = Object.keys(tools).find((k) => k.endsWith(name));
  const tool = key === undefined ? undefined : tools[key];
  if (tool === undefined) throw new Error(`tool ${name} not listed`);
  const result = (await tool.execute?.(args, {} as never)) as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text) as unknown;
}

beforeEach(async () => {
  temp = await openTempState("mcp-");
});

afterEach(async () => {
  await client?.disconnect();
  client = undefined;
  await server?.close();
  await runs?.close();
  await temp.dispose();
});

describe("MCP endpoint: authentication", () => {
  beforeEach(() => start([{ text: "unused" } as RunReply]));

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
});

describe("MCP endpoint: run tools", () => {
  beforeEach(() => start([{ text: "hello from the agent" } as RunReply]));

  it("lists the four run tools and does not expose the raw workflow", async () => {
    const names = Object.keys(await connect().listTools());
    for (const tool of ["run_agent", "get_run", "resume_run", "cancel_run"]) {
      expect(names.some((n) => n.endsWith(tool))).toBe(true);
    }
    expect(names.some((n) => n.includes("agent-run"))).toBe(false);
  }, 30_000);

  it("run_agent starts a run and, with wait_ms, returns its completed view", async () => {
    const view = (await callTool("run_agent", {
      input: "say hello",
      run_id: "mcp-run-1",
      wait_ms: 5000,
    })) as { id: string; status: string; output?: string };
    expect(view.id).toBe("mcp-run-1");
    expect(view.status).toBe("completed");
    expect(view.output).toBe("hello from the agent");
  }, 30_000);

  it("get_run reads a run started through the tools", async () => {
    await callTool("run_agent", { input: "hi", run_id: "mcp-run-2", wait_ms: 5000 });
    const view = (await callTool("get_run", { run_id: "mcp-run-2" })) as { status: string };
    expect(view.status).toBe("completed");
  }, 30_000);
});

describe("MCP endpoint: tool errors", () => {
  it("reports the limit as a tool error with the same message the HTTP API uses", async () => {
    await start([{ hang: true } as RunReply], 1);
    await callTool("run_agent", { input: "first", run_id: "busy-1" });
    await expect(callTool("run_agent", { input: "second", run_id: "busy-2" })).rejects.toThrow(
      "concurrent run limit of 1 reached",
    );
  }, 30_000);

  it("reports an unknown run as a tool error", async () => {
    await start([{ text: "x" } as RunReply]);
    await expect(callTool("get_run", { run_id: "missing" })).rejects.toThrow(
      /no run with id .*missing/,
    );
  }, 30_000);
});

describe("MCP endpoint: POST body limits", () => {
  it("answers 413 to an oversized POST and never invokes the MCP handler", async () => {
    const handler = vi.fn<McpRequestHandler>(async (_req, res) => {
      res.writeHead(200).end();
    });
    await start([{ text: "x" } as RunReply], 4, () => handler);
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        pad: "x".repeat(MAX_BODY_BYTES),
      }),
    });
    expect(res.status).toBe(413);
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 408 to a POST whose body stalls, and never invokes the MCP handler", async () => {
    const handler = vi.fn<McpRequestHandler>(async (_req, res) => {
      res.writeHead(200).end();
    });
    await start([{ text: "x" } as RunReply], 4, () => handler);
    const port = Number(new URL(base).port);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "200",
            authorization: `Bearer ${TOKEN}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write('{"jsonrpc":');
      setTimeout(() => req.destroy(), REQUEST_TIMEOUT_MS * 4);
    });
    expect(status).toBe(408);
    expect(handler).not.toHaveBeenCalled();
  }, 10_000);
});
