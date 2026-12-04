/**
 * Pure resolution rules for the LLM endpoints and the local model. No I/O happens here: the
 * caller probes the files and passes the result in, so the whole matrix is unit-testable.
 */
import { StartupError } from "./resilience.js";

/** Endpoint roles in failover order. */
export type PlanEndpoint = "primary" | "secondary" | "slm";

/** The LLM settings the planner reads. Credentials and URLs are not needed. */
export interface LlmPlanInput {
  /** Configured mode: `api`, `slm` or `auto`. */
  mode: "api" | "slm" | "auto";
  /** Primary API endpoint, when configured. */
  primary?: { model: string };
  /** Secondary API endpoint, when configured. */
  secondary?: { model: string };
}

/** Result of probing the local model files. */
export interface SlmAvailability {
  /** True when the binary and the model file are usable. */
  available: boolean;
  /** One entry per failing check. */
  missing: string[];
}

/** The endpoints to build and what the mode asks for. */
export interface LlmPlan {
  /** Endpoints in failover order. */
  endpoints: PlanEndpoint[];
  /** The configured choice, for the status `desired` field (for example `auto:api`). */
  desired: string;
  /** True when the local model must be started. */
  needsSlm: boolean;
}

/**
 * Decides which LLM endpoints to build for the configured mode.
 *
 * - `api`: primary, then secondary when set, then the slm when it is available.
 * - `slm`: the slm only; fails when it is unavailable.
 * - `auto`: like `api` when a primary is set, otherwise the slm; fails when neither is possible.
 *
 * @param config the `llm` section of the resolved configuration
 * @param slm the probe result for the local model files
 * @returns the endpoints in failover order and the desired label
 * @throws StartupError with port `llm` when the mode cannot be satisfied
 */
export function resolveLlmPlan(config: { llm: LlmPlanInput }, slm: SlmAvailability): LlmPlan {
  const llm = config.llm;
  if (llm.mode === "slm") {
    return requireSlm(slm, "llm.mode=slm");
  }
  if (llm.mode === "api") {
    return apiPlan(llm, slm, "api", "LLM_API_BASE_URL");
  }
  if (llm.primary !== undefined) {
    return apiPlan(llm, slm, "auto:api", "LLM_API_BASE_URL");
  }
  if (slm.available) {
    return { endpoints: ["slm"], desired: "auto:slm", needsSlm: true };
  }
  throw new StartupError(
    "llm",
    "LLM_API_BASE_URL",
    "no API is configured and the local model is not available; set LLM_API_BASE_URL and LLM_MODEL, or use the slm image flavor",
  );
}

/**
 * Builds the plan for an API-backed mode.
 *
 * @param llm the LLM settings; the primary must be set
 * @param slm the local model probe
 * @param desired the label to report
 * @param setting the setting named in the error when the primary is missing
 * @returns the plan with the slm appended when it is available
 * @throws StartupError when no primary is configured
 */
function apiPlan(
  llm: LlmPlanInput,
  slm: SlmAvailability,
  desired: string,
  setting: string,
): LlmPlan {
  if (llm.primary === undefined) {
    throw new StartupError("llm", setting, "no primary API endpoint is configured");
  }
  const endpoints: PlanEndpoint[] = ["primary"];
  if (llm.secondary !== undefined) {
    endpoints.push("secondary");
  }
  if (slm.available) {
    endpoints.push("slm");
  }
  return { endpoints, desired, needsSlm: slm.available };
}

/**
 * Requires the local model for the `slm` mode.
 *
 * @param slm the local model probe
 * @param setting the setting named in the error
 * @returns the slm-only plan
 * @throws StartupError listing what is missing
 */
function requireSlm(slm: SlmAvailability, setting: string): LlmPlan {
  if (!slm.available) {
    throw new StartupError(
      "llm",
      setting,
      `the local model is not available (${slm.missing.join("; ")}); the slm image flavor provides it`,
    );
  }
  return { endpoints: ["slm"], desired: "slm", needsSlm: true };
}
