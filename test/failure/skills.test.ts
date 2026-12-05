/**
 * Skill failures seen by a running service: a corrupt SKILL.md is skipped and reported in
 * `/capabilities`, the skill comes back once repaired, and the script tool obeys the allowlist
 * even after it is changed by a hot reload.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import { apiCall, chat, configYaml, eventually, rewriteConfig } from "../helpers/service-client.js";
import { type ServiceProcess, startService, stopAllServices } from "../helpers/service-process.js";
import { skillMd, writeSkill } from "../helpers/skill-fixtures.js";

/** Bearer token used by the service; startService generates one when none is given. */
const TOKEN = "skills-suite-token";

/** Skill loaded at startup whose scripts may run once allowlisted. */
const RUNNER_SCRIPT = "#!/bin/sh\necho hello-from-script\n";

let fake: FakeOpenAi;
let svc: ServiceProcess | undefined;
let root: string;

/** Capability entry for skills as the capabilities document reports it. */
interface SkillsCap {
  loaded: Array<{ name: string }>;
  skipped: Array<{ dir: string; reasons: string[] }>;
}

beforeAll(async () => {
  fake = await startFakeOpenAi();
  root = mkdtempSync(join(tmpdir(), "skills-suite-"));
});

afterEach(async () => {
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Builds the skills section of the configuration.
 *
 * @param dir skills folder
 * @param allow skill names allowed to run scripts
 * @returns the YAML section
 */
function skillsSection(dir: string, allow: string[]): string {
  return [
    "skills:",
    "  dirs:",
    `    - ${dir}`,
    "  scripts:",
    `    allow: [${allow.map((name) => JSON.stringify(name)).join(", ")}]`,
  ].join("\n");
}

/**
 * Reads the skills entry of `/capabilities`.
 *
 * @param service the running service
 * @returns the loaded and skipped skills
 */
async function skillsCap(service: ServiceProcess): Promise<SkillsCap> {
  const res = await apiCall(service, "GET", "/capabilities");
  const doc = (await res.json()) as { skills: SkillsCap };
  return doc.skills;
}

/**
 * Returns the content of the newest tool message the model received.
 *
 * @returns the tool result text, or undefined when none was sent yet
 */
function lastToolResult(): string | undefined {
  for (const req of [...fake.requests].reverse()) {
    const messages = (req.body as { messages?: Array<{ role: string; content: unknown }> })
      ?.messages;
    const tool = messages?.filter((m) => m.role === "tool").at(-1);
    if (tool !== undefined) return String(tool.content);
  }
  return undefined;
}

/**
 * Scripts the model: the first call of each conversation asks for `run_skill_script`, the call
 * after the tool result answers with text.
 */
function scriptToolCall(): void {
  fake.setHandler((req) => {
    const messages = (req.body as { messages?: Array<{ role: string }> })?.messages ?? [];
    if (messages.some((m) => m.role === "tool")) return { text: "done" };
    return {
      toolCalls: [
        {
          name: "run_skill_script",
          arguments: JSON.stringify({ skill: "runner", script: "hello.sh" }),
        },
      ],
    };
  });
}

describe("skills failures", () => {
  it("starts with a broken SKILL.md, lists it under skipped with reasons, keeps the valid skill loaded", async () => {
    const dir = join(root, "case-broken");
    await writeSkill(dir, "good-skill", skillMd("good-skill"));
    await writeSkill(dir, "broken-skill", "this is not a skill document\n");
    const service = await startService(
      { AUTH_TOKEN: TOKEN },
      configYaml(fake.url, skillsSection(dir, [])),
    );
    svc = service;
    await service.waitReady();

    const skills = await skillsCap(service);
    expect(skills.loaded.map((s) => s.name)).toEqual(["good-skill"]);
    expect(skills.skipped).toHaveLength(1);
    expect(skills.skipped[0]?.dir).toMatch(/broken-skill$/);
    expect(skills.skipped[0]?.reasons.length).toBeGreaterThan(0);
    const res = await apiCall(service, "GET", "/capabilities");
    const doc = (await res.json()) as { capabilities: { skills: { state: string } } };
    expect(doc.capabilities.skills.state).toBe("degraded");
  });

  it("moves a valid skill to skipped after its SKILL.md is corrupted and the config is touched, and back after repair", async () => {
    const dir = join(root, "case-corrupt");
    const folder = await writeSkill(dir, "watch-skill", skillMd("watch-skill"));
    const yaml = configYaml(fake.url, skillsSection(dir, []));
    const service = await startService({ AUTH_TOKEN: TOKEN }, yaml);
    svc = service;
    await service.waitReady();
    expect((await skillsCap(service)).loaded.map((s) => s.name)).toEqual(["watch-skill"]);

    writeFileSync(join(folder, "SKILL.md"), "corrupted\n");
    const configPath = rewriteConfig(service.dir, yaml);
    utimesSync(configPath, new Date(), new Date(Date.now() + 5_000));
    await eventually(async () => {
      const skills = await skillsCap(service);
      return skills.loaded.length === 0 && skills.skipped.length === 1;
    }, "watch-skill skipped after corruption");

    writeFileSync(join(folder, "SKILL.md"), skillMd("watch-skill"));
    utimesSync(configPath, new Date(), new Date(Date.now() + 10_000));
    await eventually(async () => {
      const skills = await skillsCap(service);
      return (
        skills.loaded.map((s) => s.name).includes("watch-skill") && skills.skipped.length === 0
      );
    }, "watch-skill loaded again after repair");
  });

  it("refuses run_skill_script for a skill not in skills.scripts.allow, and runs it after the allowlist is hot-reloaded", async () => {
    const dir = join(root, "case-allow");
    const folder = await writeSkill(dir, "runner", skillMd("runner"));
    mkdirSync(join(folder, "scripts"));
    writeFileSync(join(folder, "scripts", "hello.sh"), RUNNER_SCRIPT);
    const yaml = configYaml(fake.url, skillsSection(dir, []));
    const service = await startService({ AUTH_TOKEN: TOKEN }, yaml);
    svc = service;
    await service.waitReady();
    scriptToolCall();

    expect((await chat(service, "run it")).status).toBe(200);
    expect(lastToolResult()).toContain("script execution is disabled");

    rewriteConfig(service.dir, configYaml(fake.url, skillsSection(dir, ["runner"])));
    await eventually(async () => {
      await (await chat(service, "run it again")).text();
      return (lastToolResult() ?? "").includes("hello-from-script");
    }, "script output after the allowlist reload");
  });
});
