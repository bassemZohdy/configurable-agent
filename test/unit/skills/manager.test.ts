import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createSkillsManager } from "../../../src/adapters/skills/manager.js";
import { StartupError } from "../../../src/core/resilience.js";
import { recordingLogger, skillMd, tempDir, writeSkill } from "../../helpers/skill-fixtures.js";

let root: string;

beforeEach(async () => {
  root = await tempDir("skills-manager-");
});

describe("createSkillsManager", () => {
  it("loads the catalog at creation", async () => {
    await writeSkill(root, "alpha", skillMd("alpha"));
    const { logger } = recordingLogger();
    const manager = await createSkillsManager({ dirs: [root], logger });
    expect(manager.catalog().loaded.map((s) => s.name)).toEqual(["alpha"]);
  });

  it("refuses to start when a configured directory is missing", async () => {
    const { logger } = recordingLogger();
    await expect(
      createSkillsManager({ dirs: [join(root, "missing")], logger }),
    ).rejects.toBeInstanceOf(StartupError);
  });

  it("reload reports added, removed and newly skipped skills and updates the catalog", async () => {
    const alpha = await writeSkill(root, "alpha", skillMd("alpha"));
    await writeSkill(root, "beta", skillMd("beta"));
    const { logger } = recordingLogger();
    const manager = await createSkillsManager({ dirs: [root], logger });

    await rm(join(root, "beta"), { recursive: true, force: true });
    await writeSkill(root, "gamma", skillMd("gamma"));
    await writeFile(join(alpha, "SKILL.md"), "# broken now\n");

    const diff = await manager.reload();
    expect(diff.added.map((s) => s.name)).toEqual(["gamma"]);
    expect(diff.removed.map((s) => s.name)).toEqual(["alpha", "beta"]);
    expect(diff.skipped.map((s) => s.dir)).toEqual([alpha]);
    expect(manager.catalog().loaded.map((s) => s.name)).toEqual(["gamma"]);
    expect(manager.catalog().skipped.map((s) => s.dir)).toEqual([alpha]);
  });

  it("reload with no changes returns an empty diff", async () => {
    await writeSkill(root, "alpha", skillMd("alpha"));
    const { logger } = recordingLogger();
    const manager = await createSkillsManager({ dirs: [root], logger });
    expect(await manager.reload()).toEqual({ added: [], removed: [], skipped: [] });
  });

  it("reload treats a root that disappeared as empty and logs an error", async () => {
    await writeSkill(root, "alpha", skillMd("alpha"));
    const { logger, records } = recordingLogger();
    const manager = await createSkillsManager({ dirs: [root], logger });
    await rm(root, { recursive: true, force: true });
    const diff = await manager.reload();
    expect(diff.removed.map((s) => s.name)).toEqual(["alpha"]);
    expect(records.some((r) => r.level === "error")).toBe(true);
  });
});
