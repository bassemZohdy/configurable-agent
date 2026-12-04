/**
 * Exposes the agent's workflows as MCP tools. Each workflow becomes a tool named `run_<workflow id>`.
 * The protocol is served by `@mastra/mcp` over Streamable HTTP; the route that mounts it lives in
 * `api/mcp-endpoint.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Workflow } from "@mastra/core/workflows";
import { MCPServer } from "@mastra/mcp";
import type { McpRequestHandler } from "../api/mcp-endpoint.js";
import { MCP_PATH } from "../api/mcp-endpoint.js";
import type { RunService } from "../core/runs.js";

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

/**
 * Creates the MCP request handler for the run service's workflows.
 * @param runs Run service whose workflows are exposed.
 * @param info Identity reported to MCP clients.
 * @returns A handler for `registerMcpRoute`.
 * @throws Error when the workflows cannot be registered with the MCP server.
 */
export function createMcpHandler(
  runs: RunService,
  info: McpServerInfo = DEFAULT_INFO,
): McpRequestHandler {
  const server = new MCPServer({
    id: info.id,
    name: info.name,
    version: info.version,
    tools: {},
    workflows: runs.mcpWorkflows() as Record<string, Workflow>,
  });
  return (req: IncomingMessage, res: ServerResponse) =>
    server.startHTTP({
      url: new URL(req.url ?? MCP_PATH, "http://localhost"),
      httpPath: MCP_PATH,
      req,
      res,
    });
}
