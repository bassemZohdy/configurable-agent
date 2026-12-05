/**
 * Shared runtime context for the composition root. Holds the live configuration, the logger,
 * the status registry and the teardown stack. Builders in this folder receive it and return the
 * resources they create; the lifecycle wires them together.
 */
import type { Config } from "../config/schema.js";
import { maskUrlsInText } from "../core/mask.js";
import type { Embedder, Logger } from "../core/ports.js";
import { StatusRegistry } from "../core/status.js";

/** Stop function registered by a builder. */
export type StopFn = () => Promise<void> | void;

/**
 * Stop functions in the order their resources were started. {@link TeardownStack.unwind} runs
 * them in reverse, so a resource stops before the ones it depends on. A failing stop is logged and
 * never prevents the others from running. Unwinding twice is a no-op.
 */
export class TeardownStack {
  private readonly entries: Array<{ name: string; stop: StopFn }> = [];

  /** @param logger receives a line for every stop that fails */
  constructor(private readonly logger: Logger) {}

  /**
   * Registers a stop function for a started resource.
   *
   * @param name resource name, used in the log line when its stop fails
   * @param stop function that releases the resource
   */
  add(name: string, stop: StopFn): void {
    this.entries.push({ name, stop });
  }

  /**
   * Runs every registered stop in reverse order and clears the stack.
   *
   * @returns resolves once every stop has been attempted
   */
  async unwind(): Promise<void> {
    for (const entry of this.entries.splice(0).reverse()) {
      try {
        await entry.stop();
      } catch (error) {
        this.logger.error("stop failed", { component: entry.name, error: errorText(error) });
      }
    }
  }
}

/** Everything the builders share. The config is replaced on hot reload. */
export interface Runtime {
  /** Live configuration. Readers call through this object so reloads apply. */
  config: Config;
  /** Configuration the process started with; structural changes are checked against it. */
  readonly startedWith: Config;
  /** Logger for the service (stdout, plus OTLP when configured). */
  logger: Logger;
  /** Registry of capability statuses. */
  readonly status: StatusRegistry;
  /** Resources to stop on shutdown or after a failed startup. */
  readonly stack: TeardownStack;
  /** True once a restart is needed to apply a structural change. */
  restartRequired: boolean;
  /** True while the service is shutting down. */
  draining: boolean;
  /**
   * True when `skills.dirs` is the built-in default, so a missing folder is skipped rather than
   * failing startup. Set by the lifecycle from the configuration sources.
   */
  skillDirsOptional: boolean;
  /** Test seams. Production leaves them empty. */
  readonly seams: Seams;
}

/** Replacements for collaborators, used by tests that must not download or start anything. */
export interface Seams {
  /** Embedder that replaces the one built from configuration. */
  embedder?: Embedder;
}

/**
 * Creates the shared context.
 *
 * @param config the validated configuration
 * @param logger the service logger
 * @param seams optional test replacements
 * @returns a fresh runtime with an empty status registry and teardown stack
 */
export function createRuntime(config: Config, logger: Logger, seams: Seams = {}): Runtime {
  return {
    config,
    startedWith: config,
    logger,
    status: new StatusRegistry(),
    stack: new TeardownStack(logger),
    restartRequired: false,
    draining: false,
    skillDirsOptional: false,
    seams,
  };
}

/**
 * Turns an unknown thrown value into text without credentials. Used for log fields.
 *
 * @param error any thrown value
 * @returns the error message, or the string form
 */
export function errorText(error: unknown): string {
  return maskUrlsInText(error instanceof Error ? error.message : String(error));
}
