#!/usr/bin/env node
/**
 * Tiny MCP server for tests, built on MCPServer from @mastra/mcp.
 *
 * Tools:
 * - echo   returns its input.
 * - slow   sleeps `ms` milliseconds, then returns.
 * - fail   always throws.
 * - record appends one JSON line `{ args, meta }` to the file named by env RECORD_FILE,
 *          where `meta` is the request `_meta` the server received (for idempotency keys).
 *
 * Usage:
 *   node fake-mcp-server.mjs                 serve over stdio (default)
 *   node fake-mcp-server.mjs --http <port>   serve over HTTP at /mcp on 127.0.0.1
 *
 * Logs go to stderr only: stdout is reserved for the stdio MCP transport.
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createTool } from "@mastra/core/tools";
import { MCPServer } from "@mastra/mcp";
import { z } from "zod";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const echo = createTool({
  id: "echo",
  description: "Returns the input unchanged.",
  inputSchema: z.looseObject({}),
  execute: async (input) => ({ ...input }),
});

const slow = createTool({
  id: "slow",
  description: "Sleeps for `ms` milliseconds, then returns.",
  inputSchema: z.object({ ms: z.number().int().nonnegative() }),
  execute: async ({ ms }) => {
    await sleep(ms);
    return { slept: ms };
  },
});

const fail = createTool({
  id: "fail",
  description: "Always fails.",
  inputSchema: z.looseObject({}),
  execute: async () => {
    throw new Error("fake-mcp-server: requested failure");
  },
});

const record = createTool({
  id: "record",
  description: "Appends the call arguments and request _meta to RECORD_FILE.",
  inputSchema: z.looseObject({}),
  execute: async (input, context) => {
    const meta = context?.mcp?.extra?._meta ?? null;
    const file = process.env.RECORD_FILE;
    if (!file) {
      throw new Error("fake-mcp-server: RECORD_FILE is not set");
    }
    appendFileSync(file, `${JSON.stringify({ args: input, meta })}\n`);
    return { recorded: true };
  },
});

/** Builds a fresh server instance; each transport gets its own. */
function buildServer() {
  return new MCPServer({
    id: "fake-mcp",
    name: "fake-mcp",
    version: "1.0.0",
    tools: { echo, slow, fail, record },
  });
}

/** Parses `--http <port>` from argv; returns undefined for stdio mode. */
function httpPortFromArgs(argv) {
  const idx = argv.indexOf("--http");
  if (idx === -1) {
    return undefined;
  }
  const port = Number(argv[idx + 1]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("fake-mcp-server: --http requires a port number");
  }
  return port;
}

async function main() {
  const port = httpPortFromArgs(process.argv.slice(2));
  if (port === undefined) {
    await buildServer().startStdio();
    return;
  }
  const server = buildServer();
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    server.startHTTP({ url, httpPath: "/mcp", req, res }).catch((err) => {
      console.error("fake-mcp-server: request failed", err);
      res.statusCode = 500;
      res.end();
    });
  });
  http.listen(port, "127.0.0.1", () => {
    console.error(`fake-mcp-server: listening on http://127.0.0.1:${port}/mcp`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
