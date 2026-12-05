import { describe, expect, it } from "vitest";
import { formatResolvedConfig, loadConfig, redactConfig } from "../../../src/config/index.js";
import { maskUrl } from "../../../src/config/redact.js";
import { maskUrlsInText } from "../../../src/core/mask.js";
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
      LLM_API_BASE_URL: "https://llm.test/v1",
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
    const { config } = fixture();
    // The schema rejects userinfo in llm baseUrls, so plant it on the resolved object.
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "https://user:basic-pass@llm.test/v1";
    const redacted = redactConfig(config);
    expect(redacted.llm.primary?.baseUrl).toBe("https://***@llm.test/v1");
    expect(redacted.vectors?.url).toBe("postgresql://***@vec.test/v");
    expect(redacted.telemetry.otlpEndpoint).toBe("https://otel.test:4318");
  });

  it("returns a deep copy and leaves the input untouched", () => {
    const { config } = fixture();
    redactConfig(config);
    expect(config.auth.token).toBe(SECRETS.token);
    expect(config.llm.primary?.baseUrl).toBe("https://llm.test/v1");
    expect(config.auth.token).toBe(SECRETS.token);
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

describe("maskUrl", () => {
  it("masks a password that contains @, / and : and keeps host, port and path", () => {
    expect(maskUrl("https://user:p%40ss%2Fw:rd@host.test:8443/v1/x")).toBe(
      "https://***@host.test:8443/v1/x",
    );
  });

  it("masks a raw, unencoded @ and : inside the password", () => {
    expect(maskUrl("https://user:pa@ss:w@host.test/path")).toBe("https://***@host.test/path");
  });

  it("fails closed when a raw / leaves an @ in the remainder of the URL", () => {
    expect(maskUrl("postgres://u:p@ss/w:rd@db:5432/agent")).toBe("postgres://***");
    expect(maskUrl("https://u:p@ss/w@x")).toBe("https://***");
  });

  it("keeps a normal URL with credentials readable", () => {
    expect(maskUrl("https://u:tok@h/x")).toBe("https://***@h/x");
  });

  it("fails closed on the same raw-slash input embedded in free text", () => {
    expect(maskUrlsInText("connect postgres://u:p@ss/w:rd@db:5432/agent now")).toBe(
      "connect postgres://*** now",
    );
  });

  it("fails closed on a raw / in the password, which the parser reads as a bad port", () => {
    expect(maskUrl("https://user:pa/ss@host.test/path")).toBe("***");
  });

  it("masks a username without a password", () => {
    expect(maskUrl("https://ghp_TOKEN@github.com/org/repo.git")).toBe(
      "https://***@github.com/org/repo.git",
    );
  });

  it("masks the value of query parameters whose names look secret", () => {
    const masked = maskUrl("libsql://host?authToken=abc");
    expect(masked).not.toContain("abc");
    expect(masked).toBe("libsql://host?authToken=***");
  });

  it("masks api_key, password, secret and X-Amz-Signature query values", () => {
    const masked = maskUrl(
      "https://s3.test/o?api_key=k1&password=p1&client_secret=s1&X-Amz-Signature=sig1&sig=s2&page=3",
    );
    for (const secret of ["k1", "p1", "s1", "sig1", "s2"]) {
      expect(masked).not.toContain(`=${secret}`);
    }
    expect(masked).toContain("page=3");
  });

  it("keeps URLs without credentials or secret parameters unchanged", () => {
    expect(maskUrl("https://otel.test:4318")).toBe("https://otel.test:4318");
    expect(maskUrl("https://host.test/v1?page=2")).toBe("https://host.test/v1?page=2");
  });

  it("returns *** for an unparsable value that contains @", () => {
    expect(maskUrl("not a url user:pw@host")).toBe("***");
    expect(maskUrl("::bad://user:pw@host")).toBe("***");
  });

  it("returns *** for an unparsable value that contains ://", () => {
    expect(maskUrl("https://[broken")).toBe("***");
  });

  it("leaves file: URLs and plain paths unchanged", () => {
    expect(maskUrl("file:/data/agent.db")).toBe("file:/data/agent.db");
    expect(maskUrl("/data/agent.db")).toBe("/data/agent.db");
    expect(maskUrl("./relative/path.db")).toBe("./relative/path.db");
  });
});

describe("redactConfig URL coverage", () => {
  it("never prints credentials embedded in a skill registry URL", () => {
    const { config } = loadConfig({
      argv: ["--config", "/c.json"],
      env: { AUTH_DISABLED: "true" },
      readFile: fakeReadFile({
        "/c.json": JSON.stringify({
          schemaVersion: 1,
          skills: {
            registries: [
              {
                id: "org",
                url: "https://user:ghp_REGSECRET123@github.com/org/repo.git",
                ref: "main",
              },
            ],
          },
        }),
      }),
    });
    const output = formatResolvedConfig(config);
    expect(output).not.toContain("ghp_REGSECRET123");
    expect(output).not.toContain("user:");
    expect(output).toContain("https://***@github.com/org/repo.git");
  });

  it("masks every URL-typed string leaf, including fields added later", () => {
    const { config } = fixture();
    const planted = "PLANTED-cred-7781";
    const withCreds = (url: string) => url.replace("https://", `https://u:${planted}@`);
    const mutable = config as unknown as Record<string, unknown>;
    const { primary, secondary } = config.llm;
    const embeddingApi = config.embeddings?.api;
    if (primary === undefined || secondary === undefined) {
      throw new Error("fixture is missing an endpoint");
    }
    mutable.extraEndpoint = { callback: withCreds("https://cb.test/hook") };
    mutable.extraList = [`postgres://p:${planted}@x.test/db`];
    primary.baseUrl = withCreds("https://llm.test/v1");
    secondary.baseUrl = withCreds("https://sec.test/v1");
    if (embeddingApi !== undefined) {
      embeddingApi.baseUrl = withCreds("https://emb.test/v1");
    }
    config.vectors = { url: withCreds("https://vec.test/v") };
    config.telemetry.otlpEndpoint = withCreds("https://otel.test:4318");
    config.rag.sources.push({ id: "web", type: "url", url: withCreds("https://docs.test/a") });
    config.skills.registries.push({
      id: "gh",
      url: withCreds("https://git.test/o/r.git"),
      ref: "main",
    });
    config.tools.mcp.push({
      id: "remote",
      url: withCreds("https://mcp.test/sse"),
      timeoutMs: 30000,
      breaker: { failureThreshold: 3, openMs: 30000 },
    });
    const output = formatResolvedConfig(config);
    expect(output).not.toContain(planted);
    expect(output).toContain("https://***@mcp.test/sse");
    expect(output).toContain("https://***@git.test/o/r.git");
  });

  it("masks scp-like git remotes that carry userinfo", () => {
    const { config } = fixture();
    const mutable = config as unknown as Record<string, unknown>;
    mutable.remote = "tok-SCP-9912@github.com:org/repo.git";
    const output = formatResolvedConfig(config);
    expect(output).not.toContain("tok-SCP-9912");
    expect(output).toContain("***@github.com:org/repo.git");
  });
});

describe("tokenisation of credentialed URLs", () => {
  it("masks a URL leaf whose password contains a space, leaving no tail", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "postgres://u:pa ss@host/db";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("postgres://***");
  });

  it("masks a URL leaf whose password contains a double quote", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = 'https://u:p"x@host/';
    const out = redactConfig(config).llm.primary?.baseUrl ?? "";
    expect(out).toBe("https://***@host/");
    expect(out).not.toMatch(/x@|ss@/);
  });

  it("fails closed for a spaced password embedded in free text", () => {
    expect(maskUrlsInText("connect postgres://u:pa ss@host/db now")).toBe(
      "connect postgres://*** now",
    );
  });

  it("keeps ordinary URLs readable and masks only the credentialed one", () => {
    expect(
      maskUrlsInText("See https://docs.example.com/guide and https://u:tok@h/x for help"),
    ).toBe("See https://docs.example.com/guide and https://***@h/x for help");
  });

  it("masks a URL followed later on its line by an email, which is over-masking by design", () => {
    expect(maskUrlsInText("See https://docs.example.com/guide and email bob@x.com")).toBe(
      "See https://***",
    );
  });

  it("leaves a normal URL readable when no @ follows it on its line", () => {
    expect(maskUrlsInText("See https://docs.example.com/guide\nmail bob@x.com")).toBe(
      "See https://docs.example.com/guide\nmail bob@x.com",
    );
  });

  it("masks a normal credentialed URL with nothing suspicious after it", () => {
    expect(maskUrlsInText("open https://u:tok@h/x now")).toBe("open https://***@h/x now");
  });

  it("masks a second @ hidden after a parsable URL token", () => {
    expect(maskUrlsInText("try https://host:8080 pass@word@real/db now")).toBe(
      "try https://*** now",
    );
  });

  it("masks a password split by a space when the password contains a second @", () => {
    expect(maskUrlsInText("connect postgres://u:pa ss@x@host/db now")).toBe(
      "connect postgres://*** now",
    );
  });

  it("masks a redis password split by a space", () => {
    expect(maskUrlsInText("start redis://user:p w@h:6379 ok")).toBe("start redis://*** ok");
  });

  it("masks a URL then a credentialed URL when they are separated by prose", () => {
    expect(maskUrlsInText("https://a.example then https://u:tok@h/x")).toBe(
      "https://a.example then https://***@h/x",
    );
  });

  it("masks a credentialed URL that follows a plain one with no space issue", () => {
    expect(maskUrlsInText("https://docs.example.com/guide postgres://u:p@db/x")).toBe(
      "https://docs.example.com/guide postgres://***@db/x",
    );
  });

  it("hides a scheme leaf whose password contains a newline", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "postgres://u:pa\nss@host/db";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("postgres://***");
  });

  it("hides a scheme leaf whose password contains a tab", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "postgres://u:pa\tss@host/db";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("postgres://***");
  });

  it("hides a scheme leaf that carries CRLF and a trailing @ host", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "https://u:p@h/x\r\n@evil";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("https://***");
  });

  it("hides a scheme leaf that contains a control character", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "https://a\u0001b";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("https://***");
  });

  it("keeps per-line masking for a leaf that does not start with a scheme", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "agent instructions: see https://u:tok@h/x";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe(
      "agent instructions: see https://***@h/x",
    );
  });

  it("masks config leaves that carry a second @ after a split password", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "postgres://u:pa ss@x@host/db";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("postgres://***");
  });

  it("masks config leaves with a space after a parsable URL", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "https://host:8080 pass@word@real/db";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("https://***");
  });

  it("masks a config leaf with a space-split redis password", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "redis://user:p w@h:6379";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("redis://***");
  });

  it("masks every URL in a config leaf that mixes plain and credentialed URLs", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "https://a.example then https://u:tok@h/x";
    const out = redactConfig(config).llm.primary?.baseUrl ?? "";
    expect(out).toBe("https://***");
    expect(out).not.toMatch(/tok/);
  });

  it("masks a config leaf where a plain URL is followed by a credentialed one", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "https://docs.example.com/guide postgres://u:p@db/x";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("https://***");
  });

  it("masks a config leaf that is prose with an email after a URL", () => {
    const { config } = fixture();
    if (config.llm.primary === undefined) {
      throw new Error("fixture has no primary endpoint");
    }
    config.llm.primary.baseUrl = "see https://x.com or mail bob@x.com";
    expect(redactConfig(config).llm.primary?.baseUrl).toBe("see https://***");
  });
});
