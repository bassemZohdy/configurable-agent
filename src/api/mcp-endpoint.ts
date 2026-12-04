/**
 * MCP endpoint route. The protocol handler itself lives in the framework layer
 * (`mastra/mcp-server.ts`); this module only mounts it on the HTTP server, behind bearer auth.
 * It imports nothing from the agent framework.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpServer } from "./server.js";

/** Path the MCP endpoint is served at. */
export const MCP_PATH = "/mcp";

/** Serves one MCP request on the raw request and response. */
export type McpRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * Mounts the MCP endpoint. Streamable HTTP uses POST for requests, GET for the server's event
 * stream and DELETE to end a session, so all three are routed here. Every route is raw (no body
 * parsing, no request timeout) and requires the bearer token like the rest of the API.
 * Register it only when the MCP server is enabled.
 * @param server Server to register the routes on.
 * @param handler Serves one MCP request.
 * @throws Error when a route is already registered on the server.
 */
export function registerMcpRoute(server: HttpServer, handler: McpRequestHandler): void {
  for (const method of ["GET", "POST", "DELETE"]) {
    server.route(method, MCP_PATH, (ctx) => handler(ctx.req, ctx.res), { raw: true });
  }
}
