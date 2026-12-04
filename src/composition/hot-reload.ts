/**
 * Applies a reloaded configuration to the running service. The decision comes from
 * `config/reload.ts`; this module performs the side effects and never throws, so a bad reload
 * leaves the service on its previous configuration.
 */
import type { LoadedConfig } from "../config/load.js";
import { decideReload } from "../config/reload.js";
import { type Config, ConfigError, diffConfig } from "../config/schema.js";
import type { RagRuntime } from "./rag.js";
import { errorText, type Runtime } from "./runtime.js";
import { reloadSkills, type SkillsComponents } from "./skills.js";

/** Capabilities a reload may touch. */
export interface ReloadTargets {
  /** Runtime whose configuration is swapped. */
  rt: Runtime;
  /** RAG capability. */
  rag: RagRuntime;
  /** Skills capability. */
  skills: SkillsComponents;
}

/**
 * Loads the configuration again and applies it when it is valid and live-reloadable.
 *
 * @param targets the capabilities to update
 * @param load loads the candidate configuration; throws ConfigError when invalid
 * @returns resolves when the reload has been applied, kept or rejected
 */
export async function reloadConfig(
  targets: ReloadTargets,
  load: () => LoadedConfig,
): Promise<void> {
  const { rt, skills } = targets;
  let candidate: Config;
  try {
    candidate = load().config;
  } catch (error) {
    rt.logger.error("config reload rejected: invalid configuration; keeping the previous one", {
      issues: error instanceof ConfigError ? error.issues : [errorText(error)],
    });
    return;
  }
  const decision = decideReload({ running: rt.startedWith, live: rt.config, candidate });
  if (decision.kind === "unchanged") {
    await reloadSkills(rt, skills, rt.config);
    return;
  }
  if (decision.kind === "restart-required") {
    rt.restartRequired = true;
    rt.logger.warn("config reload needs a restart; keeping the previous configuration", {
      structural: decision.structural,
    });
    return;
  }
  await applyLive(targets, decision.next, decision.changed);
}

/**
 * Applies a live-reloadable candidate. A rejected RAG source list keeps the whole previous
 * configuration.
 *
 * @param targets the capabilities to update
 * @param next the candidate
 * @param changed the changed paths, for the summary line
 */
async function applyLive(targets: ReloadTargets, next: Config, changed: string[]): Promise<void> {
  const { rt, rag, skills } = targets;
  const ragChanged = changed.some(
    (path) => path === "rag.sources" || path.startsWith("rag.sources."),
  );
  if (ragChanged) {
    try {
      await rag.rebuild(next.rag.sources);
    } catch (error) {
      rt.logger.error(
        "config reload rejected: rag sources failed their check; keeping the previous configuration",
        {
          error: errorText(error),
        },
      );
      return;
    }
  }
  const skillsSummary = await reloadSkills(rt, skills, next);
  if (diffConfig(rt.config, next).changed.includes("telemetry.logLevel")) {
    rt.logger.setLevel(next.telemetry.logLevel);
  }
  rt.config = next;
  rt.restartRequired = false;
  rag.sync();
  rt.logger.info("config reloaded", {
    applied: changed,
    ...(skillsSummary === undefined ? {} : { skills: skillsSummary }),
  });
}
