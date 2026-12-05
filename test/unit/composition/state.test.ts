import { describe, expect, it, vi } from "vitest";
import { createRuntime } from "../../../src/composition/runtime.js";
import { buildState } from "../../../src/composition/state.js";
import { loadConfig } from "../../../src/config/index.js";
import { StartupError } from "../../../src/core/resilience.js";
import { recordingLogger } from "../../helpers/skill-fixtures.js";

const failing = vi.hoisted(() => ({ error: undefined as unknown }));

vi.mock("../../../src/adapters/state/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/adapters/state/index.js")>();
  return {
    ...actual,
    createStateStore: () => ({
      kind: "postgres",
      migrate: async () => {
        throw failing.error;
      },
      close: async () => undefined,
    }),
  };
});

/** Builds a runtime whose state store fails with the given error. */
function runtimeFailingWith(error: unknown) {
  failing.error = error;
  const config = loadConfig({
    argv: [],
    env: { AUTH_DISABLED: "true", DATABASE_URL: "postgres://u:p@db.test:5432/agent" },
  }).config;
  return createRuntime(config, recordingLogger().logger);
}

describe("buildState", () => {
  it("reports a store StartupError with one port and setting prefix", async () => {
    const rt = runtimeFailingWith(
      new StartupError("state", "DATABASE_URL", new Error("connect refused")),
    );
    const err = await buildState(rt).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as Error).message).toBe("state: DATABASE_URL: connect refused");
  });

  it("wraps a plain error with the configured setting", async () => {
    const rt = runtimeFailingWith(new Error("boom"));
    const err = await buildState(rt).catch((e: unknown) => e);
    expect((err as Error).message).toBe("state: DATABASE_URL: boom");
  });
});
