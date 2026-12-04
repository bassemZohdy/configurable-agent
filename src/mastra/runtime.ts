/**
 * Framework runtime for durable runs: the idempotent tool wrapper that the agent runtime calls for
 * every tool execution, and the helpers that read the workflow storage. Only `src/mastra/**` and
 * `src/adapters/**` may import `@mastra/*`; the rest of the service sees the ports and the run
 * types from `core/runs.ts`.
 */
import type { LibSQLStore } from "@mastra/libsql";
import {
  canonicalJson,
  type IdempotencyStore,
  makeIdempotencyKey,
} from "../adapters/state/idempotency.js";
import type { AgentTool, ToolContext } from "../core/ports.js";
import type { RunContext } from "./agent.js";

/** Input of one wrapped tool call, as the agent runtime passes it. */
export interface WrappedToolInfo {
  /** The tool being executed. */
  tool: AgentTool;
  /** Arguments from the model. */
  args: unknown;
  /** Run and step the call belongs to, when the request has one. */
  runContext?: RunContext;
  /** Aborted when the request is cancelled; forwarded to the tool. */
  signal?: AbortSignal;
}

/**
 * The function the agent runtime calls around every tool execution, plus the hook that tells it a
 * step attempt has begun.
 */
export interface IdempotentToolWrapper {
  /**
   * Executes a tool call. Side-effecting tools in a run get a key and their result is stored;
   * other calls run directly.
   * @param info Tool, arguments and run context.
   * @param call Executes the tool with the given context.
   * @returns The tool's result, or the stored result on replay.
   */
  <T>(info: WrappedToolInfo, call: (ctx: ToolContext) => Promise<T>): Promise<T>;
  /**
   * Resets the occurrence counters of one step. Call at the start of every attempt of the step,
   * so a replay produces the same keys in the same order.
   * @param runId Run identifier.
   * @param stepId Step identifier.
   */
  beginAttempt(runId: string, stepId: string): void;
}

/**
 * Creates the idempotent tool wrapper.
 * @param store Store that records side-effecting calls.
 * @returns A wrapper compatible with `AgentRuntimeOptions.wrapToolCall`.
 */
export function createIdempotentToolWrapper(store: IdempotencyStore): IdempotentToolWrapper {
  const scopes = new Map<string, Map<string, number>>();

  const wrapper = <T>(info: WrappedToolInfo, call: (ctx: ToolContext) => Promise<T>) => {
    const { tool, args, runContext } = info;
    if (!tool.sideEffects || runContext === undefined) {
      return call({ signal: info.signal });
    }
    const occurrence = nextOccurrence(scopes, runContext, tool.name, args);
    const key = makeIdempotencyKey({
      runId: runContext.runId,
      stepId: runContext.stepId,
      tool: tool.name,
      args,
      occurrence,
    });
    return store
      .execute(key, { runId: runContext.runId, tool: tool.name }, () =>
        call({ idempotencyKey: key, signal: info.signal }),
      )
      .then((result) => result.value);
  };

  return Object.assign(wrapper, {
    beginAttempt(runId: string, stepId: string): void {
      scopes.delete(scopeKey(runId, stepId));
    },
  });
}

/**
 * Key of the occurrence table for one step.
 * @param runId Run identifier.
 * @param stepId Step identifier.
 * @returns A string unique to the pair.
 */
function scopeKey(runId: string, stepId: string): string {
  return `${runId}\u0000${stepId}`;
}

/**
 * Returns the occurrence index of this call among identical calls in the current attempt, and
 * advances the counter.
 * @param scopes Counter tables by run and step.
 * @param ctx Run and step of the call.
 * @param tool Tool name.
 * @param args Arguments of the call.
 * @returns 0 for the first identical call in the attempt, then 1, and so on.
 */
function nextOccurrence(
  scopes: Map<string, Map<string, number>>,
  ctx: RunContext,
  tool: string,
  args: unknown,
): number {
  const scope = scopeKey(ctx.runId, ctx.stepId);
  let counters = scopes.get(scope);
  if (counters === undefined) {
    counters = new Map<string, number>();
    scopes.set(scope, counters);
  }
  const callKey = `${tool}\u0000${canonicalJson(args)}`;
  const occurrence = counters.get(callKey) ?? 0;
  counters.set(callKey, occurrence + 1);
  return occurrence;
}

/** One step's stored state, as read from the workflow snapshot. */
export interface StoredStep {
  /** Step status, such as `success` or `suspended`. */
  status?: string;
  /** Payload passed to `suspend`, when suspended. */
  suspendPayload?: unknown;
  /** Output of the step, when it succeeded. */
  output?: unknown;
}

/** A workflow run as stored by the framework. */
export interface StoredRun {
  /** Run status: running, pending, suspended, success, failed or canceled. */
  status: string;
  /** Step states by step id. */
  steps: Record<string, StoredStep>;
  /** Final result, when the run succeeded. */
  result?: unknown;
  /** Error of a failed run, when stored. */
  error?: unknown;
  /** ISO-8601 creation time. */
  createdAt?: string;
  /** ISO-8601 last update time. */
  updatedAt?: string;
}

/**
 * Reads one workflow run from the framework's storage.
 * @param storage The Mastra storage that holds the workflows.
 * @param workflowName Workflow the run belongs to.
 * @param runId Run identifier.
 * @returns The stored run, or undefined when no run has been stored under this id.
 * @throws Error when the stored snapshot cannot be parsed.
 */
export async function readStoredRun(
  storage: LibSQLStore,
  workflowName: string,
  runId: string,
): Promise<StoredRun | undefined> {
  const workflows = await storage.getStore("workflows");
  const row = await workflows?.getWorkflowRunById({ runId, workflowName });
  if (!row) {
    return undefined;
  }
  const snapshot = parseSnapshot(row.snapshot);
  return {
    status: String(snapshot.status ?? "pending"),
    steps: (snapshot.context ?? {}) as Record<string, StoredStep>,
    result: snapshot.result,
    error: snapshot.error,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

/**
 * Accepts a snapshot stored either as an object or as JSON text.
 * @param raw Snapshot as the storage returns it.
 * @returns The snapshot object.
 * @throws Error when the value is not a JSON object.
 */
function parseSnapshot(raw: unknown): Record<string, unknown> {
  const value = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  if (value === null || typeof value !== "object") {
    throw new Error("workflow snapshot is not an object");
  }
  return value as Record<string, unknown>;
}

/**
 * Converts a stored timestamp to ISO-8601 text.
 * @param value Date or string as the storage returns it.
 * @returns The ISO text, or undefined when there is no value.
 */
function toIso(value: unknown): string | undefined {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === "string" ? new Date(value).toISOString() : undefined;
}
