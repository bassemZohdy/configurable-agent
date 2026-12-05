/**
 * LLM capability: builds the endpoints the plan asks for, checks the configured API endpoints at
 * startup, starts the local model when the plan needs it, and wraps everything in the resilient
 * failover layer.
 */
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { OpenAiCompatibleProvider } from "../adapters/llm/openai-compatible.js";
import { ResilientLlm } from "../adapters/llm/resilient.js";
import { type SlmState, SlmSupervisor, slmAvailable } from "../adapters/llm/slm-supervisor.js";
import { type LlmPlan, resolveLlmPlan } from "../core/manager.js";
import type { LlmProvider } from "../core/ports.js";
import { StartupError } from "../core/resilience.js";
import type { StatusRegistry } from "../core/status.js";
import type { Runtime } from "./runtime.js";

/** Time allowed for the local model to load, in milliseconds (not a schema setting). */
export const SLM_STARTUP_TIMEOUT_MS = 120000;
/** Interval between liveness checks of the local model, in milliseconds (not a schema setting). */
export const SLM_HEALTH_INTERVAL_MS = 5000;
/** Restart backoff of the local model after a crash, in milliseconds (not a schema setting). */
export const SLM_RESTART = { baseDelayMs: 1000, maxDelayMs: 30000 } as const;

/** Result of building the LLM capability. */
export interface LlmComponents {
  /** Failover wrapper used by the agent. */
  llm: ResilientLlm;
  /** Local model supervisor, present only when the plan uses the slm. */
  slm?: SlmSupervisor;
  /** The plan that was applied. */
  plan: LlmPlan;
}

/**
 * Builds and starts the LLM capability.
 *
 * @param rt runtime; the `llm` status is written by the failover layer
 * @returns the started failover layer and the supervisor when present
 * @throws StartupError with port `llm` for invalid, unreachable or unavailable endpoints
 */
export async function buildLlm(rt: Runtime): Promise<LlmComponents> {
  const cfg = rt.config;
  const slm = await slmAvailable({
    binaryPath: cfg.llm.slm.binaryPath,
    modelPath: cfg.llm.slm.modelPath,
  });
  const plan = resolveLlmPlan({ llm: cfg.llm }, slm);
  const endpoints: Array<{ role: "primary" | "secondary" | "slm"; provider: LlmProvider }> = [];
  for (const role of plan.endpoints) {
    if (role === "slm") {
      continue;
    }
    const provider = apiProvider(rt, role);
    await checkApiEndpoint(provider, role);
    endpoints.push({ role, provider });
  }
  const supervisor = plan.needsSlm ? await startSlm(rt) : undefined;
  if (supervisor !== undefined) {
    endpoints.push({ role: "slm", provider: slmProvider(rt, supervisor) });
  }
  const llm = new ResilientLlm({
    endpoints,
    retry: cfg.llm.retry,
    breaker: cfg.llm.breaker,
    probe: cfg.llm.probe,
    status: rt.status,
    logger: rt.logger,
  });
  llm.start();
  rt.stack.add("llm", () => llm.stop());
  if (supervisor !== undefined) {
    mirrorSlmStatus(rt.status, supervisor);
  }
  return { llm, slm: supervisor, plan };
}

/**
 * Builds the OpenAI-compatible provider for a configured API endpoint.
 *
 * @param rt runtime with the live configuration
 * @param role `primary` or `secondary`
 * @returns the provider
 */
function apiProvider(rt: Runtime, role: "primary" | "secondary"): OpenAiCompatibleProvider {
  const endpoint = role === "primary" ? rt.config.llm.primary : rt.config.llm.secondary;
  if (endpoint === undefined) {
    throw new StartupError(
      "llm",
      `LLM_${role.toUpperCase()}_BASE_URL`,
      "endpoint is not configured",
    );
  }
  return new OpenAiCompatibleProvider({
    id: role,
    baseUrl: endpoint.baseUrl,
    model: endpoint.model,
    apiKey: endpoint.apiKey,
    requestTimeoutMs: rt.config.llm.requestTimeoutMs,
  });
}

/**
 * Checks one API endpoint once at startup.
 *
 * @param provider the endpoint
 * @param role `primary` or `secondary`, used to name the setting in the error
 * @throws StartupError when the endpoint does not answer its health check
 */
async function checkApiEndpoint(
  provider: OpenAiCompatibleProvider,
  role: "primary" | "secondary",
): Promise<void> {
  const setting = role === "primary" ? "LLM_API_BASE_URL" : "LLM_SECONDARY_BASE_URL";
  try {
    await provider.health();
  } catch (cause) {
    throw new StartupError("llm", setting, cause);
  }
}

/**
 * Starts the local model supervisor. It registers its own stop before starting, so a failed
 * start is still cleaned up by the caller's teardown.
 *
 * @param rt runtime
 * @returns the started supervisor
 * @throws StartupError with port `llm` when the model does not become healthy
 */
async function startSlm(rt: Runtime): Promise<SlmSupervisor> {
  const cfg = rt.config.llm.slm;
  const supervisor = new SlmSupervisor({
    binaryPath: cfg.binaryPath,
    modelPath: cfg.modelPath,
    port: cfg.port,
    contextSize: cfg.contextSize,
    threads: cfg.threads,
    startupTimeoutMs: SLM_STARTUP_TIMEOUT_MS,
    healthIntervalMs: SLM_HEALTH_INTERVAL_MS,
    restart: SLM_RESTART,
    logger: rt.logger.child({ component: "slm" }),
  });
  rt.stack.add("slm", () => supervisor.stop());
  await supervisor.start();
  return supervisor;
}

/**
 * Builds the provider that talks to the local model's OpenAI-compatible endpoint.
 *
 * @param rt runtime
 * @param supervisor the started supervisor
 * @returns the provider
 */
function slmProvider(rt: Runtime, supervisor: SlmSupervisor): OpenAiCompatibleProvider {
  return new OpenAiCompatibleProvider({
    id: "slm",
    baseUrl: supervisor.baseUrl,
    model: basename(rt.config.llm.slm.modelPath),
    requestTimeoutMs: rt.config.llm.requestTimeoutMs,
  });
}

/**
 * Keeps `llm.details.slm` current: the supervisor state and restart count. The failover layer
 * rewrites `llm` details on every change, so the entry is re-added whenever it goes missing.
 *
 * @param status the status registry
 * @param supervisor the local model supervisor
 */
function mirrorSlmStatus(status: StatusRegistry, supervisor: SlmSupervisor): void {
  const write = (): void => {
    const current = status.get("llm");
    if (current === undefined) {
      return;
    }
    const slm: { state: SlmState; restarts: number } = {
      state: supervisor.state(),
      restarts: supervisor.restarts(),
    };
    if (!isDeepStrictEqual(current.details?.slm, slm)) {
      status.update("llm", { details: { ...current.details, slm } });
    }
  };
  supervisor.onStateChange(write);
  status.onChange((name) => {
    if (name === "llm") {
      write();
    }
  });
  write();
}
