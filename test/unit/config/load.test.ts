import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../../src/config/index.js";
import { AUTH_OFF, fakeReadFile } from "./helpers.js";

const CFG = "/etc/agent/config.yaml";

/** Loads with auth disabled plus the given overrides; file map is optional. */
function load(
  argv: string[],
  env: Record<string, string> = {},
  files: Record<string, string> = {},
) {
  return loadConfig({ argv, env: { ...AUTH_OFF, ...env }, readFile: fakeReadFile(files) });
}

/** Asserts a load fails with a ConfigError whose message matches the pattern. */
function expectConfigError(fn: () => unknown, pattern: RegExp): ConfigError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigError);
  expect((caught as ConfigError).message).toMatch(pattern);
  return caught as ConfigError;
}

describe("loadConfig defaults", () => {
  it("returns pure defaults when only auth is disabled", () => {
    const { config, sources } = load([]);
    expect(config.server.port).toBe(8080);
    expect(config.auth).toEqual({ disabled: true });
    expect(config.llm.mode).toBe("auto");
    expect(sources["server.port"]).toBe("default");
  });

  it("accepts a token instead of disabling auth", () => {
    const { config } = loadConfig({ argv: [], env: { AUTH_TOKEN: "s3cret" } });
    expect(config.auth).toEqual({ disabled: false, token: "s3cret" });
  });

  it("binds DATA_DIR to state.dataDir", () => {
    const { config, sources } = load([], { DATA_DIR: "/srv/agent-data" });
    expect(config.state.dataDir).toBe("/srv/agent-data");
    expect(sources["state.dataDir"]).toBe("env");
  });

  it("treats empty-string env values as unset", () => {
    const { config } = load([], { PORT: "" });
    expect(config.server.port).toBe(8080);
  });
});

describe("auth rules", () => {
  it("requires a token or explicit disable", () => {
    expectConfigError(() => loadConfig({ argv: [], env: {} }), /AUTH_TOKEN.*AUTH_DISABLED=true/);
  });

  it("rejects a token together with auth disabled", () => {
    expectConfigError(
      () => loadConfig({ argv: [], env: { AUTH_TOKEN: "t", AUTH_DISABLED: "true" } }),
      /auth.*conflict|both/i,
    );
  });
});

describe("layering", () => {
  const file = JSON.stringify({
    schemaVersion: 1,
    auth: { disabled: true },
    server: { port: 9000 },
    telemetry: { logLevel: "debug" },
  });

  it("file overrides defaults", () => {
    const { config, sources } = load(["--config", CFG], {}, { [CFG]: file });
    expect(config.server.port).toBe(9000);
    expect(config.telemetry.logLevel).toBe("debug");
    expect(sources["server.port"]).toBe("file");
    expect(sources["telemetry.logLevel"]).toBe("file");
  });

  it("env overrides file", () => {
    const { config, sources } = load(["--config", CFG], { PORT: "9100" }, { [CFG]: file });
    expect(config.server.port).toBe(9100);
    expect(sources["server.port"]).toBe("env");
    expect(config.telemetry.logLevel).toBe("debug");
  });

  it("flags override env and file", () => {
    const { config, sources } = load(
      ["--config", CFG, "--port", "9200", "--log-level", "error", "--llm-mode", "slm"],
      { PORT: "9100", LLM_MODE: "api" },
      { [CFG]: file },
    );
    expect(config.server.port).toBe(9200);
    expect(config.telemetry.logLevel).toBe("error");
    expect(config.llm.mode).toBe("slm");
    expect(sources["server.port"]).toBe("flag");
    expect(sources["llm.mode"]).toBe("flag");
  });

  it("uses CONFIG_FILE when no --config flag is given, and the flag wins over it", () => {
    const other = JSON.stringify({
      schemaVersion: 1,
      auth: { disabled: true },
      server: { port: 7000 },
    });
    const viaEnv = load([], { CONFIG_FILE: CFG }, { [CFG]: file });
    expect(viaEnv.config.server.port).toBe(9000);
    const flagWins = load(
      ["--config", "/other.json"],
      { CONFIG_FILE: CFG },
      {
        [CFG]: file,
        "/other.json": other,
      },
    );
    expect(flagWins.config.server.port).toBe(7000);
  });

  it("merges list values from env by replacement", () => {
    const { config } = load([], { SKILLS_DIRS: "/a,/b:/c" });
    expect(config.skills.dirs).toEqual(["/a", "/b", "/c"]);
  });
});

describe("file formats", () => {
  const body = {
    schemaVersion: 1,
    auth: { disabled: true },
    server: { port: 8123 },
    agent: { name: "helper" },
  };

  it("parses YAML and JSON to the same config", () => {
    const yaml = load(
      ["--config", "/c.yaml"],
      {},
      {
        "/c.yaml":
          "schemaVersion: 1\nauth:\n  disabled: true\nserver:\n  port: 8123\nagent:\n  name: helper\n",
      },
    );
    const json = load(["--config", "/c.json"], {}, { "/c.json": JSON.stringify(body) });
    const yml = load(
      ["--config", "/c.yml"],
      {},
      {
        "/c.yml":
          "schemaVersion: 1\nauth: {disabled: true}\nserver: {port: 8123}\nagent: {name: helper}\n",
      },
    );
    expect(yaml.config).toEqual(json.config);
    expect(yml.config).toEqual(json.config);
  });

  it("rejects an unsupported file extension", () => {
    expectConfigError(
      () => load(["--config", "/c.toml"], {}, { "/c.toml": "x = 1" }),
      /\.toml.*\.yaml.*\.json|extension/,
    );
  });

  it("rejects a named file that is missing", () => {
    expectConfigError(() => load(["--config", "/missing.yaml"]), /\/missing\.yaml/);
  });

  it("rejects an unparsable file and names it", () => {
    expectConfigError(
      () => load(["--config", "/bad.json"], {}, { "/bad.json": "{not json" }),
      /\/bad\.json/,
    );
    expectConfigError(
      () => load(["--config", "/bad.yaml"], {}, { "/bad.yaml": "a: [unclosed" }),
      /\/bad\.yaml/,
    );
  });

  it("rejects a file whose top level is not an object", () => {
    expectConfigError(
      () => load(["--config", "/list.json"], {}, { "/list.json": "[1,2]" }),
      /list\.json/,
    );
  });
});

describe("flags", () => {
  it("rejects unknown flags", () => {
    expectConfigError(() => load(["--bogus", "1"]), /bogus/);
  });

  it("rejects a non-integer --port", () => {
    expectConfigError(() => load(["--port", "eighty"]), /--port|server\.port/);
  });
});

describe("invalid values", () => {
  it("names the variable for a non-integer PORT", () => {
    expectConfigError(() => load([], { PORT: "abc" }), /PORT/);
    expectConfigError(() => load([], { PORT: "8080.5" }), /PORT/);
  });

  it("names the key for an out-of-range port in the file", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.json"],
          {},
          {
            "/c.json": JSON.stringify({
              schemaVersion: 1,
              auth: { disabled: true },
              server: { port: 70000 },
            }),
          },
        ),
      /server\.port/,
    );
  });

  it("names the key for an unknown key in the file", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.yaml"],
          {},
          { "/c.yaml": "auth:\n  disabled: true\nserver:\n  host: x\n" },
        ),
      /server.*host/,
    );
  });

  it("rejects an unsupported schemaVersion", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.json"],
          {},
          {
            "/c.json": JSON.stringify({ schemaVersion: 2, auth: { disabled: true } }),
          },
        ),
      /schemaVersion.*1/,
    );
  });

  it("rejects a malformed URL and names the key", () => {
    expectConfigError(
      () => load([], { EMBEDDINGS_API_BASE_URL: "nope", EMBEDDINGS_MODEL: "m" }),
      /embeddings\.api\.baseUrl/,
    );
  });

  it("names the variable for an invalid LLM_MODE", () => {
    expectConfigError(() => load([], { LLM_MODE: "gpt" }), /LLM_MODE/);
  });

  it("names the variable for an invalid boolean", () => {
    expectConfigError(() => load([], { AUTH_DISABLED: "yes" }), /AUTH_DISABLED/);
    expectConfigError(() => load([], { MCP_SERVER_ENABLED: "1" }), /MCP_SERVER_ENABLED/);
  });

  it("accepts the boolean literal true for MCP_SERVER_ENABLED", () => {
    expect(load([], { MCP_SERVER_ENABLED: "true" }).config.mcpServer.enabled).toBe(true);
  });
});

describe("cross-field rules", () => {
  it("requires llm.primary in api mode", () => {
    expectConfigError(() => load([], { LLM_MODE: "api" }), /llm\.mode.*api.*llm\.primary/);
  });

  it("rejects llm.secondary without llm.primary", () => {
    expectConfigError(
      () => load([], { LLM_SECONDARY_BASE_URL: "https://s.test/v1", LLM_SECONDARY_MODEL: "m" }),
      /llm\.secondary.*llm\.primary/,
    );
  });

  it("rejects an env endpoint with a base URL but no model", () => {
    expectConfigError(
      () => load([], { LLM_API_BASE_URL: "https://p.test/v1" }),
      /llm\.primary\.model.*LLM_MODEL/,
    );
  });

  it("rejects an env API key without an endpoint", () => {
    expectConfigError(
      () => load([], { LLM_API_KEY: "placeholder" }),
      /llm\.primary\.baseUrl.*LLM_API_BASE_URL/,
    );
  });

  it("accepts a complete env endpoint", () => {
    const { config } = load([], {
      LLM_API_BASE_URL: "https://p.test/v1",
      LLM_MODEL: "m",
      LLM_API_KEY: "placeholder",
    });
    expect(config.llm.primary).toEqual({
      baseUrl: "https://p.test/v1",
      model: "m",
      apiKey: "placeholder",
    });
  });

  it("requires a postgres scheme for state.databaseUrl", () => {
    expectConfigError(
      () => load([], { DATABASE_URL: "mysql://u:p@h/db" }),
      /state\.databaseUrl.*postgres/,
    );
  });

  it("accepts an allowed vectors.url scheme only", () => {
    expectConfigError(
      () => load([], { VECTOR_URL: "http://vectors.test" }),
      /vectors\.url.*scheme|vectors\.url/,
    );
    expect(load([], { VECTOR_URL: "libsql://vectors.test" }).config.vectors?.url).toBe(
      "libsql://vectors.test",
    );
  });

  it("requires chunking overlap to be less than size", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.json"],
          {},
          {
            "/c.json": JSON.stringify({
              schemaVersion: 1,
              auth: { disabled: true },
              rag: { chunking: { size: 100, overlap: 100 } },
            }),
          },
        ),
      /rag\.chunking\.overlap.*size/,
    );
  });

  it("reports every issue in one error", () => {
    const error = expectConfigError(
      () => load([], { LLM_MODE: "api", LLM_SECONDARY_MODEL: "m", DATABASE_URL: "mysql://x" }),
      /llm\.mode/,
    );
    expect(error.issues.length).toBeGreaterThanOrEqual(3);
    expect(error.issues.join("\n")).toMatch(/llm\.primary/);
    expect(error.issues.join("\n")).toMatch(/state\.databaseUrl/);
  });
});

describe("secrets", () => {
  it("rejects a literal secret in the config file", () => {
    expectConfigError(
      () => load(["--config", "/c.yaml"], {}, { "/c.yaml": "auth:\n  token: literal-value\n" }),
      /auth\.token/,
    );
  });

  it("rejects a literal secret in an MCP env map", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.yaml"],
          {},
          {
            "/c.yaml":
              "auth:\n  disabled: true\ntools:\n  mcp:\n    - id: fs\n      command: srv\n      env:\n        TOKEN: literal\n",
          },
        ),
      /tools\.mcp.*TOKEN|tools\.mcp/,
    );
  });

  it("resolves an env reference from the file", () => {
    const { config, sources } = load(
      ["--config", "/c.yaml"],
      { LLM_KEY: "from-env" },
      {
        "/c.yaml":
          "llm:\n  primary:\n    baseUrl: https://p.test/v1\n    model: m\n    apiKey:\n      env: LLM_KEY\n",
      },
    );
    expect(config.llm.primary?.apiKey).toBe("from-env");
    expect(sources["llm.primary.apiKey"]).toBe("file");
  });

  it("names the variable when an env reference is missing", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.yaml"],
          {},
          {
            "/c.yaml":
              "llm:\n  primary:\n    baseUrl: https://p.test/v1\n    model: m\n    apiKey:\n      env: NOT_SET_ANYWHERE\n",
          },
        ),
      /NOT_SET_ANYWHERE/,
    );
  });

  it("resolves a file reference and trims the contents", () => {
    const { config } = loadConfig({
      argv: ["--config", "/c.yaml"],
      env: {},
      readFile: fakeReadFile({
        "/c.yaml": "auth:\n  token:\n    file: /run/secrets/token\n  disabled: false\n",
        "/run/secrets/token": "  tok-from-file\n",
      }),
    });
    expect(config.auth.token).toBe("tok-from-file");
  });

  it("names the path when a file reference cannot be read", () => {
    expectConfigError(
      () =>
        load(
          ["--config", "/c.yaml"],
          {},
          {
            "/c.yaml": "auth:\n  token:\n    file: /run/secrets/absent\n",
          },
        ),
      /\/run\/secrets\/absent/,
    );
  });

  it("reads a secret from its _FILE variant", () => {
    const { config, sources } = loadConfig({
      argv: [],
      env: { AUTH_TOKEN_FILE: "/s/token" },
      readFile: fakeReadFile({ "/s/token": "tok-via-file-var\n" }),
    });
    expect(config.auth.token).toBe("tok-via-file-var");
    expect(sources["auth.token"]).toBe("env");
  });

  it("names the variable when the _FILE variant cannot be read", () => {
    expectConfigError(
      () =>
        loadConfig({ argv: [], env: { AUTH_TOKEN_FILE: "/s/absent" }, readFile: fakeReadFile({}) }),
      /AUTH_TOKEN_FILE/,
    );
  });

  it("rejects setting both NAME and NAME_FILE", () => {
    expectConfigError(
      () =>
        load([], {
          LLM_API_KEY: "a",
          LLM_API_KEY_FILE: "/s/k",
          LLM_API_BASE_URL: "https://p.test",
          LLM_MODEL: "m",
        }),
      /LLM_API_KEY.*LLM_API_KEY_FILE/,
    );
  });

  it("gives an env secret precedence over a file reference", () => {
    const { config } = loadConfig({
      argv: ["--config", "/c.yaml"],
      env: { AUTH_TOKEN: "env-wins", OTHER: "file-val" },
      readFile: fakeReadFile({ "/c.yaml": "auth:\n  token:\n    env: OTHER\n" }),
    });
    expect(config.auth.token).toBe("env-wins");
  });

  it("does not put secret values in error messages", () => {
    const error = expectConfigError(
      () => load([], { DATABASE_URL: "mysql://user:hunter2@host/db" }),
      /state\.databaseUrl/,
    );
    expect(error.message).not.toContain("hunter2");
  });
});

describe("embeddings.local.cacheDir", () => {
  it("defaults to /opt/fastembed", () => {
    expect(load([]).config.embeddings?.local.cacheDir).toBe("/opt/fastembed");
  });

  it("is set by EMBEDDINGS_CACHE_DIR and keeps the API embedder unset", () => {
    const { config, sources } = load([], { EMBEDDINGS_CACHE_DIR: "/tmp/models" });
    expect(config.embeddings?.local.cacheDir).toBe("/tmp/models");
    expect(config.embeddings?.api).toBeUndefined();
    expect(sources["embeddings.local.cacheDir"]).toBe("env");
  });
});
