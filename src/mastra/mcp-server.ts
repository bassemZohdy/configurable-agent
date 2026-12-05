/**
 * MCP server for the agent's runs. It exposes four tools, `run_agent`, `get_run`, `resume_run` and
 * `cancel_run`, each of which calls the run service, so the MCP endpoint never reaches the raw
 * workflow. The agent-run workflow exposed through these tools satisfies "exposing the agent's
 * workflows as tools": a client drives the workflow only through the run service's rules and
 * limits. Errors the run service raises become MCP tool errors with the messages the HTTP API uses.
 * The protocol is served by `@mastra/mcp` over Streamable HTTP; the route that mounts it lives in
 * `api/mcp-endpoint.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createTool } from "@mastra/core/tools";
import { MCPServer } from "@mastra/mcp";
import { z } from "zod";
import type { McpRequestHandler } from "../api/mcp-endpoint.js";
import { MCP_PATH } from "../api/mcp-endpoint.js";
import { RunNotFoundError, type RunService, type RunView } from "../core/runs.js";

/** Identity the MCP server reports during initialisation. */
export interface McpServerInfo {
  /** Server identifier. */
  id: string;
  /** Human-readable server name. */
  name: string;
  /** Server version. */
  version: string;
}

/** Identity used when the caller does not supply one. */
const DEFAULT_INFO: McpServerInfo = {
  id: "configurable-agent",
  name: "configurable-agent",
  version: "0.1.0",
};

/** Longest time `run_agent` may hold a call open while it waits for the run. */
const MAX_WAIT_MS = 30_000;
/** Interval between reads of a run while `run_agent` waits. */
const POLL_INTERVAL_MS = 100;
/** Statuses after which a waiting `run_agent` call returns: the run finished or needs an answer. */
const SETTLED: ReadonlySet<RunView["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "waiting_for_input",
]);

/**
 * Reads a run, or throws the same not-found error the HTTP API raises.
 * @param runs Run service.
 * @param runId Run identifier.
 * @returns The run view.
 * @throws RunNotFoundError when the run is unknown.
 */
async function requireRun(runs: RunService, runId: string): Promise<RunView> {
  const view = await runs.get(runId);
  if (view === undefined) throw new RunNotFoundError(`no run with id "${runId}"`);
  return view;
}

/**
 * Reads a run until it settles or the wait ends.
 * @param runs Run service.
 * @param runId Run identifier.
 * @param waitMs Longest time to wait, in milliseconds; 0 returns at once.
 * @returns The last view read.
 */
async function waitForSettled(runs: RunService, runId: string, waitMs: number): Promise<RunView> {
  const deadline = Date.now() + waitMs;
  let view = await requireRun(runs, runId);
  while (!SETTLED.has(view.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    view = await requireRun(runs, runId);
  }
  return view;
}

/**
 * Builds the four run tools over one run service.
 * @param runs Run service the tools call.
 * @returns Tools keyed by the names MCP clients see.
 */
export function createRunTools(runs: RunService) {
  return {
    run_agent: createTool({
      id: "run_agent",
      description:
        "Start an agent run for a user message. With wait_ms, waits up to that long for the run to finish or ask a question.",
      inputSchema: z.object({
        input: z.string().min(1).describe("The user's message."),
        run_id: z
          .string()
          .min(1)
          .optional()
          .describe("Stable id; starting it again returns that run."),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
      }),
      execute: async ({ input, run_id, wait_ms }) => {
        const { run } = await runs.start({
          messages: [{ role: "user", content: input }],
          runId: run_id,
        });
        return waitForSettled(runs, run.id, wait_ms ?? 0);
      },
    }),
    get_run: createTool({
      id: "get_run",
      description: "Read the status and, when finished, the output of a run.",
      inputSchema: z.object({ run_id: z.string().min(1) }),
      execute: async ({ run_id }) => requireRun(runs, run_id),
    }),
    resume_run: createTool({
      id: "resume_run",
      description:
        "Continue a run that waits for input, answering its question, or resume a paused run.",
      inputSchema: z.object({
        run_id: z.string().min(1),
        answer: z.string().optional().describe("Answer to the run's question."),
      }),
      execute: async ({ run_id, answer }) => runs.resume(run_id, { answer }),
    }),
    cancel_run: createTool({
      id: "cancel_run",
      description: "Cancel a run that is not finished yet.",
      inputSchema: z.object({ run_id: z.string().min(1) }),
      execute: async ({ run_id }) => runs.cancel(run_id),
    }),
  };
}

/**
 * Creates the MCP request handler for the run service's tools.
 * @param runs Run service the tools call.
 * @param info Identity reported to MCP clients.
 * @returns A handler for `registerMcpRoute`.
 */
export function createMcpHandler(
  runs: RunService,
  info: McpServerInfo = DEFAULT_INFO,
): McpRequestHandler {
  const server = new MCPServer({
    id: info.id,
    name: info.name,
    version: info.version,
    tools: createRunTools(runs),
  });
  return (req: IncomingMessage, res: ServerResponse) =>
    server.startHTTP({
      url: new URL(req.url ?? MCP_PATH, "http://localhost"),
      httpPath: MCP_PATH,
      req,
      res,
    });
}
