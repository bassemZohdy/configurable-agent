import { describe, expect, it } from "vitest";
import { formatResolvedConfig, loadConfig, redactConfig } from "../../../src/config/index.js";
import { fakeReadFile } from "./helpers.js";

const SECRETS = {
  token: "tok-SECRET-1",
  llmKey: "llm-SECRET-2",
  secondKey: "sec-SECRET-3",
  embedKey: "emb-SECRET-4",
  dbPassword: "db-SECRET-5",
  mcpValue: "mcp-SECRET-6",
};

/** Builds a full fixture where every secret position is populated. */
function fixture() {
  return loadConfig({
    argv: [],
    env: {
      AUTH_TOKEN: SECRETS.token,
      LLM_API_BASE_URL: "https://user:basic-pass@llm.test/v1",
      LLM_MODEL: "m",
      LLM_API_KEY: SECRETS.llmKey,
      LLM_SECONDARY_BASE_URL: "https://sec.test/v1",
      LLM_SECONDARY_MODEL: "m2",
      LLM_SECONDARY_API_KEY: SECRETS.secondKey,
      EMBEDDINGS_API_BASE_URL: "https://emb.test/v1",
      EMBEDDINGS_MODEL: "e",
      EMBEDDINGS_API_KEY: SECRETS.embedKey,
      DATABASE_URL: `postgres://app:${SECRETS.dbPassword}@db.test:5432/agent`,
      VECTOR_URL: "postgresql://vec:vec-pass-XYZ@vec.test/v",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.test:4318",
    },
    readFile: fakeReadFile({}),
  });
}

describe("redactConfig", () => {
  it("replaces every secret with ***", () => {
    const { config } = fixture();
    const redacted = redactConfig(config);
    expect(redacted.auth.token).toBe("***");
    expect(redacted.llm.primary?.apiKey).toBe("***");
    expect(redacted.llm.secondary?.apiKey).toBe("***");
    expect(redacted.embeddings?.api?.apiKey).toBe("***");
    expect(redacted.state.databaseUrl).toBe("***");
  });

  it("masks credentials inside URLs", () => {
    const redacted = redactConfig(fixture().config);
    expect(redacted.llm.primary?.baseUrl).toBe("https://***@llm.test/v1");
    expect(redacted.vectors?.url).toBe("postgresql://***@vec.test/v");
    expect(redacted.telemetry.otlpEndpoint).toBe("https://otel.test:4318");
  });

  it("returns a deep copy and leaves the input untouched", () => {
    const { config } = fixture();
    redactConfig(config);
    expect(config.auth.token).toBe(SECRETS.token);
    expect(config.llm.primary?.baseUrl).toBe("https://user:basic-pass@llm.test/v1");
  });

  it("masks MCP env values and keeps their names", () => {
    const { config } = loadConfig({
      argv: ["--config", "/c.json"],
      env: { AUTH_DISABLED: "true", MCP_VALUE: SECRETS.mcpValue },
      readFile: fakeReadFile({
        "/c.json": JSON.stringify({
          schemaVersion: 1,
          tools: { mcp: [{ id: "fs", command: "srv", env: { API_TOKEN: { env: "MCP_VALUE" } } }] },
        }),
      }),
    });
    const redacted = redactConfig(config);
    expect(redacted.tools.mcp[0]?.env).toEqual({ API_TOKEN: "***" });
  });
});

describe("formatResolvedConfig", () => {
  it("never prints a secret value used in the fixture", () => {
    const output = formatResolvedConfig(fixture().config);
    for (const value of Object.values(SECRETS)) {
      expect(output).not.toContain(value);
    }
    expect(output).not.toContain("basic-pass");
    expect(output).not.toContain("vec-pass-XYZ");
  });

  it("returns stable pretty JSON", () => {
    const { config } = fixture();
    const first = formatResolvedConfig(config);
    expect(first).toBe(formatResolvedConfig(config));
    expect(JSON.parse(first)).toEqual(redactConfig(config));
    expect(first).toContain("\n  ");
  });
});
