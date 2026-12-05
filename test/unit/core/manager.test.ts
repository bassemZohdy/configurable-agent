import { describe, expect, it } from "vitest";
import { type LlmPlanInput, resolveLlmPlan } from "../../../src/core/manager.js";
import { StartupError } from "../../../src/core/resilience.js";

const PRIMARY = { model: "gpt-x" };
const SECONDARY = { model: "gpt-y" };
const SLM_OK = { available: true, missing: [] };
const SLM_MISSING = {
  available: false,
  missing: ["binary not found: /usr/local/bin/llama-server"],
};

/** Builds an LLM section with only the fields the planner reads. */
function llm(mode: LlmPlanInput["mode"], extra: Partial<LlmPlanInput> = {}): LlmPlanInput {
  return { mode, ...extra };
}

/** Asserts the call throws a StartupError for the llm port and returns it. */
function startupError(fn: () => unknown): StartupError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).port).toBe("llm");
    return error as StartupError;
  }
  throw new Error("expected StartupError");
}

describe("resolveLlmPlan mode api", () => {
  it("uses the primary only when no secondary and no slm", () => {
    const plan = resolveLlmPlan({ llm: llm("api", { primary: PRIMARY }) }, SLM_MISSING);
    expect(plan).toEqual({ endpoints: ["primary"], desired: "api", needsSlm: false });
  });

  it("chains primary, secondary and slm last when the slm is available", () => {
    const plan = resolveLlmPlan(
      { llm: llm("api", { primary: PRIMARY, secondary: SECONDARY }) },
      SLM_OK,
    );
    expect(plan.endpoints).toEqual(["primary", "secondary", "slm"]);
    expect(plan.needsSlm).toBe(true);
  });

  it("omits the slm when it is not available, without failing", () => {
    const plan = resolveLlmPlan(
      { llm: llm("api", { primary: PRIMARY, secondary: SECONDARY }) },
      SLM_MISSING,
    );
    expect(plan.endpoints).toEqual(["primary", "secondary"]);
    expect(plan.needsSlm).toBe(false);
  });

  it("throws when no primary is configured", () => {
    const error = startupError(() => resolveLlmPlan({ llm: llm("api") }, SLM_OK));
    expect(error.setting).toMatch(/LLM_API_BASE_URL/);
  });
});

describe("resolveLlmPlan mode slm", () => {
  it("uses the slm only", () => {
    const plan = resolveLlmPlan({ llm: llm("slm", { primary: PRIMARY }) }, SLM_OK);
    expect(plan).toEqual({ endpoints: ["slm"], desired: "slm", needsSlm: true });
  });

  it("throws and lists what is missing when the slm is unavailable", () => {
    const error = startupError(() => resolveLlmPlan({ llm: llm("slm") }, SLM_MISSING));
    expect(error.message).toContain("binary not found");
    expect(error.message).toMatch(/slm image flavor/);
    expect(error.setting).toBe("llm.mode=slm");
  });
});

describe("resolveLlmPlan mode auto", () => {
  it("behaves like api when a primary is configured", () => {
    const plan = resolveLlmPlan(
      { llm: llm("auto", { primary: PRIMARY, secondary: SECONDARY }) },
      SLM_OK,
    );
    expect(plan).toEqual({
      endpoints: ["primary", "secondary", "slm"],
      desired: "auto:api",
      needsSlm: true,
    });
  });

  it("uses the slm when no primary is configured and the slm is available", () => {
    const plan = resolveLlmPlan({ llm: llm("auto") }, SLM_OK);
    expect(plan).toEqual({ endpoints: ["slm"], desired: "auto:slm", needsSlm: true });
  });

  it("throws with guidance when neither an API nor the slm is available", () => {
    const error = startupError(() => resolveLlmPlan({ llm: llm("auto") }, SLM_MISSING));
    expect(error.message).toMatch(/LLM_API_BASE_URL/);
    expect(error.message).toMatch(/LLM_MODEL/);
    expect(error.message).toMatch(/slm/);
  });
});
