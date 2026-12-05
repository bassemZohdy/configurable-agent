/**
 * MCP endpoint route. The protocol handler itself lives in the framework layer
 * (`mastra/mcp-server.ts`); this module only mounts it on the HTTP server, behind bearer auth.
 * It imports nothing from the agent framework.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { collectBody, HttpError, type HttpServer } from "./server.js";

/** Path the MCP endpoint is served at. */
export const MCP_PATH = "/mcp";

/** Serves one MCP request on the raw request and response. */
export type McpRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** Limits applied to the POST requests of the MCP endpoint. */
export interface McpRouteLimits {
  /** Largest POST body accepted, in bytes. Larger bodies get 413 before the handler runs. */
  maxRequestBytes: number;
  /**
   * Longest a POST may take before it is cut off with 408, unless its response has switched to
   * an event stream.
   */
  requestTimeoutMs: number;
}

/**
 * Mounts the MCP endpoint. Streamable HTTP uses POST for requests, GET for the server's event
 * stream and DELETE to end a session. GET and DELETE are raw routes that go straight to the
 * handler. POST reads its body under `limits` first, so the transport receives an already
 * checked body and an oversize or stalled request never reaches the handler. Every route requires
 * the bearer token like the rest of the API. Register it only when the MCP server is enabled.
 * @param server Server to register the routes on.
 * @param handler Serves one MCP request.
 * @param limits Body size and time limits for POST.
 * @throws Error when a route is already registered on the server.
 */
export function registerMcpRoute(
  server: HttpServer,
  handler: McpRequestHandler,
  limits: McpRouteLimits,
): void {
  for (const method of ["GET", "DELETE"]) {
    server.route(method, MCP_PATH, (ctx) => handler(ctx.req, ctx.res), { raw: true });
  }
  server.route("POST", MCP_PATH, (ctx) => servePost(ctx.req, ctx.res, handler, limits), {
    raw: true,
  });
}

/**
 * Reads a POST body under the limits, then hands the parsed body to the MCP handler.
 * @param req The request.
 * @param res The response.
 * @param handler Serves the parsed request.
 * @param limits Body size and time limits.
 */
async function servePost(
  req: IncomingMessage,
  res: ServerResponse,
  handler: McpRequestHandler,
  limits: McpRouteLimits,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => onTimeout(res, controller), limits.requestTimeoutMs);
  const stop = (): void => clearTimeout(timer);
  res.once("finish", stop);
  res.once("close", stop);
  let body: unknown;
  try {
    body = await readJsonBody(req, limits.maxRequestBytes, controller.signal);
  } catch (err) {
    stop();
    replyWithError(res, err);
    return;
  }
  Object.assign(req, { body });
  await handler(req, res);
}

/**
 * Reads and parses a JSON body of at most `maxBytes`.
 * @param req The request.
 * @param maxBytes Largest accepted body, in bytes.
 * @param signal Aborts the read when the request times out.
 * @returns The parsed body, or undefined for an empty body.
 * @throws HttpError 413 when the body is too large, 400 when it is not JSON, 408 when the read
 *   was aborted.
 */
async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  let text: string;
  try {
    text = await collectBody(req, maxBytes, signal);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (signal.aborted) throw new HttpError(408, "request timed out", "request_timeout");
    throw err;
  }
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "request body is not valid JSON", "invalid_json");
  }
}

/**
 * Cuts off a POST that outlived its time limit, unless its response is an event stream, which
 * is meant to stay open.
 * @param res The response.
 * @param controller Aborts a body read still in progress.
 */
function onTimeout(res: ServerResponse, controller: AbortController): void {
  const contentType = String(res.getHeader("content-type") ?? "");
  if (contentType.includes("text/event-stream")) return;
  controller.abort();
  if (res.headersSent) {
    res.destroy();
    return;
  }
  replyWithError(res, new HttpError(408, "request timed out", "request_timeout"));
}

/**
 * Sends an error response for a POST that could not be served. Unknown errors are not echoed.
 * @param res The response.
 * @param err The error to report.
 */
function replyWithError(res: ServerResponse, err: unknown): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.destroy();
    return;
  }
  const http = err instanceof HttpError ? err : new HttpError(500, "internal error", "internal");
  res.writeHead(http.status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: { message: http.message, code: http.code } }));
}
