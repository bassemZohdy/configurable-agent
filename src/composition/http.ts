/**
 * HTTP capability: the server, the health and capabilities routes, chat, runs and (when enabled)
 * the MCP endpoint.
 */
import { readFileSync } from "node:fs";
import type { ResilientLlm } from "../adapters/llm/resilient.js";
import { registerChatRoutes } from "../api/chat-completions.js";
import { buildCapabilitiesDocument, registerHealthRoutes } from "../api/health.js";
import { registerMcpRoute } from "../api/mcp-endpoint.js";
import { registerRunRoutes } from "../api/runs.js";
import { createHttpServer, type HttpServer } from "../api/server.js";
import type { RunService } from "../core/runs.js";
import type { AgentRuntime } from "../mastra/agent.js";
import { createMcpHandler } from "../mastra/mcp-server.js";
import type { RagRuntime } from "./rag.js";
import type { Runtime } from "./runtime.js";
import type { SkillsComponents } from "./skills.js";

/** Inputs of {@link buildHttp}. */
export interface HttpDeps {
  /** Agent for chat routes. */
  agent: AgentRuntime;
  /** Run service for run routes. */
  runs: RunService;
  /** LLM layer, for the profile in the capabilities document. */
  llm: ResilientLlm;
  /** Skills, for the catalog in the capabilities document. */
  skills: SkillsComponents;
  /** RAG capability, for the cached ingest statistics. */
  rag: RagRuntime;
  /** Build flavour from the environment. */
  flavor: string;
}

/**
 * Builds the HTTP server and registers every route. The server is not listening yet.
 *
 * @param rt runtime; its `draining` flag drives readiness
 * @param deps the capabilities the routes use
 * @returns the configured server
 */
export function buildHttp(rt: Runtime, deps: HttpDeps): HttpServer {
  const cfg = rt.config;
  const server = createHttpServer({
    logger: rt.logger.child({ component: "http" }),
    auth: { disabled: cfg.auth.disabled, token: cfg.auth.token },
    limits: {
      maxRequestBytes: cfg.limits.maxRequestBytes,
      requestTimeoutMs: cfg.limits.requestTimeoutMs,
    },
    isDraining: () => rt.draining,
  });
  registerHealthRoutes(server, {
    status: rt.status,
    isDraining: () => rt.draining,
    capabilities: () => capabilities(rt, deps),
  });
  registerChatRoutes(server, {
    agent: deps.agent,
    agentName: () => rt.config.agent.name,
    logger: rt.logger.child({ component: "chat" }),
    get maxRequestBytes() {
      return rt.config.limits.maxRequestBytes;
    },
  });
  registerRunRoutes(server, { runs: deps.runs });
  if (cfg.mcpServer.enabled) {
    registerMcpRoute(server, createMcpHandler(deps.runs), {
      maxRequestBytes: rt.config.limits.maxRequestBytes,
      requestTimeoutMs: rt.config.limits.requestTimeoutMs,
    });
  }
  return server;
}

/**
 * Builds the body of `GET /capabilities`. Never waits on I/O: the RAG statistics are cached.
 *
 * @param rt runtime
 * @param deps capabilities
 * @returns the document
 */
export function capabilities(rt: Runtime, deps: HttpDeps): unknown {
  return buildCapabilitiesDocument({
    status: rt.status,
    skills: deps.skills.manager.catalog(),
    profile: deps.llm.profile(),
    restartRequired: rt.restartRequired,
    flavor: deps.flavor,
    version: packageVersion(),
    extra: { rag: deps.rag.cachedStats() ?? null, runs: { active: deps.runs.active() } },
  });
}

/**
 * Reads the service version from package.json at the project root.
 *
 * @returns the version string, or `unknown` when package.json cannot be read
 */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}
