import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SpanType } from "@mastra/core/observability";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTraceObservability, ContentRedactor } from "../../../src/mastra/observability.js";

/** Collector stub that records the raw body of every request path it receives. */
let collector: Server;
let requests: Array<{ path: string; body: string }>;
let endpoint: string;

beforeEach(async () => {
  requests = [];
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ path: req.url ?? "", body: Buffer.concat(chunks).toString("latin1") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const { port } = collector.address() as AddressInfo;
  endpoint = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => collector.close(() => resolve()));
});

/** Paths of the requests the collector received. */
function paths(): string[] {
  return requests.map((r) => r.path);
}

describe("buildTraceObservability", () => {
  it("exports a finished span to <endpoint>/v1/traces on flush", async () => {
    const obs = buildTraceObservability({ endpoint, serviceName: "svc-test" });
    const span = obs.getDefaultInstance()?.startSpan({ type: SpanType.AGENT_RUN, name: "probe" });
    expect(span).toBeDefined();
    span?.end();
    await obs.flush();
    expect(paths()).toContain("/v1/traces");
    await obs.shutdown();
  });

  it("removes a trailing slash from the endpoint before adding the path", async () => {
    const obs = buildTraceObservability({ endpoint: `${endpoint}/`, serviceName: "svc-test" });
    obs.getDefaultInstance()?.startSpan({ type: SpanType.AGENT_RUN, name: "probe" }).end();
    await obs.flush();
    expect(paths()).toContain("/v1/traces");
    await obs.shutdown();
  });

  it("rejects an empty endpoint", () => {
    expect(() => buildTraceObservability({ endpoint: "/", serviceName: "svc" })).toThrow(
      /collector endpoint/,
    );
  });

  it("keeps prompts, credentialed URLs and authorization values out of exported spans", async () => {
    const obs = buildTraceObservability({ endpoint, serviceName: "svc-test" });
    obs
      .getDefaultInstance()
      ?.startSpan({
        type: SpanType.AGENT_RUN,
        name: "redaction-probe",
        input: { prompt: "PROMPT-SENTINEL-41" },
        attributes: {
          url: "https://svcuser:URLSECRET-77@upstream.test/v1",
          authorization: "Bearer AUTHSECRET-99",
          password: "PWSECRET-12",
        },
      } as never)
      .end();
    await obs.flush();
    const body = requests.map((r) => r.body).join("\n");
    expect(paths()).toContain("/v1/traces");
    expect(body).toContain("redaction-probe");
    for (const secret of ["PROMPT-SENTINEL-41", "URLSECRET-77", "AUTHSECRET-99", "PWSECRET-12"]) {
      expect(body).not.toContain(secret);
    }
    await obs.shutdown();
  });
});

describe("ContentRedactor", () => {
  it("masks credentialed URLs in the error message and drops error details and stack", () => {
    const span = {
      errorInfo: {
        message: "connect failed: postgres://user:hunter2@db:5432/x",
        id: "E1",
        details: { stack: "at secret hunter2", body: "payload" },
      },
    };
    const out = new ContentRedactor().process(span as never) as unknown as {
      errorInfo: Record<string, unknown>;
    };
    expect(JSON.stringify(out.errorInfo)).not.toContain("hunter2");
    expect(out.errorInfo.details).toBeUndefined();
    expect(out.errorInfo.id).toBe("E1");
  });

  it("drops the agent instructions and prompt from span attributes but keeps the tool names", () => {
    const span = {
      attributes: {
        instructions: "INSTRUCTIONS-SENTINEL internal policy",
        prompt: "PROMPT-SENTINEL",
        availableTools: ["rag_search"],
        maxSteps: 5,
      },
    };
    const out = new ContentRedactor().process(span as never) as unknown as {
      attributes: Record<string, unknown>;
    };
    expect(JSON.stringify(out)).not.toContain("SENTINEL");
    expect(out.attributes.availableTools).toEqual(["rag_search"]);
    expect(out.attributes.maxSteps).toBe(5);
  });

  it("drops input and output payloads from a span", () => {
    const span = { name: "s", input: { a: 1 }, output: "answer" } as Record<string, unknown>;
    const out = new ContentRedactor().process(span as never) as unknown as Record<string, unknown>;
    expect(out).not.toHaveProperty("input");
    expect(out).not.toHaveProperty("output");
    expect(out.name).toBe("s");
  });

  it("masks credentialed URLs in string attributes", () => {
    const span = {
      name: "s",
      attributes: { target: "https://u:pw123@host.test/x", count: 3 },
    };
    const out = new ContentRedactor().process(span as never) as unknown as {
      attributes: Record<string, unknown>;
    };
    expect(String(out.attributes.target)).not.toContain("pw123");
    expect(out.attributes.count).toBe(3);
  });
});
