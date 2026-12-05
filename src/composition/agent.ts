/**
 * Agent and run capabilities: the tool list (MCP tools, the skill script runner and, when sources
 * exist, the knowledge base search), the agent runtime, and the durable run service.
 */

import type { ResilientLlm } from "../adapters/llm/resilient.js";
import { createRagSearchTool } from "../adapters/rag/search-tool.js";
import { createSkillScriptTool } from "../adapters/skills/script-tool.js";
import { IdempotencyStore } from "../adapters/state/idempotency.js";
import type { McpToolRegistry } from "../adapters/tools/mcp.js";
import type { AgentTool, StateStore } from "../core/ports.js";
import type { RunService } from "../core/runs.js";
import { type AgentRuntime, createAgentRuntime } from "../mastra/agent.js";
import { buildTraceObservability } from "../mastra/observability.js";
import { createRunService } from "../mastra/run-workflow.js";
import { createIdempotentToolWrapper } from "../mastra/runtime.js";
import type { RagRuntime } from "./rag.js";
import type { Runtime } from "./runtime.js";
import type { SkillsComponents } from "./skills.js";

/** Inputs of {@link buildAgent}. */
export interface AgentDeps {
  /** Migrated state store. */
  state: StateStore;
  /** LLM failover layer. */
  llm: ResilientLlm;
  /** Skills capability. */
  skills: SkillsComponents;
  /** Started MCP registry. */
  mcp: McpToolRegistry;
  /** RAG capability. */
  rag: RagRuntime;
}

/** The agent and the run service built on it. */
export interface AgentComponents {
  /** Agent runtime used by chat and runs. */
  agent: AgentRuntime;
  /** Durable run service. Call `recover()` after startup. */
  runs: RunService;
}

/**
 * Builds the agent runtime and the run service. The tool list and the instructions are read on
 * every request, so reloads apply without a rebuild.
 *
 * @param rt runtime
 * @param deps the capabilities the agent uses
 * @returns the agent and the run service
 */
export async function buildAgent(rt: Runtime, deps: AgentDeps): Promise<AgentComponents> {
  const logger = rt.logger.child({ component: "agent" });
  const toolWrapper = createIdempotentToolWrapper(new IdempotencyStore(deps.state));
  const agent = createAgentRuntime({
    name: rt.config.agent.name,
    instructions: () => rt.config.agent.instructions,
    llm: deps.llm,
    tools: () => currentTools(rt, deps),
    skillDirs: () => deps.skills.manager.catalog().loaded.map((skill) => skill.dir),
    maxSteps: rt.config.agent.maxSteps,
    logger,
    wrapToolCall: toolWrapper,
  });
  const observability = buildTraceExport(rt);
  const runs = await createRunService({
    state: deps.state,
    agent,
    idempotency: new IdempotencyStore(deps.state),
    toolWrapper,
    logger: rt.logger.child({ component: "runs" }),
    maxConcurrentRuns: () => rt.config.limits.maxConcurrentRuns,
    observability,
  });
  rt.stack.add("runs", () => runs.close());
  return { agent, runs };
}

/**
 * Builds the Mastra trace export when `telemetry.otlpEndpoint` is set, and registers its flush
 * on the teardown stack. It is registered before the runs, so it stops after them.
 *
 * @param rt runtime
 * @returns the observability object, or undefined when trace export is off
 */
function buildTraceExport(rt: Runtime): unknown {
  const endpoint = rt.config.telemetry.otlpEndpoint;
  if (endpoint === undefined) {
    return undefined;
  }
  const observability = buildTraceObservability({
    endpoint,
    serviceName: rt.config.telemetry.serviceName,
  });
  rt.stack.add("traces", () => observability.shutdown());
  return observability;
}

/**
 * Lists the tools available to the next request.
 *
 * @param rt runtime with the live configuration
 * @param deps capabilities providing the tools
 * @returns MCP tools, the skill script runner and, when sources are configured, `rag_search`
 */
function currentTools(rt: Runtime, deps: AgentDeps): AgentTool[] {
  const script = createSkillScriptTool({
    catalog: () => deps.skills.manager.catalog(),
    allow: () => rt.config.skills.scripts.allow,
    timeoutMs: () => rt.config.skills.scripts.timeoutMs,
    logger: rt.logger.child({ component: "skills" }),
  });
  const tools: AgentTool[] = [...deps.mcp.tools(), script];
  if (rt.config.rag.sources.length > 0) {
    tools.push(
      createRagSearchTool({
        index: () => deps.rag.searchIndex(),
        topK: () => rt.config.rag.topK,
        status: rt.status,
      }),
    );
  }
  return tools;
}
