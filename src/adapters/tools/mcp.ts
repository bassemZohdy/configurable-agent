import { MCPClient } from "@mastra/mcp";
import { maskUrlsInText } from "../../core/mask.js";
import type { AgentTool, Logger, ToolContext, ToolProvider } from "../../core/ports.js";
import { CircuitBreaker, HealthProbe, StartupError, withTimeout } from "../../core/resilience.js";
import type { StatusRegistry } from "../../core/status.js";

/** One MCP server from `tools.mcp`. Exactly one of `command` or `url` is set. */
export interface McpServerConfig {
  /** Server id; prefixes its tool names. */
  id: string;
  /** Executable for a stdio server. */
  command?: string;
  /** Arguments for the stdio executable. */
  args?: string[];
  /** Extra environment for the stdio executable. */
  env?: Record<string, string>;
  /** Endpoint of an HTTP server. */
  url?: string;
  /** Time limit for each call to the server, in milliseconds. */
  timeoutMs: number;
  /** Circuit breaker thresholds for this server. */
  breaker: { failureThreshold: number; openMs: number };
}

/** Options for {@link McpToolProvider}. */
export interface McpToolProviderOptions {
  /** Server configuration. */
  server: McpServerConfig;
  /** Receives call and state logs. */
  logger: Logger;
}

/** Context a remote tool accepts; `_meta` is merged into the MCP request. */
interface RemoteCallContext {
  abortSignal?: AbortSignal;
  _meta?: Record<string, unknown>;
}

/** Shape of a remote tool's execute function as exposed by @mastra/mcp. */
type RemoteExecute = (args: unknown, context: RemoteCallContext) => Promise<unknown>;

/** A tool discovered on the server, with its JSON definition and executor. */
interface RemoteTool {
  description: string;
  inputSchema: Record<string, unknown>;
  execute: RemoteExecute;
}

/**
 * Provides the tools of one MCP server. Each provider owns its own client, timeout and
 * circuit breaker, so one failing server cannot affect another.
 *
 * Connection failure at start is a {@link StartupError}. At runtime, failures are thrown
 * as errors naming the server, and the breaker decides when to stop calling it.
 */
export class McpToolProvider implements ToolProvider {
  /** Server id from configuration. */
  readonly id: string;
  /** Breaker guarding every call to this server. */
  readonly breaker: CircuitBreaker;
  /** Message of the most recent real failure, for status reporting. */
  lastError: string | undefined;
  private client: MCPClient | undefined;
  private current: AgentTool[] = [];

  /**
   * @param opts Server configuration and logger.
   */
  constructor(private readonly opts: McpToolProviderOptions) {
    this.id = opts.server.id;
    this.breaker = new CircuitBreaker({
      failureThreshold: opts.server.breaker.failureThreshold,
      openMs: opts.server.breaker.openMs,
    });
  }

  /** Milliseconds between re-list probes; equal to the breaker's open window. */
  get probeIntervalMs(): number {
    return this.opts.server.breaker.openMs;
  }

  /**
   * Connects to the server and lists its tools.
   * @throws StartupError with setting `tools.mcp[<id>]` when the server cannot be reached.
   */
  async start(): Promise<void> {
    const client = new MCPClient({
      id: `mcp-${this.id}`,
      servers: { [this.id]: serverDefinition(this.opts.server) },
      registerProcessHooks: false,
    });
    try {
      await this.loadTools(client);
    } catch (err) {
      await client.disconnect().catch(() => undefined);
      throw new StartupError("tools", `tools.mcp[${this.id}]`, err);
    }
    this.client = client;
    this.opts.logger.info("mcp server connected", { server: this.id, tools: this.current.length });
  }

  /**
   * Returns the tools currently offered. Empty while the breaker is open.
   * @returns Tools named `<id>_<tool>`.
   */
  tools(): AgentTool[] {
    return this.breaker.state === "open" ? [] : this.current;
  }

  /**
   * Re-lists tools when the breaker is half-open, which doubles as the recovery trial.
   * Does nothing in the other states.
   */
  async probe(): Promise<void> {
    const client = this.client;
    if (this.breaker.state !== "half-open" || client === undefined) {
      return;
    }
    await this.breaker.exec(() => this.loadTools(client));
  }

  /** Disconnects from the server and drops its tools. */
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.current = [];
    await client?.disconnect();
  }

  /**
   * Lists tools and their definitions, then replaces the stored tool list.
   * @param client Connected client to query.
   * @throws Error when the server reports a discovery error.
   */
  private async loadTools(client: MCPClient): Promise<void> {
    const listed = await client.listToolsWithErrors();
    const error = listed.errors[this.id];
    if (error !== undefined) {
      throw new Error(maskUrlsInText(error));
    }
    const definitions = await client.listToolDefinitions();
    const executors = listed.tools as Record<string, { execute?: unknown }>;
    const tools: AgentTool[] = [];
    for (const [name, def] of Object.entries(definitions[this.id] ?? {})) {
      const execute = executors[`${this.id}_${name}`]?.execute;
      if (typeof execute !== "function") {
        continue;
      }
      const remote: RemoteTool = {
        description: def.description ?? name,
        inputSchema: def.inputSchema as Record<string, unknown>,
        execute: execute as RemoteExecute,
      };
      tools.push(this.toAgentTool(name, remote));
    }
    this.current = tools;
  }

  /**
   * Wraps a remote tool as an {@link AgentTool}.
   * @param name Tool name on the server.
   * @param tool Remote tool.
   * @returns Tool named `<id>_<name>`.
   */
  private toAgentTool(name: string, tool: RemoteTool): AgentTool {
    const label = `${this.id}_${name}`;
    return {
      name: label,
      description: tool.description,
      inputSchema: tool.inputSchema,
      sideEffects: true,
      source: `mcp:${this.id}`,
      execute: (args: unknown, ctx: ToolContext) => this.call(label, tool, args, ctx),
    };
  }

  /**
   * Runs one call through the breaker and the per-server timeout. The idempotency key, when
   * present, travels in the MCP request `_meta` under `idempotencyKey`.
   * @param label Tool name for messages.
   * @param tool Remote tool to run.
   * @param args Arguments from the model.
   * @param ctx Per-call context.
   * @returns The server's result.
   * @throws Error naming the server when the call fails, times out or the circuit is open.
   */
  private async call(
    label: string,
    tool: RemoteTool,
    args: unknown,
    ctx: ToolContext,
  ): Promise<unknown> {
    const meta =
      ctx.idempotencyKey === undefined ? undefined : { idempotencyKey: ctx.idempotencyKey };
    try {
      return await this.breaker.exec(() =>
        withTimeout(
          (signal) => tool.execute(args, { abortSignal: signal, ...(meta ? { _meta: meta } : {}) }),
          this.opts.server.timeoutMs,
          label,
          ctx.signal,
        ).catch((err: unknown) => {
          // Recorded before the breaker counts the failure, so a status change sees it.
          this.lastError = describeError(err);
          throw err;
        }),
      );
    } catch (err) {
      const message = describeError(err);
      this.opts.logger.warn("mcp tool call failed", {
        server: this.id,
        tool: label,
        error: message,
      });
      throw new Error(`mcp:${this.id}: ${label} failed: ${message}`, { cause: err });
    }
  }
}

/**
 * Renders an unknown thrown value as text, with credentialed URLs masked. Server messages
 * may echo the endpoint, so every message leaving this adapter goes through here.
 * @param err Error or other value.
 * @returns The masked error message, or the masked stringified value.
 */
function describeError(err: unknown): string {
  return maskUrlsInText(err instanceof Error ? err.message : String(err));
}

/**
 * Builds the @mastra/mcp server entry for one configuration. The per-server timeout is
 * enforced around each tool call, not on the connection, so it is not passed here.
 * @param server Server configuration.
 * @returns A stdio or HTTP definition.
 */
function serverDefinition(server: McpServerConfig) {
  if (server.url !== undefined) {
    return { url: new URL(server.url) };
  }
  return { command: server.command ?? "", args: server.args, env: server.env };
}

/** Options for {@link McpToolRegistry}. */
export interface McpToolRegistryOptions {
  /** One provider per configured server. */
  providers: McpToolProvider[];
  /** Status registry; receives the `tools` capability. */
  status: StatusRegistry;
  /** Receives probe failures. */
  logger: Logger;
}

/**
 * Starts, lists and stops every MCP provider, and keeps the `tools` capability status
 * in step with the breakers: `ok` when every server is closed, `degraded` with one reason
 * per unhealthy server otherwise. A periodic probe per server re-lists tools once its open
 * window has passed, so recovery does not depend on traffic.
 */
export class McpToolRegistry {
  private readonly probes: HealthProbe[] = [];
  private readonly unsubscribers: Array<() => void> = [];
  private started = false;

  /**
   * @param opts Providers, status registry and logger.
   */
  constructor(private readonly opts: McpToolRegistryOptions) {
    for (const provider of opts.providers) {
      this.unsubscribers.push(provider.breaker.onStateChange(() => this.publish()));
    }
  }

  /**
   * Starts every provider in order. A failure stops the start, closes the providers that
   * already started and reports the capability as unavailable.
   * @throws StartupError from the first server that cannot be reached.
   */
  async startAll(): Promise<void> {
    const started: McpToolProvider[] = [];
    try {
      for (const provider of this.opts.providers) {
        await provider.start();
        started.push(provider);
      }
    } catch (err) {
      await Promise.all(started.map((p) => p.close().catch(() => undefined)));
      this.opts.status.set("tools", {
        desired: this.desired(),
        active: "none",
        state: "unavailable",
        reasons: [describeError(err)],
      });
      throw err;
    }
    this.started = true;
    this.publish();
    for (const provider of this.opts.providers) {
      const probe = new HealthProbe({
        check: () => provider.probe(),
        intervalMs: provider.probeIntervalMs,
        healthyThreshold: 1,
        onHealthy: () => undefined,
        onUnhealthy: (err) =>
          this.opts.logger.debug("mcp re-list failed", {
            server: provider.id,
            error: maskUrlsInText(String(err)),
          }),
      });
      probe.start();
      this.probes.push(probe);
    }
  }

  /**
   * Returns the tools of every provider whose breaker allows calls.
   * @returns Flat list of tools.
   */
  tools(): AgentTool[] {
    return this.opts.providers.flatMap((p) => p.tools());
  }

  /** Stops probes, unsubscribes from breakers and closes every provider. */
  async closeAll(): Promise<void> {
    for (const probe of this.probes.splice(0)) {
      probe.stop();
    }
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      unsubscribe();
    }
    const results = await Promise.allSettled(this.opts.providers.map((p) => p.close()));
    for (const result of results) {
      if (result.status === "rejected") {
        this.opts.logger.error("mcp close failed", { error: String(result.reason) });
      }
    }
    this.started = false;
  }

  /**
   * Describes the configured servers, e.g. `none` or `mcp(2)`.
   * @returns The desired value for the status.
   */
  private desired(): string {
    const n = this.opts.providers.length;
    return n === 0 ? "none" : `mcp(${n})`;
  }

  /** Recomputes the `tools` status from the current breaker states. */
  private publish(): void {
    if (!this.started && this.opts.providers.length > 0) {
      return;
    }
    const unhealthy = this.opts.providers.filter((p) => p.breaker.state !== "closed");
    const healthy = this.opts.providers.length - unhealthy.length;
    this.opts.status.set("tools", {
      desired: this.desired(),
      active: this.opts.providers.length === 0 ? "none" : `mcp(${healthy})`,
      state: unhealthy.length === 0 ? "ok" : "degraded",
      reasons: unhealthy.map((p) => `mcp:${p.id}: ${p.lastError ?? "circuit open"}`),
    });
  }
}
