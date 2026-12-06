import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunningService } from "../../../src/lifecycle.js";
import { type Harness, makeHarness } from "./harness.js";

let h: Harness;
let running: RunningService | undefined;
let collector: Server;
let paths: string[];
let bodies: string;
let endpoint: string;

beforeEach(async () => {
  h = await makeHarness();
  paths = [];
  bodies = "";
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      paths.push(req.url ?? "");
      bodies += Buffer.concat(chunks).toString("latin1");
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await running?.shutdown("test cleanup");
  running = undefined;
  await new Promise<void>((resolve) => collector.close(() => resolve()));
  await h.dispose();
});

describe("trace export", () => {
  it("exports the spans of a run to the collector on shutdown", async () => {
    h.llm.script([{ text: "traced answer" }]);
    running = await h.start({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    const started = await fetch(`http://127.0.0.1:${running.port}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "PROMPT-SENTINEL-55", run_id: "traced-run" }),
    });
    expect([200, 202]).toContain(started.status);
    await eventually(async () => {
      const res = await fetch(`http://127.0.0.1:${running?.port}/v1/runs/traced-run`);
      return ((await res.json()) as { status?: string }).status === "completed";
    });
    await running.shutdown("test");
    running = undefined;
    expect(paths).toContain("/v1/traces");
    expect(bodies).not.toContain("PROMPT-SENTINEL-55");
  });

  it("exports the spans of a chat completion, without its prompt or answer", async () => {
    h.llm.script([{ text: "CHAT-ANSWER-SENTINEL-71" }]);
    running = await h.start({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    const res = await fetch(`http://127.0.0.1:${running.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "agent",
        messages: [{ role: "user", content: "CHAT-PROMPT-SENTINEL-64" }],
      }),
    });
    expect(res.status).toBe(200);
    await running.shutdown("test");
    running = undefined;
    expect(paths).toContain("/v1/traces");
    expect(bodies).not.toContain("CHAT-PROMPT-SENTINEL-64");
    expect(bodies).not.toContain("CHAT-ANSWER-SENTINEL-71");
    // The configured agent instructions are text like the prompt and are not exported either.
    expect(bodies).not.toContain("Be brief.");
  });

  it("exports nothing to /v1/traces when no endpoint is configured", async () => {
    h.llm.script([{ text: "plain" }]);
    running = await h.start();
    const started = await fetch(`http://127.0.0.1:${running.port}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "hi", run_id: "plain-run" }),
    });
    expect([200, 202]).toContain(started.status);
    await running.shutdown("test");
    running = undefined;
    expect(paths).not.toContain("/v1/traces");
  });
});

/**
 * Polls until the predicate is true or 10 seconds pass.
 *
 * @param check predicate evaluated on each poll
 */
async function eventually(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("condition not met before the deadline");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
