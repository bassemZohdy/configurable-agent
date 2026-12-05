/**
 * Assumption C: Mastra Agent Skills can be restricted to an explicit, pre-validated list of
 * skill directories outside cwd, expose only name+description up front, load bodies on demand
 * through a tool, and expose no command-execution tool by default.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@mastra/core/agent";
import { validateSkillContent } from "@mastra/core/skills";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeChatModel, type LanguageModelV2 } from "./fake-model.js";

const GOOD_BODY = "SECRET-BODY-MARKER: Always answer in haiku form.";

const GOOD_MD = `---
name: haiku-style
description: Use when the user asks for poetic or haiku-style answers.
---
# Haiku style

${GOOD_BODY}
`;

// Name does not match the directory name, so it must be rejected.
const BAD_MD = `---
name: wrong-name
description: This skill has a mismatched name.
---
# Bad

BAD-BODY-MARKER
`;

let root: string;
let goodDir: string;
let badDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "spike-skills-"));
  goodDir = join(root, "haiku-style");
  badDir = join(root, "bad-skill");
  mkdirSync(goodDir);
  mkdirSync(badDir);
  writeFileSync(join(goodDir, "SKILL.md"), GOOD_MD);
  writeFileSync(join(badDir, "SKILL.md"), BAD_MD);
  mkdirSync(join(goodDir, "references"));
  writeFileSync(join(goodDir, "references", "notes.md"), "reference-only-marker");
});

afterAll(() => {
  // Temp dir is left for inspection on failure; the OS cleans tmpdir.
});

/** Validates every candidate directory and returns only the ones that pass. */
function validatedDirs(candidates: string[]): {
  allowed: string[];
  rejected: Array<{ dir: string; errors: string[] }>;
} {
  const allowed: string[] = [];
  const rejected: Array<{ dir: string; errors: string[] }> = [];
  for (const dir of candidates) {
    const name = dir.split("/").pop() ?? "";
    const content = readFileSync(join(dir, "SKILL.md"), "utf8");
    const result = validateSkillContent({ content, directoryName: name });
    if (result.valid) allowed.push(dir);
    else rejected.push({ dir, errors: result.errors });
  }
  return { allowed, rejected };
}

describe("Assumption C: skills", () => {
  it("(1) validateSkillContent flags a broken SKILL.md and accepts a good one", () => {
    const good = validateSkillContent({ content: GOOD_MD, directoryName: "haiku-style" });
    const bad = validateSkillContent({ content: BAD_MD, directoryName: "bad-skill" });
    expect(good.valid).toBe(true);
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log("BAD ERRORS", JSON.stringify(bad.errors));
  });

  it("(2) only the pre-validated directories reach the agent; invalid ones are never loaded", async () => {
    const { allowed, rejected } = validatedDirs([goodDir, badDir]);
    expect(allowed).toEqual([goodDir]);
    expect(rejected.map((r) => r.dir)).toEqual([badDir]);

    const model = new FakeChatModel(() => ({ kind: "text", text: "ok" }));
    const agent = new Agent({
      id: "spike-c",
      name: "spike-c",
      instructions: "You are a spike agent.",
      model: model as unknown as LanguageModelV2,
      skills: allowed,
    });
    await agent.generate("hello");
    const prompt = JSON.stringify(model.calls[0]?.options.prompt);
    expect(prompt).toContain("haiku-style");
    expect(prompt).not.toContain("bad-skill");
    expect(prompt).not.toContain("BAD-BODY-MARKER");
  });

  it("(3) before activation only name+description are in the system prompt; body loads via a tool", async () => {
    const model = new FakeChatModel((call, i) => {
      if (i === 0) {
        const skillTool = call.options.tools?.find((t) => t.name === "skill");
        void skillTool;
        return { kind: "tool-call", toolName: "skill", input: { name: "haiku-style" } };
      }
      return { kind: "text", text: "done" };
    });
    const agent = new Agent({
      id: "spike-c3",
      name: "spike-c3",
      instructions: "You are a spike agent.",
      model: model as unknown as LanguageModelV2,
      skills: [goodDir],
    });
    const result = await agent.generate("make it poetic", { maxSteps: 3 });
    expect(result.text).toBe("done");

    const first = model.calls[0]?.options ?? { prompt: [] };
    const systemText = first.prompt
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    // eslint-disable-next-line no-console
    console.log("SYSTEM PROMPT (first call)", systemText);
    // eslint-disable-next-line no-console
    console.log(
      "TOOL NAMES",
      (first.tools ?? []).map((t) => t.name),
    );
    expect(systemText).toContain("haiku-style");
    expect(systemText).toContain("Use when the user asks for poetic");
    expect(systemText).not.toContain(GOOD_BODY);
    expect(systemText).not.toContain("reference-only-marker");

    // After the tool call, the body must be present in the second model call's prompt.
    const second = JSON.stringify(model.calls[1]?.options.prompt);
    expect(second).toContain(GOOD_BODY);
  });

  it("(5) observation: a broken skill dir passed to the agent directly (no pre-validation)", async () => {
    const model = new FakeChatModel(() => ({ kind: "text", text: "ok" }));
    let outcome = "no error";
    try {
      const agent = new Agent({
        id: "spike-c5",
        name: "spike-c5",
        instructions: "You are a spike agent.",
        model: model as unknown as LanguageModelV2,
        skills: [goodDir, badDir],
      });
      await agent.generate("hi");
    } catch (err) {
      outcome = `threw: ${String(err).slice(0, 160)}`;
    }
    const prompt = JSON.stringify(model.calls[0]?.options.prompt ?? []);
    // eslint-disable-next-line no-console
    console.log(
      "UNVALIDATED BAD DIR",
      outcome,
      "bad-in-prompt:",
      prompt.includes("wrong-name"),
      "good-in-prompt:",
      prompt.includes("haiku-style"),
    );
  });

  it("(4) no command-execution tool is exposed unless opted in", async () => {
    const model = new FakeChatModel(() => ({ kind: "text", text: "ok" }));
    const agent = new Agent({
      id: "spike-c4",
      name: "spike-c4",
      instructions: "You are a spike agent.",
      model: model as unknown as LanguageModelV2,
      skills: [goodDir],
    });
    await agent.generate("hi");
    const names = (model.calls[0]?.options.tools ?? []).map((t) => t.name);
    // eslint-disable-next-line no-console
    console.log("TOOLS WITH SKILLS ONLY", names);
    expect(names.some((n) => /exec|shell|bash|command|run/i.test(n))).toBe(false);
  });
});
