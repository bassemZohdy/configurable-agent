import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { assertSkillDirsExist, discoverSkills } from "../../../src/adapters/skills/discover.js";
import { StartupError } from "../../../src/core/resilience.js";
import { recordingLogger, skillMd, tempDir, writeSkill } from "../../helpers/skill-fixtures.js";

let root: string;
let other: string;

beforeEach(async () => {
  root = await tempDir("discover-skills-");
  other = await tempDir("discover-other-");
});

describe("discoverSkills", () => {
  it("loads valid skills with their name, description, dir and source", async () => {
    const dir = await writeSkill(root, "haiku-style", skillMd("haiku-style", "Poetic answers."));
    const { logger } = recordingLogger();
    const catalog = await discoverSkills({ dirs: [root], logger });
    expect(catalog.skipped).toEqual([]);
    expect(catalog.loaded).toEqual([
      { name: "haiku-style", description: "Poetic answers.", dir, source: root },
    ]);
  });

  it("ignores folders without SKILL.md silently", async () => {
    await mkdir(join(root, "not-a-skill"));
    await writeFile(join(root, "README.md"), "not a folder");
    const { logger, records } = recordingLogger();
    const catalog = await discoverSkills({ dirs: [root], logger });
    expect(catalog).toEqual({ loaded: [], skipped: [] });
    expect(records).toEqual([]);
  });

  it("skips invalid skills with reasons while valid siblings still load", async () => {
    await writeSkill(root, "good-one", skillMd("good-one"));
    const broken = await writeSkill(root, "broken", "# no frontmatter\n");
    await writeSkill(root, "wrong-name", skillMd("another-name"));
    const { logger, records } = recordingLogger();
    const catalog = await discoverSkills({ dirs: [root], logger });
    expect(catalog.loaded.map((s) => s.name)).toEqual(["good-one"]);
    expect(catalog.skipped.map((s) => s.dir)).toContain(broken);
    expect(catalog.skipped).toHaveLength(2);
    for (const skip of catalog.skipped) {
      expect(skip.source).toBe(root);
      expect(skip.reasons.length).toBeGreaterThan(0);
    }
    expect(records.some((r) => r.level === "warn")).toBe(true);
  });

  it("keeps the first skill when names collide across dirs, and skips the later one", async () => {
    const first = await writeSkill(root, "shared", skillMd("shared", "from first"));
    const second = await writeSkill(other, "shared", skillMd("shared", "from second"));
    const { logger } = recordingLogger();
    const catalog = await discoverSkills({ dirs: [root, other], logger });
    expect(catalog.loaded).toEqual([
      { name: "shared", description: "from first", dir: first, source: root },
    ]);
    expect(catalog.skipped).toEqual([
      { dir: second, source: other, reasons: [expect.stringContaining("duplicate name")] },
    ]);
  });

  it("lets directories win over registries, and registries in declared order", async () => {
    await writeSkill(root, "same", skillMd("same", "dir"));
    const regA = await tempDir("registry-a-");
    const regB = await tempDir("registry-b-");
    await writeSkill(regA, "same", skillMd("same", "registry a"));
    await writeSkill(regB, "same", skillMd("same", "registry b"));
    await writeSkill(regB, "only-b", skillMd("only-b", "b only"));
    const { logger } = recordingLogger();
    const catalog = await discoverSkills({
      dirs: [root],
      registryDirs: [
        { id: "a", dir: regA },
        { id: "b", dir: regB },
      ],
      logger,
    });
    expect(catalog.loaded.map((s) => [s.name, s.source])).toEqual([
      ["only-b", "registry:b"],
      ["same", root],
    ]);
    expect(catalog.skipped.map((s) => s.source)).toEqual(["registry:a", "registry:b"]);
  });

  it("returns loaded and skipped lists sorted for stability", async () => {
    await writeSkill(root, "zeta", skillMd("zeta"));
    await writeSkill(root, "alpha", skillMd("alpha"));
    await writeSkill(root, "mid", skillMd("mid"));
    const { logger } = recordingLogger();
    const catalog = await discoverSkills({ dirs: [root], logger });
    expect(catalog.loaded.map((s) => s.name)).toEqual(["alpha", "mid", "zeta"]);
  });

  it("logs and yields no skills for a root that cannot be read, instead of throwing", async () => {
    const { logger, records } = recordingLogger();
    const catalog = await discoverSkills({ dirs: [join(root, "absent")], logger });
    expect(catalog).toEqual({ loaded: [], skipped: [] });
    expect(records.some((r) => r.level === "error")).toBe(true);
  });
});

describe("assertSkillDirsExist", () => {
  it("resolves when every directory exists", async () => {
    await expect(assertSkillDirsExist([root, other])).resolves.toBeUndefined();
  });

  it("throws StartupError for a missing directory", async () => {
    const missing = join(root, "missing");
    const err = await assertSkillDirsExist([root, missing]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect(err).toMatchObject({ port: "skills", setting: "SKILLS_DIRS" });
    expect((err as Error).message).toContain(missing);
  });

  it("throws StartupError when a configured path is a file, not a directory", async () => {
    const file = join(root, "a-file");
    await writeFile(file, "x");
    await expect(assertSkillDirsExist([file])).rejects.toBeInstanceOf(StartupError);
  });
});
