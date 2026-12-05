/**
 * Hot-reload decisions and the config file watcher. The decision is pure: the caller loads the
 * candidate, asks {@link decideReload}, and performs the side effects itself.
 */
import { unwatchFile, watchFile } from "node:fs";
import { type Config, diffConfig } from "./schema.js";

/** What to do with a candidate configuration that loaded successfully. */
export type ReloadDecision =
  | { kind: "unchanged" }
  | { kind: "restart-required"; structural: string[] }
  | { kind: "apply"; next: Config; changed: string[] };

/** Inputs to {@link decideReload}. */
export interface ReloadInputs {
  /** The configuration the process started with; structural keys are compared against it. */
  running: Config;
  /** The configuration currently in effect. */
  live: Config;
  /** The freshly loaded candidate. */
  candidate: Config;
}

/**
 * Decides how to treat a reloaded configuration.
 *
 * - No difference from the live config: nothing to do.
 * - Any structural difference from the running config: keep the whole live config and
 *   report the structural keys (a restart applies them).
 * - Otherwise: apply the candidate, reporting which live-reloadable paths changed.
 *
 * @param inputs running, live and candidate configurations
 * @returns the decision; no side effect happens here
 */
export function decideReload(inputs: ReloadInputs): ReloadDecision {
  const liveDiff = diffConfig(inputs.live, inputs.candidate);
  if (liveDiff.changed.length === 0) {
    return { kind: "unchanged" };
  }
  const structural = diffConfig(inputs.running, inputs.candidate).structural;
  if (structural.length > 0) {
    return { kind: "restart-required", structural };
  }
  return { kind: "apply", next: inputs.candidate, changed: liveDiff.changed };
}

/** Options for {@link ConfigWatcher}. */
export interface ConfigWatcherOptions {
  /** Path of the configuration file to watch. Symlinks are followed. */
  path: string;
  /** Polling interval in milliseconds. Polling works with Kubernetes ConfigMap symlink swaps. Defaults to 2000. */
  intervalMs?: number;
  /** Called on every detected change. Reload errors are the callee's to report. */
  onChange: () => void;
}

/** Default polling interval of {@link ConfigWatcher}, in milliseconds. */
export const DEFAULT_WATCH_INTERVAL_MS = 2000;

/**
 * Watches the configuration file by polling its stats. The watcher is not persistent, so it
 * never keeps the process alive on its own.
 */
export class ConfigWatcher {
  private running = false;

  /** @param opts path, interval and change callback */
  constructor(private readonly opts: ConfigWatcherOptions) {}

  /** Starts polling. Calling it again while running has no effect. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    const interval = this.opts.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    watchFile(this.opts.path, { interval, persistent: false }, () => {
      if (this.running) {
        this.opts.onChange();
      }
    });
  }

  /** Stops polling. Safe to call more than once. */
  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    unwatchFile(this.opts.path);
  }
}
