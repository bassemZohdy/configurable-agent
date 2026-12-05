import { describe, expect, it } from "vitest";
import { createRuntime } from "../../../src/composition/runtime.js";
import { buildSkills } from "../../../src/composition/skills.js";
import { loadConfig } from "../../../src/config/index.js";
import { StartupError } from "../../../src/core/resilience.js";
import { recordingLogger } from "../../helpers/skill-fixtures.js";

/** Runtime whose skills.dirs is the given list, with the default-optional flag set as given. */
function runtimeWithDirs(dirs: string[] | undefined, optional: boolean) {
  const env = { AUTH_DISABLED: "true" };
  const yaml = dirs === undefined ? undefined : `skills:\n  dirs: [${dirs.join(", ")}]\n`;
  const config = loadConfig({
    argv: [],
    env,
    readFile: () => yaml ?? "",
  }).config;
  const rt = createRuntime(config, recordingLogger().logger);
  rt.skillDirsOptional = optional;
  return rt;
}

describe("buildSkills", () => {
  it("skips a missing default skills folder and starts with no skills", async () => {
    const rt = runtimeWithDirs(undefined, true);
    const skills = await buildSkills(rt);
    expect(skills.manager.catalog().loaded).toEqual([]);
    expect(rt.status.get("skills")?.state).toBe("ok");
  });

  it("still fails for a missing folder that was configured", async () => {
    const rt = runtimeWithDirs(["/definitely/missing/skills"], false);
    const err = await buildSkills(rt).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).setting).toBe("SKILLS_DIRS");
  });

  it("still fails for a missing default folder when it is set explicitly in configuration", async () => {
    const rt = runtimeWithDirs(["/skills"], false);
    const err = await buildSkills(rt).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
  });
});
