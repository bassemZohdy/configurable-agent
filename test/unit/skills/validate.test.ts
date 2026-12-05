import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateSkillDir } from "../../../src/adapters/skills/validate.js";
import { skillMd, tempDir, writeSkill } from "../../helpers/skill-fixtures.js";

let root: string;

beforeEach(async () => {
  root = await tempDir("validate-skill-");
});

afterEach(() => {
  // Temporary directories are reclaimed by the OS.
});

/** Writes a skill folder named `folder` with the given SKILL.md text and returns its path. */
async function skill(folder: string, content: string): Promise<string> {
  return writeSkill(root, folder, content);
}

describe("validateSkillDir", () => {
  it("accepts a valid skill and returns its name and description", async () => {
    const dir = await skill("pdf-tools", skillMd("pdf-tools", "Use when working with PDFs."));
    const result = await validateSkillDir(dir);
    expect(result).toEqual({
      ok: true,
      info: { name: "pdf-tools", description: "Use when working with PDFs." },
    });
  });

  it("reports a missing SKILL.md", async () => {
    await mkdir(join(root, "empty-folder"));
    const result = await validateSkillDir(join(root, "empty-folder"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/SKILL\.md.*(missing|not found)/i);
  });

  it("reports an empty SKILL.md", async () => {
    const dir = await skill("empty-file", "");
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/empty/i);
  });

  it("reports a SKILL.md without frontmatter", async () => {
    const dir = await skill("no-frontmatter", "# Just a heading\n\nNo metadata here.\n");
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("reports malformed YAML frontmatter without throwing", async () => {
    const dir = await skill(
      "bad-yaml",
      "---\nname: bad-yaml\ndescription: [unterminated\n---\n# Bad\n",
    );
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/yaml|frontmatter|parse/i);
  });

  it("reports a name that does not match the folder name", async () => {
    const dir = await skill("folder-name", skillMd("other-name"));
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/folder|match/i);
  });

  it.each([
    ["uppercase letters", "Bad-Name"],
    ["underscores", "bad_name"],
    ["a leading hyphen", "-bad"],
    ["a trailing hyphen", "bad-"],
    ["a double hyphen", "bad--name"],
  ])("reports a name with %s", async (_label, name) => {
    const dir = await skill(name, skillMd(name));
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("reports a name longer than 64 characters", async () => {
    const name = "a".repeat(65);
    const dir = await skill(name, skillMd(name));
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
  });

  it("reports a description longer than 1024 characters", async () => {
    const dir = await skill("long-desc", skillMd("long-desc", "x".repeat(1025)));
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/description/i);
  });

  it("reports a missing description", async () => {
    const dir = await skill("no-desc", "---\nname: no-desc\n---\n# No description\n");
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/description/i);
  });

  it("reports an empty description", async () => {
    const dir = await skill("empty-desc", "---\nname: empty-desc\ndescription: ''\n---\n# X\n");
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
  });

  it("reports a compatibility field longer than 500 characters", async () => {
    const dir = await skill(
      "compat",
      `---\nname: compat\ndescription: ok\ncompatibility: ${"c".repeat(501)}\n---\n# C\n`,
    );
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
  });

  it("accepts optional license, metadata and allowed-tools fields", async () => {
    const dir = await skill(
      "full-meta",
      "---\nname: full-meta\ndescription: ok\nlicense: MIT\nmetadata:\n  owner: team\nallowed-tools: Read\n---\n# F\n",
    );
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(true);
  });

  it("collects every reason instead of stopping at the first", async () => {
    const dir = await skill("Wrong_Name", "---\nname: other\n---\n# Two problems\n");
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.length).toBeGreaterThan(1);
  });

  it("reports an unreadable SKILL.md without throwing", async () => {
    // A directory where the file should be makes every read fail deterministically.
    const dir = join(root, "unreadable");
    await mkdir(join(dir, "SKILL.md"), { recursive: true });
    const result = await validateSkillDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.join("\n")).toMatch(/unreadable/i);
  });
});
