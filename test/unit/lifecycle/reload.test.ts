import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunningService } from "../../../src/lifecycle.js";
import { writeSkill } from "../../helpers/skill-fixtures.js";
import { eventually, type Harness, makeHarness } from "./harness.js";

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

/** Fetches JSON from the running service. */
async function json<T>(path: string): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${running?.port}${path}`);
  return (await res.json()) as T;
}

/** Sends one chat request and returns the answer text. */
async function chat(text: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${running?.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "test-agent", messages: [{ role: "user", content: text }] }),
  });
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  return body.choices[0]?.message.content ?? "";
}

/** Counts logged lines with a given message. */
function count(msg: string): number {
  return h.records.filter((r) => r.msg === msg).length;
}

/** Config file that puts the LLM settings in the file, so file edits to them take effect. */
function fileConfig(
  opts: { instructions?: string; model?: string; maxRuns?: number } = {},
): string {
  return [
    "schemaVersion: 1",
    "agent:",
    "  name: test-agent",
    `  instructions: ${opts.instructions ?? "Be brief."}`,
    "llm:",
    "  mode: api",
    "  primary:",
    `    baseUrl: ${h.llm.url}`,
    `    model: ${opts.model ?? "fake-chat"}`,
    "state:",
    `  dataDir: ${h.dataDir}`,
    "skills:",
    `  dirs: [${h.skillsDir}]`,
    "limits:",
    `  maxConcurrentRuns: ${opts.maxRuns ?? 8}`,
    "  shutdownGraceMs: 2000",
    "",
  ].join("\n");
}

/** Starts the service with the LLM and skills settings coming from the file. */
async function startWithFile(opts: Parameters<typeof fileConfig>[0] = {}): Promise<void> {
  h.writeConfig(fileConfig(opts));
  running = await h.start({ LLM_API_BASE_URL: undefined, LLM_MODEL: undefined });
}

describe("hot reload", { timeout: 20_000 }, () => {
  it("applies agent.instructions live: the next request carries the new instructions", async () => {
    await startWithFile({ instructions: "Be brief." });
    h.llm.script([{ text: "first" }, { text: "second" }]);
    await chat("one");
    expect(JSON.stringify(h.llm.requests.at(-1)?.body)).toContain("Be brief.");

    writeFileSync(h.configPath, fileConfig({ instructions: "Answer in French." }));
    await eventually(() => count("config reloaded") === 1);
    await chat("two");
    expect(JSON.stringify(h.llm.requests.at(-1)?.body)).toContain("Answer in French.");
  });

  it("applies limits changes and logs one summary line naming the changed key", async () => {
    await startWithFile({ maxRuns: 8 });
    writeFileSync(h.configPath, fileConfig({ maxRuns: 3 }));
    await eventually(() => count("config reloaded") === 1);
    const line = h.records.find((r) => r.msg === "config reloaded");
    expect(JSON.stringify(line?.fields)).toContain("limits.maxConcurrentRuns");
  });

  it("shows a skill folder added after startup under skipped once the file changes", async () => {
    await startWithFile();
    await writeSkill(h.skillsDir, "broken", "this is not a valid SKILL.md");
    writeFileSync(h.configPath, fileConfig({ instructions: "Be brief and kind." }));
    await eventually(async () => {
      const caps = await json<{ skills: { skipped: Array<{ dir: string }> } }>("/capabilities");
      return caps.skills.skipped.some((s) => s.dir.endsWith(join("skills", "broken")));
    });
  });

  it("flags a structural change as restartRequired and keeps the old model", async () => {
    await startWithFile({ model: "fake-chat" });
    h.llm.script([{ text: "before" }, { text: "after" }]);
    writeFileSync(h.configPath, fileConfig({ model: "fake-chat-v2" }));
    await eventually(async () => {
      const caps = await json<{ restartRequired: boolean }>("/capabilities");
      return caps.restartRequired === true;
    });
    expect(count("config reload needs a restart; keeping the previous configuration")).toBe(1);
    await chat("still old?");
    expect(h.llm.requests.at(-1)?.body).toMatchObject({ model: "fake-chat" });
  });

  it("clears restartRequired when a later file has no structural difference", async () => {
    await startWithFile({ model: "fake-chat" });
    writeFileSync(h.configPath, fileConfig({ model: "fake-chat-v2" }));
    await eventually(
      async () => (await json<{ restartRequired: boolean }>("/capabilities")).restartRequired,
    );
    writeFileSync(h.configPath, fileConfig({ model: "fake-chat", instructions: "Revert." }));
    await eventually(
      async () => !(await json<{ restartRequired: boolean }>("/capabilities")).restartRequired,
    );
  });

  it("ignores an invalid file, logs the issues and keeps serving", async () => {
    await startWithFile();
    writeFileSync(h.configPath, "schemaVersion: 1\nserver: [\n");
    await eventually(
      () => count("config reload rejected: invalid configuration; keeping the previous one") === 1,
    );
    h.llm.script([{ text: "still here" }]);
    expect(await chat("hello")).toBe("still here");
  });
});
