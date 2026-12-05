import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger, SkillCatalog, SkillInfo, SkippedSkill } from "../../core/ports.js";
import { StartupError } from "../../core/resilience.js";
import { validateSkillDir } from "./validate.js";

/** A synced Git registry and the local directory holding its skills. */
export interface RegistryDir {
  /** Registry id from configuration. */
  id: string;
  /** Local directory containing the registry's skill folders. */
  dir: string;
}

/** Options for {@link discoverSkills}. */
export interface DiscoverOptions {
  /** Skill roots from `skills.dirs`, in priority order. */
  dirs: string[];
  /** Registry roots, searched after `dirs`, in declared order. */
  registryDirs?: RegistryDir[];
  /** Receives warnings about skipped skills and unreadable roots. */
  logger: Logger;
}

/**
 * Finds every skill under the configured roots and validates it.
 *
 * Each root's immediate subfolders are candidates. Folders without SKILL.md are ignored;
 * folders with an invalid SKILL.md are listed as skipped. When two skills share a name,
 * the first one wins (directories in order, then registries) and later ones are skipped.
 * A root that cannot be read is logged and contributes nothing; it never throws.
 *
 * @param opts Roots, registries and logger.
 * @returns Loaded and skipped skills, each sorted for stable output.
 */
export async function discoverSkills(opts: DiscoverOptions): Promise<SkillCatalog> {
  const roots = [
    ...opts.dirs.map((dir) => ({ dir, source: dir })),
    ...(opts.registryDirs ?? []).map((r) => ({ dir: r.dir, source: `registry:${r.id}` })),
  ];
  const loaded = new Map<string, SkillInfo>();
  const skipped: SkippedSkill[] = [];
  for (const root of roots) {
    for (const folder of await listSkillFolders(root.dir, opts.logger)) {
      const result = await validateSkillDir(folder);
      if (!result.ok) {
        skipped.push({ dir: folder, source: root.source, reasons: result.reasons });
        opts.logger.warn("skill skipped", { dir: folder, reasons: result.reasons });
        continue;
      }
      const existing = loaded.get(result.info.name);
      if (existing !== undefined) {
        const reason = `duplicate name "${result.info.name}" already loaded from ${existing.dir}`;
        skipped.push({ dir: folder, source: root.source, reasons: [reason] });
        opts.logger.warn("skill skipped", { dir: folder, reasons: [reason] });
        continue;
      }
      loaded.set(result.info.name, {
        name: result.info.name,
        description: result.info.description,
        dir: folder,
        source: root.source,
      });
    }
  }
  return {
    loaded: [...loaded.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skipped: skipped.sort((a, b) => a.dir.localeCompare(b.dir)),
  };
}

/**
 * Verifies that each configured skill root is an existing directory.
 * @param dirs Skill roots from configuration.
 * @throws StartupError with setting `SKILLS_DIRS` for the first missing or unreadable root.
 */
export async function assertSkillDirsExist(dirs: string[]): Promise<void> {
  for (const dir of dirs) {
    try {
      const info = await stat(dir);
      if (!info.isDirectory()) {
        throw new Error(`${dir} is not a directory`);
      }
      await readdir(dir);
    } catch (err) {
      const cause =
        err instanceof Error ? new Error(`${dir}: ${err.message}`, { cause: err }) : err;
      throw new StartupError("skills", "SKILLS_DIRS", cause);
    }
  }
}

/**
 * Lists the immediate subfolders of a root that contain a SKILL.md file.
 * Hidden folders such as `.git` are skipped. An unreadable root is logged and yields none.
 * @param root Directory to scan.
 * @param logger Receives an error when the root cannot be read.
 * @returns Absolute folder paths, sorted by name.
 */
async function listSkillFolders(root: string, logger: Logger): Promise<string[]> {
  let entries: string[];
  try {
    entries = (await readdir(root, { withFileTypes: true }))
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch (err) {
    logger.error("skills root unreadable", { dir: root, error: String(err) });
    return [];
  }
  const folders: string[] = [];
  for (const name of entries) {
    const folder = join(root, name);
    if (await hasSkillFile(folder)) {
      folders.push(folder);
    }
  }
  return folders;
}

/**
 * Checks whether a folder holds a SKILL.md entry.
 * @param folder Folder to check.
 * @returns True when SKILL.md exists in the folder.
 */
async function hasSkillFile(folder: string): Promise<boolean> {
  try {
    await stat(join(folder, "SKILL.md"));
    return true;
  } catch {
    return false;
  }
}
