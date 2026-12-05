import type { Logger, SkillCatalog, SkillInfo, SkippedSkill } from "../../core/ports.js";
import { assertSkillDirsExist, discoverSkills, type RegistryDir } from "./discover.js";

/** Options for {@link createSkillsManager}. */
export interface SkillsManagerOptions {
  /** Skill roots from `skills.dirs`. */
  dirs: string[];
  /** Synced registry directories. */
  registryDirs?: RegistryDir[];
  /** Receives discovery warnings. */
  logger: Logger;
}

/** What changed between two discovery runs. */
export interface SkillsDiff {
  /** Skills loaded now that were not loaded before. */
  added: SkillInfo[];
  /** Skills loaded before that are no longer loaded. */
  removed: SkillInfo[];
  /** Skills skipped now whose folder was not skipped before. */
  skipped: SkippedSkill[];
}

/** Holds the current skill catalog and re-runs discovery on demand. */
export interface SkillsManager {
  /** Returns the catalog from the most recent discovery. */
  catalog(): SkillCatalog;
  /**
   * Re-runs discovery and replaces the catalog.
   * @returns The difference from the previous catalog.
   */
  reload(): Promise<SkillsDiff>;
}

/**
 * Creates a skills manager after checking that the configured skill directories exist.
 *
 * @param opts Roots, registry directories and logger.
 * @returns The manager with the initial catalog loaded.
 * @throws StartupError when a configured skill directory is missing or unreadable.
 */
export async function createSkillsManager(opts: SkillsManagerOptions): Promise<SkillsManager> {
  await assertSkillDirsExist(opts.dirs);
  let current = await discoverSkills(opts);
  return {
    catalog: () => current,
    reload: async () => {
      const next = await discoverSkills(opts);
      const diff = diffCatalogs(current, next);
      current = next;
      return diff;
    },
  };
}

/**
 * Compares two catalogs by skill name and skipped folder.
 * @param before Previous catalog.
 * @param after New catalog.
 * @returns Added, removed and newly skipped entries.
 */
function diffCatalogs(before: SkillCatalog, after: SkillCatalog): SkillsDiff {
  const previousNames = new Set(before.loaded.map((s) => s.name));
  const currentNames = new Set(after.loaded.map((s) => s.name));
  const previousSkipped = new Set(before.skipped.map((s) => s.dir));
  return {
    added: after.loaded.filter((s) => !previousNames.has(s.name)),
    removed: before.loaded.filter((s) => !currentNames.has(s.name)),
    skipped: after.skipped.filter((s) => !previousSkipped.has(s.dir)),
  };
}
