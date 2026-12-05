import { describe, expect, it } from "vitest";
import { describeState, selectStateKind } from "../../../src/adapters/state/index.js";
import { ConfigSchema } from "../../../src/config/schema.js";

/** Builds a validated config with the given state section. */
function configWith(state: { databaseUrl?: string; dataDir?: string }) {
  return ConfigSchema.parse({
    auth: { disabled: true },
    state: { dataDir: "/tmp/unused", ...state },
  });
}

describe("selectStateKind", () => {
  it("chooses libSQL when DATABASE_URL is not set", () => {
    expect(selectStateKind(configWith({}).state)).toBe("libsql");
  });

  it("chooses Postgres when databaseUrl is set", () => {
    const cfg = configWith({ databaseUrl: "postgres://user:pw@db:5432/app" });
    expect(selectStateKind(cfg.state)).toBe("postgres");
  });
});

describe("describeState", () => {
  it("reports the desired backend and defaults active to it", () => {
    expect(describeState(configWith({}))).toEqual({ desired: "libsql", active: "libsql" });
  });

  it("reports the backend that is actually serving when given a store", () => {
    const cfg = configWith({ databaseUrl: "postgres://user:pw@db:5432/app" });
    expect(describeState(cfg, { kind: "libsql" })).toEqual({
      desired: "postgres",
      active: "libsql",
    });
  });
});
