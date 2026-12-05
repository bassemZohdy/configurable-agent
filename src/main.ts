#!/usr/bin/env node
/**
 * Command-line entry point. Commands are chosen by the first positional argument; `serve` is the
 * default. Other arguments are passed to configuration loading after the command's own flags are
 * removed. Exit codes: 0 success, 1 startup or runtime failure, 2 invalid configuration or usage.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createJsonLogger } from "./adapters/telemetry/json-logger.js";
import {
  adminContext,
  listQuarantined,
  releaseDocument,
  runIngest,
  runMigrate,
  runReindex,
  warmEmbedder,
} from "./composition/admin.js";
import { loadConfig } from "./config/load.js";
import { formatResolvedConfig } from "./config/redact.js";
import { ConfigError } from "./config/schema.js";
import { StartupError } from "./core/resilience.js";
import { startService } from "./lifecycle.js";

/** Commands the CLI knows, and the flags each one takes before config loading. */
const COMMANDS: Record<string, Record<string, 0 | 1 | 2>> = {
  serve: {},
  migrate: {},
  ingest: { "--list-quarantined": 0, "--release": 2 },
  reindex: {},
  config: {},
  "warm-embedder": { "--cache-dir": 1 },
};

/** Usage text printed for --help and for usage errors. */
export const USAGE = `usage: configurable-agent [command] [options]

commands:
  serve                          run the service (default)
  migrate                        apply state migrations and exit
  ingest                         run one RAG ingest cycle and print its report
  ingest --list-quarantined      list documents waiting for release
  ingest --release <src> <uri>   move a quarantined document back to pending
  reindex                        clear the index and re-ingest every document
  config                         print the resolved configuration, secrets redacted
  warm-embedder --cache-dir DIR  load the local embedding model into DIR (build time)

configuration: --config FILE, --port, --llm-mode, --log-level, or environment variables.
`;

/** A problem with the command line itself, reported with the usage text. */
export class UsageError extends Error {
  /** @param message what is wrong with the arguments */
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** Result of {@link parseInvocation}. */
export type Invocation =
  | { kind: "help" }
  | { kind: "unknown"; command: string }
  | { kind: "command"; name: string; args: string[] };

/**
 * Chooses the command from the first argument. An argument that starts with `-` means no command
 * was given, so `serve` is used with all arguments.
 *
 * @param argv command-line arguments without the node and script entries
 * @returns help, an unknown command, or the command name with its remaining arguments
 */
export function parseInvocation(argv: readonly string[]): Invocation {
  const [first, ...rest] = argv;
  if (first === undefined || first.startsWith("-")) {
    if (first === "--help" || first === "-h") {
      return { kind: "help" };
    }
    return { kind: "command", name: "serve", args: [...argv] };
  }
  if (first === "help") {
    return { kind: "help" };
  }
  if (!Object.hasOwn(COMMANDS, first)) {
    return { kind: "unknown", command: first };
  }
  return { kind: "command", name: first, args: rest };
}

/**
 * Removes a command's own flags from its arguments, so the rest can go to configuration loading.
 *
 * @param args the command's arguments
 * @param spec each flag and the number of values it takes (0 for a boolean switch)
 * @returns the flag values (true for switches) and the remaining arguments
 * @throws UsageError when a flag is missing one of its values
 */
export function extractFlags(
  args: readonly string[],
  spec: Record<string, 0 | 1 | 2>,
): { values: Record<string, string[] | true>; rest: string[] } {
  const values: Record<string, string[] | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const arity = Object.hasOwn(spec, arg) ? spec[arg] : undefined;
    if (arity === undefined) {
      rest.push(arg);
      continue;
    }
    if (arity === 0) {
      values[arg] = true;
      continue;
    }
    const taken = args.slice(i + 1, i + 1 + arity);
    if (taken.length < arity) {
      throw new UsageError(`${arg} needs ${arity} value(s)`);
    }
    values[arg] = taken;
    i += arity;
  }
  return { values, rest };
}

/**
 * Maps a failure to the process exit code.
 *
 * @param error the thrown value
 * @returns 2 for invalid configuration or usage, otherwise 1
 */
export function exitCodeFor(error: unknown): number {
  return error instanceof ConfigError || error instanceof UsageError ? 2 : 1;
}

/**
 * Writes a failure to stderr in the documented format.
 *
 * @param error the thrown value
 * @returns the exit code
 */
function report(error: unknown): number {
  if (error instanceof ConfigError) {
    process.stderr.write(
      `invalid configuration:\n${error.issues.map((i) => `  - ${i}`).join("\n")}\n`,
    );
  } else if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
  } else if (error instanceof StartupError) {
    process.stderr.write(`startup failed: ${error.message}\n`);
  } else {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  return exitCodeFor(error);
}

/**
 * Runs one admin command and prints its JSON result.
 *
 * @param name command name
 * @param args the command's arguments
 * @param env environment variables
 * @returns the exit code
 */
async function runAdmin(name: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (name === "warm-embedder") {
    const { values } = extractFlags(args, COMMANDS["warm-embedder"] ?? {});
    const dir = (values["--cache-dir"] as string[] | undefined)?.[0];
    if (dir === undefined) {
      throw new UsageError("warm-embedder needs --cache-dir DIR");
    }
    print(await warmEmbedder(dir));
    return 0;
  }
  const { values, rest } = extractFlags(args, COMMANDS[name] ?? {});
  if (name === "config") {
    process.stdout.write(`${formatResolvedConfig(loadConfig({ argv: rest, env }).config)}\n`);
    return 0;
  }
  const logger = createJsonLogger({ level: "warn" });
  const ctx = adminContext(loadConfig({ argv: rest, env }).config, logger);
  if (name === "migrate") {
    print(await runMigrate(ctx));
  } else if (name === "reindex") {
    print(await runReindex(ctx));
  } else if (values["--release"] !== undefined) {
    const [sourceId, uri] = values["--release"] as string[];
    print({ released: await releaseDocument(ctx, sourceId ?? "", uri ?? "") });
  } else if (values["--list-quarantined"] === true) {
    print(await listQuarantined(ctx));
  } else {
    print(await runIngest(ctx));
  }
  return 0;
}

/**
 * Prints one JSON value on a line.
 *
 * @param value JSON-serialisable value
 */
function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/**
 * Starts the service and wires signals: the first SIGTERM or SIGINT drains and exits 0, a second
 * one exits 1 at once, and uncaught errors exit 1.
 *
 * @param args the arguments after `serve`
 * @param env environment variables
 */
async function serve(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const logger = createJsonLogger({ level: "error" });
  const service = await startService({ argv: args, env });
  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) {
      process.exit(1);
    }
    stopping = true;
    service.shutdown(signal).then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error("shutdown failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      },
    );
  };
  const fatal = (error: unknown): void => {
    logger.error("fatal error", { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("unhandledRejection", fatal);
  process.on("uncaughtException", fatal);
}

/**
 * Dispatches one invocation and returns the exit code. `serve` keeps the process alive and
 * resolves to undefined.
 *
 * @param argv command-line arguments without the node and script entries
 * @param env environment variables
 * @returns the exit code, or undefined while the service is running
 */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
  try {
    const invocation = parseInvocation(argv);
    if (invocation.kind === "help") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (invocation.kind === "unknown") {
      throw new UsageError(`unknown command: ${invocation.command}`);
    }
    if (invocation.name === "serve") {
      await serve(invocation.args, env);
      return undefined;
    }
    return await runAdmin(invocation.name, invocation.args, env);
  } catch (error) {
    return report(error);
  }
}

/**
 * Tells whether this module is the process entry point, so importing it in tests does not run it.
 *
 * @returns true when run as `node dist/main.js`
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2), process.env).then((code) => {
    if (code !== undefined) {
      process.exit(code);
    }
  });
}
