import { describe, expect, it } from "vitest";
import {
  ConfigError,
  ConfigSchema,
  configJsonSchema,
  diffConfig,
  LIVE_RELOADABLE_KEYS,
  loadConfig,
  requireLlmPrimary,
} from "../../../src/config/index.js";
import { fakeReadFile } from "./helpers.js";

const PRIMARY = { baseUrl: "https://p.test/v1", model: "m" };
const minimal = { schemaVersion: 1, auth: { disabled: true }, llm: { primary: PRIMARY } };

describe("ConfigSchema defaults", () => {
  it("applies every documented default when only auth is given", () => {
    const parsed = ConfigSchema.parse(minimal);
    expect(parsed.server.port).toBe(8080);
    expect(parsed.agent.name).toBe("agent");
    expect(parsed.agent.instructions.length).toBeGreaterThan(0);
    expect(parsed.llm.primary).toEqual(PRIMARY);
    expect(parsed.llm.secondary).toBeUndefined();
    expect(parsed.llm.retry).toEqual({ maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 4000 });
    expect(parsed.llm.breaker).toEqual({ failureThreshold: 5, openMs: 30000 });
    expect(parsed.llm.probe).toEqual({ intervalMs: 15000, healthyThreshold: 2 });
    expect(parsed.llm.requestTimeoutMs).toBe(60000);
    expect(parsed.embeddings).toEqual({ local: { cacheDir: "/opt/fastembed" } });
    expect(parsed.state).toEqual({ dataDir: "/data" });
    expect(parsed.vectors).toBeUndefined();
    expect(parsed.rag).toEqual({
      sources: [],
      chunking: { size: 1000, overlap: 150 },
      ingest: { intervalMs: 300000, maxAttempts: 3, retryBaseDelayMs: 1000 },
      topK: 5,
    });
    expect(parsed.skills).toEqual({
      dirs: ["/skills"],
      registries: [],
      scripts: { allow: [], timeoutMs: 30000 },
    });
    expect(parsed.tools).toEqual({ mcp: [] });
    expect(parsed.telemetry).toEqual({ serviceName: "configurable-agent", logLevel: "info" });
    expect(parsed.mcpServer).toEqual({ enabled: false });
    expect(parsed.limits).toEqual({
      maxRequestBytes: 1048576,
      requestTimeoutMs: 120000,
      maxConcurrentRuns: 8,
      shutdownGraceMs: 20000,
    });
  });

  it("defaults schemaVersion to 1 when absent", () => {
    expect(ConfigSchema.parse({ auth: { disabled: true } }).schemaVersion).toBe(1);
  });

  it("rejects any other schemaVersion and names the supported one", () => {
    const result = ConfigSchema.safeParse({ ...minimal, schemaVersion: 2 });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("schemaVersion 1");
  });
});

describe("agent.maxSteps", () => {
  it("defaults to 8", () => {
    expect(ConfigSchema.parse(minimal).agent.maxSteps).toBe(8);
  });

  it("accepts the bounds 1 and 50", () => {
    for (const maxSteps of [1, 50]) {
      expect(ConfigSchema.parse({ ...minimal, agent: { maxSteps } }).agent.maxSteps).toBe(maxSteps);
    }
  });

  it("rejects 0, 51, fractions and non-numbers", () => {
    for (const maxSteps of [0, 51, 2.5, "8"]) {
      expect(ConfigSchema.safeParse({ ...minimal, agent: { maxSteps } }).success).toBe(false);
    }
  });

  it("is structural, so changing it needs a restart", () => {
    const base = ConfigSchema.parse(minimal);
    const next = ConfigSchema.parse({ ...minimal, agent: { maxSteps: 12 } });
    expect(diffConfig(base, next)).toEqual({
      changed: ["agent.maxSteps"],
      structural: ["agent.maxSteps"],
    });
  });
});

describe("ConfigSchema strictness and value checks", () => {
  it("rejects unknown keys at any depth", () => {
    expect(ConfigSchema.safeParse({ ...minimal, surprise: true }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...minimal, server: { port: 8080, host: "x" } }).success).toBe(
      false,
    );
  });

  it("rejects ports outside 1..65535 and non-integers", () => {
    expect(ConfigSchema.safeParse({ ...minimal, server: { port: 70000 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...minimal, server: { port: 80.5 } }).success).toBe(false);
  });

  it("rejects a malformed endpoint URL", () => {
    const result = ConfigSchema.safeParse({
      ...minimal,
      embeddings: { api: { baseUrl: "not a url", model: "m" } },
    });
    expect(result.success).toBe(false);
  });

  it("accepts a configuration without an LLM endpoint; starting the service rejects it", () => {
    const parsed = ConfigSchema.parse({ schemaVersion: 1, auth: { disabled: true } });
    expect(parsed.llm.primary).toBeUndefined();
    expect(() => requireLlmPrimary(parsed)).toThrow(ConfigError);
    expect(() => requireLlmPrimary(parsed)).toThrow(/llm\.primary.*LLM_API_BASE_URL/);
  });

  it("requireLlmPrimary passes when the primary endpoint is set", () => {
    expect(() => requireLlmPrimary(ConfigSchema.parse(minimal))).not.toThrow();
  });

  it("rejects the removed llm.mode key", () => {
    const result = ConfigSchema.safeParse({ ...minimal, llm: { ...minimal.llm, mode: "api" } });
    expect(result.success).toBe(false);
  });

  it("rejects an unknown telemetry log level", () => {
    expect(ConfigSchema.safeParse({ ...minimal, telemetry: { logLevel: "trace" } }).success).toBe(
      false,
    );
  });

  it("requires exactly one of command or url for an MCP server", () => {
    const both = {
      ...minimal,
      tools: { mcp: [{ id: "a", command: "x", url: "https://e.test/mcp" }] },
    };
    const neither = { ...minimal, tools: { mcp: [{ id: "a" }] } };
    expect(ConfigSchema.safeParse(both).success).toBe(false);
    expect(ConfigSchema.safeParse(neither).success).toBe(false);
  });

  it("rejects an empty secret and accepts a non-empty one in the resolved schema", () => {
    expect(ConfigSchema.safeParse({ ...minimal, auth: { token: "" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ...minimal, auth: { token: "abc" } }).success).toBe(true);
  });
});

describe("endpoint baseUrl credentials", () => {
  const withUrl = (baseUrl: string) => ({
    ...minimal,
    llm: { primary: { baseUrl, model: "m", apiKey: "k" } },
  });

  it("rejects userinfo in llm.primary.baseUrl and names apiKey as the fix", () => {
    const result = ConfigSchema.safeParse(withUrl("https://user:CRED-LEAK-1@llm.test/v1"));
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues ?? [])).not.toContain("CRED-LEAK-1");
    expect(result.error?.issues.some((issue) => issue.message.includes("apiKey"))).toBe(true);
  });

  it("rejects userinfo in llm.secondary.baseUrl", () => {
    const result = ConfigSchema.safeParse({
      ...minimal,
      llm: {
        primary: { baseUrl: "https://a.test/v1", model: "m" },
        secondary: { baseUrl: "https://tok@b.test/v1", model: "m" },
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects userinfo in embeddings.api.baseUrl", () => {
    const result = ConfigSchema.safeParse({
      ...minimal,
      embeddings: { api: { baseUrl: "https://u:p@e.test/v1", model: "m" } },
    });
    expect(result.success).toBe(false);
  });

  it("accepts an endpoint URL without userinfo", () => {
    expect(ConfigSchema.safeParse(withUrl("https://llm.test/v1")).success).toBe(true);
  });
});

describe("loadConfig cross-field rules", () => {
  it("reports duplicate source ids in one error", () => {
    const file = JSON.stringify({
      ...minimal,
      rag: {
        sources: [
          { id: "docs", type: "folder", path: "/a" },
          { id: "docs", type: "url", url: "https://e.test/x" },
        ],
      },
    });
    expect(() =>
      loadConfig({
        argv: ["--config", "/c.json"],
        env: {},
        readFile: fakeReadFile({ "/c.json": file }),
      }),
    ).toThrow(/rag\.sources.*docs/);
  });

  it("reports duplicate skill registry ids", () => {
    const file = JSON.stringify({
      ...minimal,
      skills: {
        registries: [
          { id: "r", url: "https://e.test/a", ref: "main" },
          { id: "r", url: "https://e.test/b", ref: "main" },
        ],
      },
    });
    expect(() =>
      loadConfig({
        argv: ["--config", "/c.json"],
        env: {},
        readFile: fakeReadFile({ "/c.json": file }),
      }),
    ).toThrow(/skills\.registries.*\br\b/);
  });

  it("reports duplicate MCP ids", () => {
    const file = JSON.stringify({
      ...minimal,
      tools: {
        mcp: [
          { id: "fs", command: "a" },
          { id: "fs", url: "https://e.test/mcp" },
        ],
      },
    });
    expect(() =>
      loadConfig({
        argv: ["--config", "/c.json"],
        env: {},
        readFile: fakeReadFile({ "/c.json": file }),
      }),
    ).toThrow(/tools\.mcp.*fs/);
  });
});

describe("configJsonSchema", () => {
  it("returns a JSON Schema describing the file format", () => {
    const schema = configJsonSchema() as {
      $schema?: string;
      properties: Record<string, unknown>;
    };
    expect(schema.$schema).toContain("json-schema.org");
    expect(Object.keys(schema.properties)).toEqual(
      expect.arrayContaining(["schemaVersion", "server", "llm", "rag", "limits"]),
    );
  });
});

describe("diffConfig", () => {
  const base = () => ConfigSchema.parse({ schemaVersion: 1, auth: { token: "t" } });

  it("lists live-reloadable keys as non-structural", () => {
    expect(LIVE_RELOADABLE_KEYS).toEqual(
      expect.arrayContaining([
        "skills",
        "rag.sources",
        "rag.chunking",
        "rag.ingest",
        "rag.topK",
        "limits",
        "agent.instructions",
        "telemetry.logLevel",
      ]),
    );
  });

  it("reports no changes for identical configs", () => {
    expect(diffConfig(base(), base())).toEqual({ changed: [], structural: [] });
  });

  it("classifies live changes as changed but not structural", () => {
    const next = base();
    next.limits.maxConcurrentRuns = 2;
    next.rag.topK = 9;
    next.rag.sources.push({ id: "d", type: "folder", path: "/docs" });
    next.agent.instructions = "be brief";
    next.telemetry.logLevel = "debug";
    const diff = diffConfig(base(), next);
    expect(diff.changed).toEqual(
      expect.arrayContaining([
        "limits.maxConcurrentRuns",
        "rag.topK",
        "rag.sources",
        "agent.instructions",
        "telemetry.logLevel",
      ]),
    );
    expect(diff.structural).toEqual([]);
  });

  it("classifies everything else as structural", () => {
    const next = base();
    next.server.port = 9090;
    next.telemetry.serviceName = "other";
    next.llm.probe.intervalMs = 999;
    const diff = diffConfig(base(), next);
    expect(diff.structural).toEqual(
      expect.arrayContaining(["server.port", "telemetry.serviceName", "llm.probe.intervalMs"]),
    );
    expect(diff.structural).toHaveLength(3);
  });

  it("never reports secret values, only key paths", () => {
    const next = base();
    next.auth.token = "rotated-secret-value";
    const diff = diffConfig(base(), next);
    expect(diff.structural).toEqual(["auth.token"]);
    expect(JSON.stringify(diff)).not.toContain("rotated-secret-value");
  });
});
