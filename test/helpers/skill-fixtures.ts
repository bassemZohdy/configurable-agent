/**
 * Shared test fixtures for skills and tools: a recording logger and helpers that write
 * skill folders into a temporary directory.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogFields, Logger, LogLevel } from "../../src/core/ports.js";

/** One record captured by {@link recordingLogger}. */
export interface LogRecord {
  level: LogLevel;
  msg: string;
  fields?: LogFields;
}

/**
 * Logger that keeps every record for assertions.
 * @returns The logger and the list it appends to.
 */
export function recordingLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const log =
    (level: LogLevel) =>
    (msg: string, fields?: LogFields): void => {
      records.push({ level, msg, fields });
    };
  const logger: Logger = {
    debug: log("debug"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    child: () => logger,
    setLevel: () => undefined,
  };
  return { logger, records };
}

/**
 * Builds a valid SKILL.md body for a skill name.
 * @param name Skill name, also the folder name.
 * @param description Description written into the frontmatter.
 * @returns The Markdown document text.
 */
export function skillMd(name: string, description = `Use when testing ${name}.`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n\nBody text for ${name}.\n`;
}

/**
 * Creates a fresh temporary directory.
 * @param prefix Prefix for the directory name.
 * @returns Absolute path of the new directory.
 */
export async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/**
 * Writes `<root>/<folder>/SKILL.md` and creates the folder first.
 * @param root Directory that holds the skill folders.
 * @param folder Folder name of the skill.
 * @param content Full SKILL.md text.
 * @returns Absolute path of the skill folder.
 */
export async function writeSkill(root: string, folder: string, content: string): Promise<string> {
  const dir = join(root, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), content, "utf8");
  return dir;
}
