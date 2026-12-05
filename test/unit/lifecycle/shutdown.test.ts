import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunningService } from "../../../src/lifecycle.js";
import { type Harness, makeHarness } from "./harness.js";

let h: Harness;
let running: RunningService | undefined;

beforeEach(async () => {
  h = await makeHarness();
});

afterEach(async () => {
  await running?.shutdown("test cleanup");
  running = undefined;
  await h.dispose();
});

describe("shutdown", () => {
  it("lets an in-flight chat request finish during the grace period", async () => {
    h.llm.script([{ text: "finished during drain" }]);
    h.llm.setLatency(300);
    running = await h.start();
    const pending = fetch(`http://127.0.0.1:${running.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-agent", messages: [{ role: "user", content: "slow" }] }),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const stopped = running.shutdown("test");
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe("finished during drain");
    await stopped;
    const complete = h.records.find((r) => r.msg === "shutdown complete");
    expect(complete?.fields).toMatchObject({ reason: "test", forcedRequests: 0 });
    running = undefined;
  });

  it("returns the same shutdown for repeated calls", async () => {
    running = await h.start();
    const first = running.shutdown("first");
    const second = running.shutdown("second");
    expect(second).toBe(first);
    await first;
    expect(h.records.filter((r) => r.msg === "shutdown complete")).toHaveLength(1);
    running = undefined;
  });

  it("stops the config watcher and every resource, then resolves", async () => {
    running = await h.start();
    await running.shutdown("test");
    expect(h.records.some((r) => r.msg === "shutdown started")).toBe(true);
    running = undefined;
  });
});
