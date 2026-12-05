import { spawn } from "node:child_process";
import { access, constants, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { AgentTool, Logger, SkillCatalog, SkillInfo } from "../../core/ports.js";

/** Largest stdout and, separately, stderr kept from one script run. */
const OUTPUT_CAP_BYTES = 64 * 1024;
/** Tool name the model sees. */
const TOOL_NAME = "run_skill_script";

const InputSchema = z
  .object({
    skill: z.string().min(1),
    script: z.string().min(1),
    args: z.array(z.string()).optional(),
  })
  .strict();

/** Result of one script run. */
export interface ScriptResult {
  /** Exit code, or null when the process was killed by a signal. */
  exitCode: number | null;
  /** Standard output, capped at 64 KiB. */
  stdout: string;
  /** Standard error, capped at 64 KiB. */
  stderr: string;
  /** True when the timeout expired and the process group was killed. */
  timedOut: boolean;
  /** True when stdout or stderr exceeded the cap and was cut. */
  truncated: boolean;
}

/** Options for {@link createSkillScriptTool}. Getters are read on every call. */
export interface SkillScriptToolOptions {
  /** Current skill catalog. */
  catalog: () => SkillCatalog;
  /** Skill names allowed to run scripts (`skills.scripts.allow`). */
  allow: () => string[];
  /** Time limit per run in milliseconds (`skills.scripts.timeoutMs`). */
  timeoutMs: () => number;
  /** Receives run records. */
  logger: Logger;
  /** Value for TMPDIR in the script environment; defaults to the OS temp directory. */
  tmpDir?: string;
}

/**
 * Creates the `run_skill_script` tool. It runs a script from a loaded skill's `scripts/`
 * folder, and only when that skill is allowlisted. It never uses a shell.
 *
 * Refusals (unknown skill, disabled skill, path escape, missing or non-file target,
 * no usable interpreter) throw an Error with an explicit message.
 *
 * @param opts Catalog, allowlist and timeout getters, logger and optional TMPDIR.
 * @returns The tool, ready to register with the agent.
 */
export function createSkillScriptTool(opts: SkillScriptToolOptions): AgentTool {
  return {
    name: TOOL_NAME,
    description:
      "Runs a script from a skill's scripts/ folder. Only allowlisted skills may run scripts. " +
      "Returns exit code, stdout, stderr, and whether the run timed out or output was truncated.",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string", description: "Name of a loaded skill." },
        script: {
          type: "string",
          description: "Path of the script relative to the skill's scripts/ folder.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments for the script.",
        },
      },
      required: ["skill", "script"],
      additionalProperties: false,
    },
    sideEffects: true,
    source: "skills",
    execute: async (args: unknown, ctx) => {
      const input = parseInput(args);
      const skill = findSkill(opts.catalog(), input.skill);
      if (skill === undefined) {
        throw new Error(`skill "${input.skill}" is not loaded`);
      }
      if (!opts.allow().includes(skill.name)) {
        throw new Error(
          `script execution is disabled for this skill ("${skill.name}"); add it to skills.scripts.allow`,
        );
      }
      const target = await resolveScript(skill.dir, input.script);
      const invocation = await interpreterFor(target, input.args ?? []);
      opts.logger.info("running skill script", { skill: skill.name, script: input.script });
      const result = await runProcess({
        file: invocation.file,
        args: invocation.args,
        cwd: skill.dir,
        env: minimalEnv(opts.tmpDir),
        timeoutMs: opts.timeoutMs(),
        signal: ctx.signal,
      });
      opts.logger.info("skill script finished", {
        skill: skill.name,
        script: input.script,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
      });
      return result;
    },
  };
}

/**
 * Validates the tool input.
 * @param args Raw arguments from the model.
 * @returns The parsed input.
 * @throws Error describing the invalid fields.
 */
function parseInput(args: unknown): z.infer<typeof InputSchema> {
  const parsed = InputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(
      `invalid run_skill_script input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return parsed.data;
}

/**
 * Finds a loaded skill by name.
 * @param catalog Current catalog.
 * @param name Skill name.
 * @returns The skill, or undefined when it is not loaded.
 */
function findSkill(catalog: SkillCatalog, name: string): SkillInfo | undefined {
  return catalog.loaded.find((s) => s.name === name);
}

/**
 * Resolves a script path inside `<skillDir>/scripts/`, following symlinks.
 * @param skillDir Skill folder.
 * @param script Path relative to scripts/.
 * @returns The real path of the script, which is a regular file inside scripts/.
 * @throws Error when the path escapes scripts/, is missing, or is not a regular file.
 */
async function resolveScript(skillDir: string, script: string): Promise<string> {
  const scriptsRoot = join(skillDir, "scripts");
  const lexical = resolve(scriptsRoot, script);
  if (isAbsolute(script) || !isInside(scriptsRoot, lexical)) {
    throw new Error(`script "${script}" escapes the skill's scripts/ folder`);
  }
  const scriptsReal = await realpathOrFail(scriptsRoot, script);
  const targetReal = await realpathOrFail(lexical, script);
  if (!isInside(scriptsReal, targetReal)) {
    throw new Error(`script "${script}" escapes the skill's scripts/ folder through a symlink`);
  }
  if (!(await stat(targetReal)).isFile()) {
    throw new Error(`script "${script}" is not a regular file`);
  }
  return targetReal;
}

/**
 * Resolves a path with realpath, mapping failure to a "not found" error.
 * @param path Path to resolve.
 * @param script Script name for the message.
 * @returns The real path.
 */
async function realpathOrFail(path: string, script: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    throw new Error(`script "${script}" not found`);
  }
}

/**
 * Checks that `child` is strictly inside `root`.
 * @param root Containing directory.
 * @param child Path to test.
 * @returns True when child is below root.
 */
function isInside(root: string, child: string): boolean {
  const rel = relative(root, child);
  if (rel === "" || isAbsolute(rel)) {
    return false;
  }
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Chooses the program and arguments from the file extension. Unknown extensions run the
 * file itself, which requires the executable bit.
 * @param file Real path of the script.
 * @param args Arguments from the model.
 * @returns Program and full argument list.
 * @throws Error when the file is neither a known interpreter target nor executable.
 */
async function interpreterFor(
  file: string,
  args: string[],
): Promise<{ file: string; args: string[] }> {
  switch (extname(file).toLowerCase()) {
    case ".sh":
      return { file: "sh", args: [file, ...args] };
    case ".py":
      return { file: "python3", args: [file, ...args] };
    case ".js":
    case ".mjs":
      return { file: process.execPath, args: [file, ...args] };
    default:
      if (!(await isExecutable(file))) {
        throw new Error(
          `script "${file}" is not executable and has no known interpreter (.sh, .py, .js, .mjs)`,
        );
      }
      return { file, args };
  }
}

/**
 * Checks the executable bit for the current user.
 * @param file File to check.
 * @returns True when the file can be executed.
 */
async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds the script environment: PATH, HOME and TMPDIR only.
 * @param tmpDir Value for TMPDIR; falls back to the OS temp directory.
 * @returns Environment for the child process.
 */
function minimalEnv(tmpDir: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: tmpDir ?? tmpdir(),
  };
  if (process.env.HOME !== undefined) {
    env.HOME = process.env.HOME;
  }
  return env;
}

/** Inputs for {@link runProcess}. */
interface RunOptions {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Runs a program without a shell in its own process group, collecting capped output.
 * On timeout or abort the whole group is killed, so child processes cannot outlive it.
 * @param opts Program, arguments, working directory, environment and limits.
 * @returns The run result. Spawn failures reject.
 */
function runProcess(opts: RunOptions): Promise<ScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.file, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout = new CappedOutput(OUTPUT_CAP_BYTES);
    const stderr = new CappedOutput(OUTPUT_CAP_BYTES);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    let timedOut = false;
    const killGroup = (): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group already exited.
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    const onAbort = (): void => killGroup();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      finish();
      reject(err);
    });
    child.on("close", (exitCode) => {
      finish();
      resolve({
        exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        truncated: stdout.truncated || stderr.truncated,
      });
    });
  });
}

/** Collects output up to a byte limit and records whether anything was dropped. */
class CappedOutput {
  truncated = false;
  private readonly chunks: Buffer[] = [];
  private size = 0;

  /**
   * @param limit Maximum number of bytes kept.
   */
  constructor(private readonly limit: number) {}

  /**
   * Appends a chunk, keeping only what fits under the limit.
   * @param chunk Bytes read from the process.
   */
  push(chunk: Buffer): void {
    const room = this.limit - this.size;
    if (chunk.length > room) {
      this.truncated = true;
    }
    if (room > 0) {
      const kept = chunk.subarray(0, room);
      this.chunks.push(kept);
      this.size += kept.length;
    }
  }

  /**
   * Returns the kept output as UTF-8 text.
   * @returns The captured text.
   */
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}
