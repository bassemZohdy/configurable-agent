import { describe, expect, it } from "vitest";
import { ConfigError } from "../../../src/config/schema.js";
import { StartupError } from "../../../src/core/resilience.js";
import { exitCodeFor, extractFlags, parseInvocation, UsageError } from "../../../src/main.js";

describe("parseInvocation", () => {
  it("defaults to serve when no command is given, keeping every argument", () => {
    expect(parseInvocation([])).toEqual({ kind: "command", name: "serve", args: [] });
    expect(parseInvocation(["--port", "9000"])).toEqual({
      kind: "command",
      name: "serve",
      args: ["--port", "9000"],
    });
  });

  it("takes the first positional as the command and passes the rest on", () => {
    expect(parseInvocation(["migrate", "--config", "a.yaml"])).toEqual({
      kind: "command",
      name: "migrate",
      args: ["--config", "a.yaml"],
    });
  });

  it("returns help for --help and -h", () => {
    expect(parseInvocation(["--help"])).toEqual({ kind: "help" });
    expect(parseInvocation(["-h"])).toEqual({ kind: "help" });
    expect(parseInvocation(["help"])).toEqual({ kind: "help" });
  });

  it("reports an unknown command", () => {
    expect(parseInvocation(["frobnicate"])).toEqual({ kind: "unknown", command: "frobnicate" });
  });
});

describe("extractFlags", () => {
  it("removes command flags and their values, leaving config arguments untouched", () => {
    const result = extractFlags(["--list-quarantined", "--config", "a.yaml", "--port", "9000"], {
      "--list-quarantined": 0,
    });
    expect(result.values).toEqual({ "--list-quarantined": true });
    expect(result.rest).toEqual(["--config", "a.yaml", "--port", "9000"]);
  });

  it("takes two values for a two-argument flag", () => {
    const result = extractFlags(["--release", "docs", "file:///a.md", "--log-level", "debug"], {
      "--release": 2,
    });
    expect(result.values).toEqual({ "--release": ["docs", "file:///a.md"] });
    expect(result.rest).toEqual(["--log-level", "debug"]);
  });

  it("takes one value for a one-argument flag", () => {
    const result = extractFlags(["--cache-dir", "/opt/fastembed"], { "--cache-dir": 1 });
    expect(result.values).toEqual({ "--cache-dir": ["/opt/fastembed"] });
    expect(result.rest).toEqual([]);
  });

  it("throws UsageError when a flag is missing its value", () => {
    expect(() => extractFlags(["--cache-dir"], { "--cache-dir": 1 })).toThrow(UsageError);
    expect(() => extractFlags(["--release", "docs"], { "--release": 2 })).toThrow(UsageError);
  });
});

describe("exitCodeFor", () => {
  it("maps a ConfigError to 2", () => {
    expect(exitCodeFor(new ConfigError(["x"]))).toBe(2);
  });

  it("maps a StartupError to 1", () => {
    expect(exitCodeFor(new StartupError("llm", "LLM_API_BASE_URL", "refused"))).toBe(1);
  });

  it("maps a UsageError to 2 and anything else to 1", () => {
    expect(exitCodeFor(new UsageError("bad"))).toBe(2);
    expect(exitCodeFor(new Error("boom"))).toBe(1);
  });
});
