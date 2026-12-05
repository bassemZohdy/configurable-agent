/**
 * Process-level OTLP export: the built service sends logs and traces to a collector over HTTP,
 * flushes them on SIGTERM, and nothing it exports contains a secret or the prompt text.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import { type ServiceProcess, startService, stopAllServices } from "../helpers/service-process.js";

const TOKEN = "OTLP-TOKEN-SENTINEL-31a9";
const API_KEY = "OTLP-APIKEY-SENTINEL-77c2";
const PROMPT = "OTLP-PROMPT-SENTINEL-5e10";

let fake: FakeOpenAi;
let collector: Server;
let endpoint: string;
let paths: string[];
let bodies: string;
let svc: ServiceProcess | undefined;

beforeAll(async () => {
  fake = await startFakeOpenAi();
});

afterEach(async () => {
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
  await new Promise<void>((resolve) => collector.close(() => resolve()));
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
});

/** Starts a collector that records every request path and body. */
async function startCollector(): Promise<void> {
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
}

describe("OTLP export from the running service", () => {
  it("sends logs and traces, flushes on SIGTERM, and exports no secret or prompt text", async () => {
    await startCollector();
    svc = await startService({
      AUTH_TOKEN: TOKEN,
      LLM_API_BASE_URL: fake.url,
      LLM_MODEL: "fake-chat",
      LLM_API_KEY: API_KEY,
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    });
    await svc.waitReady();
    const chat = await fetch(`${svc.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: PROMPT }] }),
    });
    expect(chat.status).toBe(200);

    // Spans come from runs; a chat completion calls the agent directly and produces logs only.
    const started = await fetch(`${svc.url}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ input: PROMPT, run_id: "otlp-run" }),
    });
    expect([200, 202]).toContain(started.status);
    const service = svc;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = await fetch(`${service.url}/v1/runs/otlp-run`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      if (((await res.json()) as { status?: string }).status === "completed") break;
      if (Date.now() > deadline) throw new Error("run did not complete");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const exit = await svc.stop("SIGTERM", 15_000);
    expect(exit.code).toBe(0);

    expect(paths).toContain("/v1/logs");
    expect(paths).toContain("/v1/traces");
    expect(bodies).not.toContain(TOKEN);
    expect(bodies).not.toContain(API_KEY);
    expect(bodies).not.toContain(PROMPT);
    expect(svc.logs.join("\n")).not.toContain(PROMPT);
  }, 60_000);
});
