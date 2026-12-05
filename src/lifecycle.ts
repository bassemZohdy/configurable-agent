/**
 * Startup and shutdown of the service. {@link startService} performs the startup steps in order;
 * each one sets its capability status. A failing step tears down what already started, in reverse,
 * before the error propagates. {@link RunningService.shutdown} drains the HTTP server and the runs,
 * then stops everything else.
 */

import { createJsonLogger } from "./adapters/telemetry/json-logger.js";
import { checkOtlpReachable, OtlpLogSink, withOtlpSink } from "./adapters/telemetry/otlp.js";
import type { HttpServer } from "./api/server.js";
import { buildAgent } from "./composition/agent.js";
import { buildEmbeddings, buildVectors } from "./composition/embeddings.js";
import { reloadConfig } from "./composition/hot-reload.js";
import { buildHttp, capabilities, type HttpDeps } from "./composition/http.js";
import { buildLlm } from "./composition/llm.js";
import { RagRuntime } from "./composition/rag.js";
import { createRuntime, errorText, type Runtime } from "./composition/runtime.js";
import { buildSkills, buildTools, type SkillsComponents } from "./composition/skills.js";
import { buildState } from "./composition/state.js";
import { loadConfig } from "./config/load.js";
import { maskUrl, redactConfig } from "./config/redact.js";
import { ConfigWatcher } from "./config/reload.js";
import { nonEmptyValue } from "./config/secrets.js";
import type { Embedder, Logger } from "./core/ports.js";
import type { RunService } from "./core/runs.js";

/** Options for {@link startService}. */
export interface StartOptions {
  /** Command-line arguments without the node and script entries. */
  argv: string[];
  /** Environment variables, for example `process.env`. */
  env: NodeJS.ProcessEnv;
  /** Logger to use instead of the JSON logger at the configured level (tests). */
  logger?: Logger;
  /** Embedder to use instead of the configured one (tests that must not load a model). */
  embedder?: Embedder;
  /** Config file polling interval in milliseconds; defaults to 2000 (tests shorten it). */
  watchIntervalMs?: number;
}

/** A started service. */
export interface RunningService {
  /** Port the HTTP server is listening on. */
  port: number;
  /**
   * Stops accepting work, drains in-flight requests and runs for the grace period, then stops
   * every resource. Idempotent: later calls return the first shutdown.
   *
   * @param reason why the service is stopping, for the log
   * @returns resolves when the shutdown is complete
   */
  shutdown(reason: string): Promise<void>;
  /**
   * Returns the body of `GET /capabilities`.
   *
   * @returns the capabilities document
   */
  capabilities(): unknown;
}

/** Name of the telemetry capability and the stop label of the OTLP sink. */
const TELEMETRY = "telemetry";

/**
 * Starts every capability in order and returns the running service.
 *
 * @param opts argv, environment and optional test seams
 * @returns the running service
 * @throws ConfigError when the configuration is invalid
 * @throws StartupError when a configured capability cannot start
 */
export async function startService(opts: StartOptions): Promise<RunningService> {
  const loaded = loadConfig({ argv: opts.argv, env: opts.env });
  const logger = opts.logger ?? createJsonLogger({ level: loaded.config.telemetry.logLevel });
  const rt = createRuntime(loaded.config, logger, { embedder: opts.embedder });
  rt.skillDirsOptional = loaded.sources["skills.dirs"] === "default";
  try {
    return await bootAll(rt, opts);
  } catch (error) {
    await rt.stack.unwind();
    throw error;
  }
}

/**
 * Performs the startup steps in order. Each step is a separate function so the order reads as
 * the list below.
 *
 * @param rt runtime
 * @param opts startup options
 * @returns the running service
 */
async function bootAll(rt: Runtime, opts: StartOptions): Promise<RunningService> {
  rt.logger.info("resolved configuration", { config: redactConfig(rt.config) });
  await startTelemetry(rt);
  const state = await buildState(rt);
  const llm = await buildLlm(rt);
  const emb = await buildEmbeddings(rt);
  const index = await buildVectors(rt, { state, embedder: emb.embedder, available: emb.available });
  const rag = new RagRuntime(rt, { state, index: emb.available ? index : undefined });
  await rag.rebuild(rt.config.rag.sources);
  rt.stack.add("rag", () => rag.stop());
  rag.sync();
  const skills = await buildSkills(rt);
  const mcp = await buildTools(rt);
  const { agent, runs } = await buildAgent(rt, { state, llm: llm.llm, skills, mcp, rag });
  const recovered = await runs.recover();
  rt.logger.info("runs recovered", { restarted: recovered.restarted });
  const flavor = opts.env.AGENT_FLAVOR ?? "slim";
  const httpDeps: HttpDeps = { agent, runs, llm: llm.llm, skills, rag, flavor };
  const server = buildHttp(rt, httpDeps);
  rt.stack.add("http", () => server.close());
  const { port } = await server.listen(rt.config.server.port);
  rt.logger.info("listening", { port, profile: llm.llm.profile(), flavor, plan: llm.plan.desired });
  startWatcher(rt, rag, skills, opts);
  return {
    port,
    shutdown: (reason) => shutdownOnce(rt, server, runs, reason),
    capabilities: () => capabilities(rt, httpDeps),
  };
}

/**
 * Starts OTLP export when an endpoint is configured, after a reachability check. Logs stay on
 * stdout either way. The sink flushes last on shutdown.
 *
 * @param rt runtime; its logger is replaced when OTLP is on
 * @throws StartupError with setting `OTEL_EXPORTER_OTLP_ENDPOINT` when the endpoint is unreachable
 */
async function startTelemetry(rt: Runtime): Promise<void> {
  const endpoint = rt.config.telemetry.otlpEndpoint;
  if (endpoint === undefined) {
    rt.status.set(TELEMETRY, { desired: "stdout", active: "stdout", state: "ok", reasons: [] });
    return;
  }
  await checkOtlpReachable(endpoint);
  const label = `otlp(${maskUrl(endpoint)})`;
  rt.status.set(TELEMETRY, { desired: label, active: label, state: "ok", reasons: [] });
  const level = rt.config.telemetry.logLevel;
  const sink = new OtlpLogSink({
    endpoint,
    serviceName: rt.config.telemetry.serviceName,
    level,
    status: rt.status,
  });
  rt.stack.add(TELEMETRY, () => sink.shutdown());
  rt.logger = withOtlpSink(rt.logger, sink, level);
}

/**
 * Watches the config file when one is in use. Reloads run one at a time, in order.
 *
 * @param rt runtime
 * @param rag RAG capability
 * @param skills skills capability
 * @param opts startup options (argv and env are reused for each reload)
 */
function startWatcher(
  rt: Runtime,
  rag: RagRuntime,
  skills: SkillsComponents,
  opts: StartOptions,
): void {
  const path = configFilePath(opts.argv, opts.env);
  if (path === undefined) {
    return;
  }
  let queue: Promise<void> = Promise.resolve();
  const watcher = new ConfigWatcher({
    path,
    intervalMs: opts.watchIntervalMs,
    onChange: () => {
      queue = queue
        .then(() =>
          reloadConfig({ rt, rag, skills }, () => loadConfig({ argv: opts.argv, env: opts.env })),
        )
        .catch((error: unknown) =>
          rt.logger.error("config reload failed", { error: errorText(error) }),
        );
    },
  });
  watcher.start();
  rt.stack.add("config watcher", () => watcher.stop());
}

/**
 * Finds the config file path from `--config` or `CONFIG_FILE`.
 *
 * @param argv command-line arguments
 * @param env environment variables
 * @returns the path, or undefined when no file is in use
 */
export function configFilePath(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  const index = argv.findIndex((arg) => arg === "--config" || arg.startsWith("--config="));
  if (index >= 0) {
    const arg = argv[index] ?? "";
    return arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[index + 1];
  }
  return nonEmptyValue(env.CONFIG_FILE);
}

/** Shutdown promises, per runtime. Lets a second call return the first shutdown. */
const shutdowns = new WeakMap<Runtime, Promise<void>>();

/**
 * Runs the shutdown once. Later calls get the same promise.
 *
 * @param rt runtime
 * @param server HTTP server
 * @param runs run service
 * @param reason why the service is stopping
 * @returns the shutdown promise
 */
function shutdownOnce(
  rt: Runtime,
  server: HttpServer,
  runs: RunService,
  reason: string,
): Promise<void> {
  if (shutdowns.has(rt)) {
    return shutdowns.get(rt) as Promise<void>;
  }
  const done = runShutdown(rt, server, runs, reason);
  shutdowns.set(rt, done);
  return done;
}

/**
 * Drains, then stops every resource. Each step is guarded so one failure does not skip the rest.
 *
 * @param rt runtime
 * @param server HTTP server
 * @param runs run service
 * @param reason why the service is stopping
 */
async function runShutdown(
  rt: Runtime,
  server: HttpServer,
  runs: RunService,
  reason: string,
): Promise<void> {
  rt.draining = true;
  const graceMs = rt.config.limits.shutdownGraceMs;
  rt.logger.info("shutdown started", { reason, graceMs });
  const [http, run] = await Promise.all([
    guarded(rt.logger, "http drain", () => server.drain(graceMs)),
    guarded(rt.logger, "run drain", () => runs.drain(graceMs)),
  ]);
  await rt.stack.unwind();
  rt.logger.info("shutdown complete", {
    reason,
    forcedRequests: http?.forced ?? null,
    finishedRuns: run?.finished ?? null,
    checkpointedRuns: run?.checkpointed ?? null,
  });
}

/**
 * Runs an operation and logs its failure instead of throwing.
 *
 * @param logger logger for the failure line
 * @param label what the operation is, for the log
 * @param fn the operation
 * @returns its result, or undefined when it failed
 */
async function guarded<T>(
  logger: Logger,
  label: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    logger.error("shutdown step failed", { step: label, error: errorText(error) });
    return undefined;
  }
}
