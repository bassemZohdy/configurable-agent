/**
 * Skills and tools capabilities: the skill catalog (directories plus synced Git registries) and
 * the MCP tool servers.
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RegistryDir } from "../adapters/skills/discover.js";
import { createSkillsManager, type SkillsManager } from "../adapters/skills/manager.js";
import { syncRegistries } from "../adapters/skills/registries.js";
import { McpToolProvider, McpToolRegistry } from "../adapters/tools/mcp.js";
import type { Config } from "../config/schema.js";
import type { Logger } from "../core/ports.js";
import { StartupError } from "../core/resilience.js";
import { errorText, type Runtime } from "./runtime.js";

/** Time limit for each git invocation when syncing registries, in milliseconds (not a schema setting). */
export const GIT_TIMEOUT_MS = 120000;
/** Directory under the data directory that holds synced registries. */
const REGISTRY_DIR = "skills-registries";

/** Skills capability: the manager and the mutable options it re-reads on reload. */
export interface SkillsComponents {
  /** Holds the catalog and re-runs discovery. */
  manager: SkillsManager;
  /** Options passed to the manager. Reload updates `dirs` and `registryDirs` in place. */
  options: { dirs: string[]; registryDirs: RegistryDir[]; logger: Logger };
}

/**
 * Builds the skills capability: syncs registries (when any are configured), then loads the catalog.
 *
 * @param rt runtime
 * @returns the manager and its options
 * @throws StartupError with setting `git` when registries need git and it is missing
 * @throws StartupError from a missing skill directory or a failed registry sync
 */
export async function buildSkills(rt: Runtime): Promise<SkillsComponents> {
  const cfg = rt.config;
  const logger = rt.logger.child({ component: "skills" });
  const registryDirs = await syncFor(rt, cfg);
  const dirs = rt.skillDirsOptional
    ? await presentDirs(cfg.skills.dirs, logger)
    : [...cfg.skills.dirs];
  const options = { dirs, registryDirs, logger };
  const manager = await createSkillsManager(options);
  publishSkills(rt, manager);
  return { manager, options };
}

/**
 * Keeps the default skills folders that exist. Used only when `skills.dirs` is the built-in
 * default: an absent default folder means no local skills, not a failed start.
 *
 * @param dirs the default folders
 * @param logger receives a line for each folder that is skipped
 * @returns the folders that exist
 */
async function presentDirs(dirs: readonly string[], logger: Logger): Promise<string[]> {
  const present: string[] = [];
  for (const dir of dirs) {
    if (await isDirectory(dir)) {
      present.push(dir);
    } else {
      logger.info("default skills folder is absent; skipped", { dir });
    }
  }
  return present;
}

/**
 * Tells whether a path is an existing directory.
 *
 * @param path the path to check
 * @returns true for a directory, false for anything else including a missing path
 */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Syncs the configured registries, after confirming git exists. Returns no directories when none
 * are configured.
 *
 * @param rt runtime
 * @param cfg configuration to apply
 * @returns the registry directories to scan
 * @throws StartupError when git is missing or a registry fails
 */
export async function syncFor(rt: Runtime, cfg: Config): Promise<RegistryDir[]> {
  if (cfg.skills.registries.length === 0) {
    return [];
  }
  await assertGit();
  return syncRegistries({
    registries: cfg.skills.registries,
    cacheDir: join(cfg.state.dataDir, REGISTRY_DIR),
    timeoutMs: GIT_TIMEOUT_MS,
    logger: rt.logger.child({ component: "skills" }),
  });
}

/**
 * Confirms that the `git` executable runs.
 *
 * @throws StartupError with setting `git` when it cannot be run
 */
async function assertGit(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile("git", ["--version"], (error) => (error ? reject(error) : resolve()));
  }).catch((cause: unknown) => {
    throw new StartupError("skills", "git", cause);
  });
}

/**
 * Writes the `skills` capability from the current catalog. Skipped skills degrade the capability.
 *
 * @param rt runtime
 * @param manager the skills manager
 */
export function publishSkills(rt: Runtime, manager: SkillsManager): void {
  const catalog = manager.catalog();
  const loaded = catalog.loaded.length;
  const skipped = catalog.skipped.length;
  const details = { loaded, skipped };
  const base = {
    desired: `dirs(${rt.config.skills.dirs.length})`,
    active: `loaded(${loaded})`,
    details,
  };
  if (skipped > 0) {
    rt.status.set("skills", {
      ...base,
      state: "degraded",
      reasons: [`${skipped} skill(s) skipped; see the skipped list in /capabilities`],
    });
    return;
  }
  rt.status.set("skills", { ...base, state: "ok", reasons: [] });
}

/**
 * Applies changed skill settings on reload. A failed registry sync keeps the previous catalog and
 * is logged; it never throws.
 *
 * @param rt runtime
 * @param skills the skills capability
 * @param next the configuration being applied
 * @returns resolves when the catalog has been refreshed or kept
 */
export async function reloadSkills(
  rt: Runtime,
  skills: SkillsComponents,
  next: Config,
): Promise<{ added: number; removed: number; skipped: number } | undefined> {
  try {
    if (registriesChanged(rt.config, next)) {
      skills.options.registryDirs = await syncFor(rt, next);
    }
  } catch (error) {
    rt.logger.error("skill registry sync failed; keeping the previous catalog", {
      error: errorText(error),
    });
    return undefined;
  }
  skills.options.dirs = [...next.skills.dirs];
  const diff = await skills.manager.reload();
  publishSkills(rt, skills.manager);
  return { added: diff.added.length, removed: diff.removed.length, skipped: diff.skipped.length };
}

/**
 * Tells whether the registry list (ids, URLs or refs) differs between two configurations.
 *
 * @param before the configuration in effect
 * @param after the candidate
 * @returns true when the registries differ
 */
function registriesChanged(before: Config, after: Config): boolean {
  return !isDeepStrictEqual(before.skills.registries, after.skills.registries);
}

/**
 * Starts one MCP provider per configured server and returns the registry.
 *
 * @param rt runtime
 * @returns the started registry
 * @throws StartupError naming the server when it cannot be reached
 */
export async function buildTools(rt: Runtime): Promise<McpToolRegistry> {
  const servers = rt.config.tools.mcp;
  const logger = rt.logger.child({ component: "mcp" });
  rt.status.set("tools", {
    desired: servers.length === 0 ? "none" : `mcp(${servers.length})`,
    active: "none",
    state: "ok",
    reasons: [],
  });
  const providers = servers.map((server) => new McpToolProvider({ server, logger }));
  const registry = new McpToolRegistry({ providers, status: rt.status, logger: rt.logger });
  rt.stack.add("tools", () => registry.closeAll());
  await registry.startAll();
  return registry;
}
