/**
 * Process-level check of the MCP endpoint: the built service, started with `mcpServer.enabled`,
 * serves the run tools to a real MCP client, rejects a client without the token, and completes a
 * run started through `run_agent`.
 */
import { MCPClient } from "@mastra/mcp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import { configYaml } from "../helpers/service-client.js";
import { type ServiceProcess, startService, stopAllServices } from "../helpers/service-process.js";

let fake: FakeOpenAi;
let svc: ServiceProcess | undefined;
let client: MCPClient | undefined;

beforeAll(async () => {
  fake = await startFakeOpenAi();
});

afterEach(async () => {
  await client?.disconnect().catch(() => undefined);
  client = undefined;
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
});

/** Starts the service with the MCP endpoint enabled and waits until it is healthy. */
async function startWithMcp(): Promise<ServiceProcess> {
  svc = await startService(
    { LLM_API_KEY: "test-key" },
    configYaml(fake.url, "mcpServer:", "  enabled: true"),
  );
  await svc.waitReady();
  return svc;
}

/** Builds an MCP client for the service with the given Authorization header value. */
function connect(service: ServiceProcess, authorization: string): MCPClient {
  client = new MCPClient({
    id: "process-test",
    servers: {
      runs: {
        url: new URL(`${service.url}/mcp`),
        requestInit: { headers: { authorization } },
      },
    },
  });
  return client;
}

describe("MCP endpoint in the running service", () => {
  it("rejects an unauthenticated request with 401", async () => {
    const service = await startWithMcp();
    const res = await fetch(`${service.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("lists the run tools and completes a run started through run_agent", async () => {
    const service = await startWithMcp();
    const tools = await connect(service, `Bearer ${service.token}`).listTools();
    const key = Object.keys(tools).find((k) => k.endsWith("run_agent"));
    expect(key).toBeDefined();
    for (const name of ["get_run", "resume_run", "cancel_run"]) {
      expect(Object.keys(tools).some((k) => k.endsWith(name))).toBe(true);
    }
    const tool = tools[key as string];
    const result = (await tool?.execute?.(
      { input: "say hello", run_id: "mcp-process-1", wait_ms: 20_000 },
      {} as never,
    )) as { isError?: boolean; content?: Array<{ text?: string }> };
    expect(result.isError).toBeFalsy();
    const view = JSON.parse(result.content?.[0]?.text ?? "{}") as {
      id: string;
      status: string;
      output?: string;
    };
    expect(view).toMatchObject({ id: "mcp-process-1", status: "completed" });
    expect(typeof view.output).toBe("string");

    // The same run is visible through the HTTP Run API.
    const http = await fetch(`${service.url}/v1/runs/mcp-process-1`, {
      headers: { authorization: `Bearer ${service.token}` },
    });
    expect(http.status).toBe(200);
  }, 60_000);
});
