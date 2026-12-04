import { describe, expect, it } from "vitest";
import {
  describeVectors,
  resolveVectorTarget,
  schemeKind,
} from "../../../src/adapters/vectors/index.js";
import { type Config, ConfigSchema } from "../../../src/config/schema.js";

/** Builds a validated configuration with the given state and vectors sections. */
function configWith(extra: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({ auth: { disabled: true }, ...extra });
}

describe("schemeKind", () => {
  it.each([
    ["file:/data/vectors.db", "libsql"],
    ["libsql://db.example.com", "libsql"],
    ["postgres://u:p@h/db", "pgvector"],
    ["postgresql://u:p@h/db", "pgvector"],
  ])("maps %s to %s", (url, kind) => {
    expect(schemeKind(url)).toBe(kind);
  });

  it("refuses a scheme it does not know", () => {
    expect(() => schemeKind("mysql://h/db")).toThrow(/unsupported vector URL scheme/);
  });
});

describe("resolveVectorTarget", () => {
  it("uses vectors.url when it is set, choosing the backend from its scheme", () => {
    const target = resolveVectorTarget(
      configWith({
        vectors: { url: "postgres://u:p@vec.example.com/v" },
        state: { dataDir: "/data" },
      }),
    );
    expect(target).toEqual({
      kind: "pgvector",
      url: "postgres://u:p@vec.example.com/v",
      source: "vectors.url",
    });
  });

  it("shares the state database when state.databaseUrl is Postgres", () => {
    const target = resolveVectorTarget(
      configWith({ state: { databaseUrl: "postgresql://u:p@db/agent" } }),
    );
    expect(target).toEqual({
      kind: "pgvector",
      url: "postgresql://u:p@db/agent",
      source: "state.databaseUrl",
    });
  });

  it("uses a separate libSQL file in the data directory by default", () => {
    const target = resolveVectorTarget(configWith({ state: { dataDir: "/var/lib/agent" } }));
    expect(target).toEqual({
      kind: "libsql",
      url: "file:/var/lib/agent/vectors.db",
      source: "default",
    });
  });

  it("prefers vectors.url over state.databaseUrl", () => {
    const target = resolveVectorTarget(
      configWith({
        vectors: { url: "file:/tmp/v.db" },
        state: { databaseUrl: "postgres://u:p@db/agent" },
      }),
    );
    expect(target.kind).toBe("libsql");
    expect(target.source).toBe("vectors.url");
  });
});

describe("describeVectors", () => {
  it("names the backend and target without credentials", () => {
    const described = describeVectors(
      configWith({ state: { databaseUrl: "postgres://agent:s3cret@db.example.com/agent" } }),
    );
    expect(described.desired).toBe(
      "pgvector postgres://***@db.example.com/agent (state.databaseUrl)",
    );
    expect(described.active).toBe(described.desired);
    expect(JSON.stringify(described)).not.toContain("s3cret");
  });

  it("describes the default libSQL file", () => {
    const described = describeVectors(configWith({ state: { dataDir: "/data" } }));
    expect(described.desired).toBe("libsql file:/data/vectors.db (default)");
  });
});
