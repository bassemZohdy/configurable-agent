import { chmodSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSkillScriptTool } from "../../../src/adapters/skills/script-tool.js";
import type { AgentTool, SkillCatalog, SkillInfo } from "../../../src/core/ports.js";
import { recordingLogger, skillMd, tempDir, writeSkill } from "../../helpers/skill-fixtures.js";

interface ScriptResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

const OUTPUT_CAP = 64 * 1024;

let root: string;
let skillDir: string;
let skillInfo: SkillInfo;
let catalog: SkillCatalog;
let allowed: string[];
let timeoutMs: number;
const savedEnv = { ...process.env };

/** Builds the tool wired to the mutable fixtures above. */
function buildTool(): AgentTool {
  const { logger } = recordingLogger();
  return createSkillScriptTool({
    catalog: () => catalog,
    allow: () => allowed,
    timeoutMs: () => timeoutMs,
    logger,
    tmpDir: root,
  });
}

/** Runs the tool and returns its typed result. */
async function run(args: unknown): Promise<ScriptResult> {
  return (await buildTool().execute(args, {})) as ScriptResult;
}

/** Writes an executable script into the skill's scripts folder. */
async function script(name: string, body: string, mode = 0o755): Promise<string> {
  const file = join(skillDir, "scripts", name);
  await mkdir(join(skillDir, "scripts"), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, mode);
  return file;
}

beforeEach(async () => {
  root = await tempDir("script-tool-");
  skillDir = await writeSkill(root, "runner", skillMd("runner"));
  skillInfo = { name: "runner", description: "Runs things.", dir: skillDir, source: root };
  catalog = { loaded: [skillInfo], skipped: [] };
  allowed = ["runner"];
  timeoutMs = 5_000;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

describe("createSkillScriptTool metadata", () => {
  it("is named run_skill_script, has side effects and a strict input schema", () => {
    const tool = buildTool();
    expect(tool.name).toBe("run_skill_script");
    expect(tool.sideEffects).toBe(true);
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["skill", "script"],
    });
    expect(Object.keys((tool.inputSchema as { properties: object }).properties).sort()).toEqual([
      "args",
      "script",
      "skill",
    ]);
  });
});

describe("run_skill_script refusals", () => {
  it("runs an allowlisted .sh script and returns its output", async () => {
    await script("hello.sh", 'echo "hello $1"\n');
    const result = await run({ skill: "runner", script: "hello.sh", args: ["world"] });
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "hello world\n",
      timedOut: false,
      truncated: false,
    });
  });

  it("refuses a skill that is not loaded", async () => {
    await expect(run({ skill: "ghost", script: "x.sh" })).rejects.toThrow(/not loaded/);
  });

  it("refuses a loaded skill that is not in the allowlist", async () => {
    await script("hello.sh", "echo hi\n");
    allowed = [];
    await expect(run({ skill: "runner", script: "hello.sh" })).rejects.toThrow(
      /script execution is disabled for this skill/,
    );
  });

  it("takes allowlist changes effect without recreating the tool", async () => {
    await script("hello.sh", "echo live\n");
    const tool = buildTool();
    allowed = [];
    await expect(tool.execute({ skill: "runner", script: "hello.sh" }, {})).rejects.toThrow(
      /disabled/,
    );
    allowed = ["runner"];
    const result = (await tool.execute(
      { skill: "runner", script: "hello.sh" },
      {},
    )) as ScriptResult;
    expect(result.stdout).toBe("live\n");
    allowed = [];
    await expect(tool.execute({ skill: "runner", script: "hello.sh" }, {})).rejects.toThrow(
      /disabled/,
    );
  });

  it("refuses a path that traverses out of scripts/", async () => {
    await writeFileSync(join(skillDir, "SECRET.sh"), "echo leaked\n");
    await expect(run({ skill: "runner", script: "../SECRET.sh" })).rejects.toThrow(/escape/);
  });

  it("refuses an absolute path outside scripts/", async () => {
    const outside = join(root, "outside.sh");
    writeFileSync(outside, "echo leaked\n");
    await expect(run({ skill: "runner", script: outside })).rejects.toThrow(/escape/);
  });

  it("refuses a symlink inside scripts/ that points outside the skill", async () => {
    const outside = join(root, "outside.sh");
    writeFileSync(outside, "echo leaked\n");
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    symlinkSync(outside, join(skillDir, "scripts", "link.sh"));
    await expect(run({ skill: "runner", script: "link.sh" })).rejects.toThrow(/escape/);
  });

  it("refuses a missing script", async () => {
    await expect(run({ skill: "runner", script: "nope.sh" })).rejects.toThrow(/not found|missing/i);
  });

  it("refuses a path that is a directory rather than a regular file", async () => {
    await mkdir(join(skillDir, "scripts", "folder.sh"), { recursive: true });
    await expect(run({ skill: "runner", script: "folder.sh" })).rejects.toThrow(/regular file/);
  });

  it("refuses an extension with no interpreter when the file is not executable", async () => {
    await script("tool.xyz", "data\n", 0o644);
    await expect(run({ skill: "runner", script: "tool.xyz" })).rejects.toThrow(/not executable/);
  });

  it("runs an executable file with no known extension directly", async () => {
    await script("direct", "#!/bin/sh\necho direct\n", 0o755);
    const result = await run({ skill: "runner", script: "direct" });
    expect(result.stdout).toBe("direct\n");
  });

  it("validates the input shape", async () => {
    await expect(run({ skill: "runner" })).rejects.toThrow();
  });
});

describe("run_skill_script execution", () => {
  it("runs .js and .mjs files with the Node executable and passes args", async () => {
    await script("show.mjs", "console.log(process.argv.slice(2).join(','));\n");
    const result = await run({ skill: "runner", script: "show.mjs", args: ["a", "b"] });
    expect(result.stdout).toBe("a,b\n");
  });

  it("runs .py files with python3", async () => {
    await script("show.py", "import sys\nprint(sys.argv[1])\n");
    const result = await run({ skill: "runner", script: "show.py", args: ["py"] });
    expect(result).toMatchObject({ exitCode: 0, stdout: "py\n" });
  });

  it("uses the skill directory as the working directory", async () => {
    await script("where.sh", "pwd -P\n");
    const result = await run({ skill: "runner", script: "where.sh" });
    expect(result.stdout.trim()).toBe(await realpath(skillDir));
  });

  it("passes only a minimal environment to the script", async () => {
    process.env.TOOL_TEST_SECRET = "do-not-leak";
    await script("env.sh", "env\n");
    const result = await run({ skill: "runner", script: "env.sh" });
    expect(result.stdout).not.toContain("TOOL_TEST_SECRET");
    expect(result.stdout).toContain("PATH=");
  });

  it("returns a non-zero exit code and stderr without throwing", async () => {
    await script("fail.sh", "echo oops >&2\nexit 3\n");
    const result = await run({ skill: "runner", script: "fail.sh" });
    expect(result).toMatchObject({ exitCode: 3, stderr: "oops\n", timedOut: false });
  });

  it("kills a script that exceeds the timeout, including its child processes", async () => {
    timeoutMs = 300;
    await script("slow.sh", "sleep 30 &\nsleep 30\n");
    const started = Date.now();
    const result = await run({ skill: "runner", script: "slow.sh" });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("caps stdout and stderr at 64 KiB and flags truncation", async () => {
    await script(
      "noisy.sh",
      "head -c 200000 /dev/zero | tr '\\0' 'a'\nhead -c 200000 /dev/zero | tr '\\0' 'b' >&2\n",
    );
    const result = await run({ skill: "runner", script: "noisy.sh" });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(OUTPUT_CAP);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(OUTPUT_CAP);
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(0);
  });

  it("reports truncated false for small output", async () => {
    await script("small.sh", "echo small\n");
    const result = await run({ skill: "runner", script: "small.sh" });
    expect(result.truncated).toBe(false);
  });
});
