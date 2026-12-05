/**
 * LLM capability: builds the OpenAI-compatible endpoints from configuration, checks each one
 * once at startup, and wraps them in the resilient failover layer (primary, then secondary).
 */
import { OpenAiCompatibleProvider } from "../adapters/llm/openai-compatible.js";
import { type LlmEndpoint, ResilientLlm } from "../adapters/llm/resilient.js";
import { StartupError } from "../core/resilience.js";
import type { Runtime } from "./runtime.js";

/** Result of building the LLM capability. */
export interface LlmComponents {
  /** Failover wrapper used by the agent. */
  llm: ResilientLlm;
}

/** Role of an endpoint that is configured in `llm.primary` or `llm.secondary`. */
type ApiRole = "primary" | "secondary";

/**
 * Builds and starts the LLM capability.
 *
 * @param rt runtime; the `llm` status is written by the failover layer
 * @returns the started failover layer
 * @throws StartupError with port `llm` when an endpoint is missing or does not answer its health check
 */
export async function buildLlm(rt: Runtime): Promise<LlmComponents> {
  const endpoints: LlmEndpoint[] = [];
  for (const role of ["primary", "secondary"] as const) {
    if (role === "secondary" && rt.config.llm.secondary === undefined) {
      continue;
    }
    const provider = apiProvider(rt, role);
    await checkApiEndpoint(provider, role);
    endpoints.push({ role, provider });
  }
  const cfg = rt.config.llm;
  const llm = new ResilientLlm({
    endpoints,
    retry: cfg.retry,
    breaker: cfg.breaker,
    probe: cfg.probe,
    status: rt.status,
    logger: rt.logger,
  });
  llm.start();
  rt.stack.add("llm", () => llm.stop());
  return { llm };
}

/**
 * Builds the OpenAI-compatible provider for a configured API endpoint.
 *
 * @param rt runtime with the live configuration
 * @param role `primary` or `secondary`
 * @returns the provider
 * @throws StartupError when the endpoint is not configured
 */
function apiProvider(rt: Runtime, role: ApiRole): OpenAiCompatibleProvider {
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
async function checkApiEndpoint(provider: OpenAiCompatibleProvider, role: ApiRole): Promise<void> {
  const setting = role === "primary" ? "LLM_API_BASE_URL" : "LLM_SECONDARY_BASE_URL";
  try {
    await provider.health();
  } catch (cause) {
    throw new StartupError("llm", setting, cause);
  }
}
