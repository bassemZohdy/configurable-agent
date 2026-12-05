import { describe, expect, it, vi } from "vitest";
import { createJsonLogger } from "../../../src/adapters/telemetry/json-logger.js";

const FIXED = new Date("2026-12-04T10:00:00.000Z");

/** Builds a logger that collects written lines and parses them on demand. */
function harness(
  level: "debug" | "info" | "warn" | "error" = "debug",
  base?: Record<string, unknown>,
) {
  const lines: string[] = [];
  const logger = createJsonLogger({
    level,
    write: (line) => lines.push(line),
    now: () => FIXED,
    ...(base ? { base } : {}),
  });
  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { logger, lines, parsed };
}

describe("createJsonLogger", () => {
  it("writes one JSON object per call with ts, level and msg first", () => {
    const { logger, lines, parsed } = harness();
    logger.info("started", { port: 8080 });
    expect(lines).toHaveLength(1);
    expect(
      lines[0]?.startsWith('{"ts":"2026-12-04T10:00:00.000Z","level":"info","msg":"started"'),
    ).toBe(true);
    expect(parsed()[0]).toEqual({
      ts: "2026-12-04T10:00:00.000Z",
      level: "info",
      msg: "started",
      port: 8080,
    });
  });

  it("writes a line without a trailing newline", () => {
    const { logger, lines } = harness();
    logger.warn("x");
    expect(lines[0]?.endsWith("\n")).toBe(false);
  });

  it("uses the default writer to stdout when none is given", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      createJsonLogger({ level: "info" }).info("hello");
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('"msg":"hello"') as string);
      expect(String(spy.mock.calls[0]?.[0]).endsWith("\n")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("filters messages below the configured level", () => {
    const { logger, parsed } = harness("warn");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(parsed().map((r) => r.level)).toEqual(["warn", "error"]);
  });

  it("merges base fields and lets per-call fields override them", () => {
    const { logger, parsed } = harness("info", { service: "agent", region: "eu" });
    logger.info("m", { region: "us" });
    expect(parsed()[0]).toMatchObject({ service: "agent", region: "us" });
  });

  it("keeps ts, level and msg from being overwritten by fields", () => {
    const { logger, parsed } = harness();
    logger.info("real", { msg: "fake", level: "fake", ts: "fake" });
    expect(parsed()[0]).toMatchObject({
      msg: "real",
      level: "info",
      ts: "2026-12-04T10:00:00.000Z",
    });
  });

  it("omits fields when none are provided", () => {
    const { logger, parsed } = harness();
    logger.error("bare");
    expect(Object.keys(parsed()[0] ?? {})).toEqual(["ts", "level", "msg"]);
  });

  describe("child", () => {
    it("merges the child fields with the parent base", () => {
      const { logger, parsed } = harness("info", { service: "agent" });
      logger.child({ component: "llm" }).info("call");
      expect(parsed()[0]).toMatchObject({ service: "agent", component: "llm", msg: "call" });
    });

    it("shares the level with its parent in both directions", () => {
      const { logger, parsed } = harness("info");
      const child = logger.child({ c: 1 });
      logger.setLevel("error");
      child.info("hidden");
      child.error("shown");
      child.setLevel("debug");
      logger.debug("now visible");
      expect(parsed().map((r) => r.msg)).toEqual(["shown", "now visible"]);
    });

    it("nested children keep sharing the level", () => {
      const { logger, parsed } = harness("error");
      const grandchild = logger.child({ a: 1 }).child({ b: 2 });
      grandchild.warn("skip");
      logger.setLevel("warn");
      grandchild.warn("keep");
      expect(parsed()).toMatchObject([{ msg: "keep", a: 1, b: 2 }]);
    });

    it("does not change the parent's base fields", () => {
      const { logger, parsed } = harness("info", { service: "agent" });
      logger.child({ extra: true });
      logger.info("parent");
      expect(parsed()[0]).not.toHaveProperty("extra");
    });
  });

  describe("setLevel", () => {
    it("rejects an unknown level", () => {
      const { logger } = harness();
      expect(() => logger.setLevel("trace" as never)).toThrow(/trace/);
    });

    it("rejects an unknown level at creation", () => {
      expect(() => createJsonLogger({ level: "verbose" as never })).toThrow(/verbose/);
    });
  });

  describe("error serialization", () => {
    it("serializes Error values as name, message and stack", () => {
      const { logger, parsed } = harness();
      const err = new TypeError("bad input");
      logger.error("failed", { err });
      const out = parsed()[0]?.err as Record<string, unknown>;
      expect(out).toEqual({ name: "TypeError", message: "bad input", stack: err.stack });
    });

    it("serializes nested Error values too", () => {
      const { logger, parsed } = harness();
      logger.error("failed", { outer: { inner: new Error("deep") } });
      expect(parsed()[0]).toMatchObject({ outer: { inner: { name: "Error", message: "deep" } } });
    });
  });

  describe("redaction", () => {
    it.each([
      "authorization",
      "Authorization",
      "api_key",
      "api-key",
      "apikey",
      "OPENAI_API_KEY",
      "accessToken",
      "password",
      "dbPassword",
      "clientSecret",
      "secret",
    ])("redacts the key %s", (key) => {
      const { logger, parsed } = harness();
      logger.info("m", { [key]: "hunter2" });
      expect(parsed()[0]?.[key]).toBe("***");
    });

    it("does not redact keys that merely look similar", () => {
      const { logger, parsed } = harness();
      logger.info("m", { usage: 12, author: "me", keyboard: "qwerty", monkey: "x" });
      expect(parsed()[0]).toMatchObject({
        usage: 12,
        author: "me",
        keyboard: "qwerty",
        monkey: "x",
      });
    });

    it("redacts secret keys at any depth, including inside arrays", () => {
      const { logger, parsed } = harness();
      logger.info("m", {
        request: { headers: { Authorization: "Bearer x" } },
        items: [{ password: "p1" }, { ok: 1 }],
      });
      expect(parsed()[0]).toEqual({
        ts: "2026-12-04T10:00:00.000Z",
        level: "info",
        msg: "m",
        request: { headers: { Authorization: "***" } },
        items: [{ password: "***" }, { ok: 1 }],
      });
    });

    it("redacts secret keys in base fields", () => {
      const { logger, parsed } = harness("info", { apiKey: "k" });
      logger.info("m");
      expect(parsed()[0]?.apiKey).toBe("***");
    });
  });

  describe("safety", () => {
    it("replaces circular references instead of throwing", () => {
      const { logger, parsed } = harness();
      const node: Record<string, unknown> = { name: "root" };
      node.self = node;
      expect(() => logger.info("cyclic", { node })).not.toThrow();
      expect(parsed()[0]?.node).toEqual({ name: "root", self: "[Circular]" });
    });

    it("does not mark shared (non-circular) references as circular", () => {
      const { logger, parsed } = harness();
      const shared = { v: 1 };
      logger.info("shared", { a: shared, b: shared });
      expect(parsed()[0]).toMatchObject({ a: { v: 1 }, b: { v: 1 } });
    });

    it("serializes BigInt values as strings", () => {
      const { logger, parsed } = harness();
      expect(() => logger.info("big", { n: 2n ** 70n })).not.toThrow();
      expect(parsed()[0]?.n).toBe((2n ** 70n).toString());
    });

    it("never throws when a field getter throws and still logs the message", () => {
      const { logger, lines } = harness();
      const hostile = {
        get boom(): never {
          throw new Error("getter exploded");
        },
      };
      expect(() => logger.info("hostile", { hostile })).not.toThrow();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"msg":"hostile"');
    });

    it("never throws for a non-finite or invalid Date", () => {
      const { logger, parsed } = harness();
      logger.info("date", { when: new Date("nope") });
      expect(parsed()[0]?.when).toBe("Invalid Date");
    });

    it("renders functions and symbols as strings rather than dropping them", () => {
      const { logger, parsed } = harness();
      function namedFn(): void {}
      logger.info("odd", { fn: namedFn, sym: Symbol("s") });
      expect(parsed()[0]).toMatchObject({ fn: "[Function namedFn]", sym: "Symbol(s)" });
    });

    it("reports a write failure on stderr instead of throwing into the caller", () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const logger = createJsonLogger({
          level: "info",
          write: () => {
            throw new Error("EPIPE");
          },
        });
        expect(() => logger.info("lost")).not.toThrow();
        expect(String(stderr.mock.calls[0]?.[0])).toContain("EPIPE");
      } finally {
        stderr.mockRestore();
      }
    });
  });
});

describe("createJsonLogger secret masking in string values", () => {
  it("masks credentialed URLs in msg", () => {
    const { logger, parsed } = harness();
    logger.info("connect https://u:tok123@host/x failed");
    expect(parsed()[0]?.msg).toBe("connect https://***@host/x failed");
    expect(JSON.stringify(parsed())).not.toMatch(/tok123/);
  });

  it("masks credentialed URLs in a nested field", () => {
    const { logger, parsed } = harness();
    logger.info("call", { target: { endpoints: ["postgres://app:pw987@db/d"] } });
    expect(JSON.stringify(parsed())).not.toMatch(/pw987/);
    expect(parsed()[0]).toMatchObject({ target: { endpoints: ["postgres://***@db/d"] } });
  });

  it("masks credentials in an Error's message and stack", () => {
    const { logger, lines } = harness();
    logger.error("failed", { err: new Error("boom https://u:tok123@host/x") });
    expect(lines[0]).not.toMatch(/tok123/);
    const err = JSON.parse(lines[0] ?? "{}").err as { message: string; stack: string };
    expect(err.message).toBe("boom https://***@host/x");
    expect(err.stack).toContain("boom https://***@host/x");
  });

  it("leaves strings without :// untouched", () => {
    const { logger, parsed } = harness();
    logger.info("plain user@example.com text");
    expect(parsed()[0]?.msg).toBe("plain user@example.com text");
  });
});
