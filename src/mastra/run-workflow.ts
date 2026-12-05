/**
 * Durable agent runs. One workflow, `agent-run`, with three steps:
 *
 *   prepare  validates the conversation
 *   respond  one agent call; suspends when the model asks `ask_human` or when a pause is due
 *   finish   maps the answer to the run output
 *
 * Every step is re-run from its start after a restart or a resume, so `respond` derives its input
 * from the conversation stored with the suspension and keeps its side effects behind idempotency
 * keys. Mastra persists the snapshot at each step boundary; this module only reads and writes the
 * run controls table and turns stored snapshots into the API's run views.
 */
import { randomUUID } from "node:crypto";
import { Mastra } from "@mastra/core/mastra";
import type { ObservabilityEntrypoint } from "@mastra/core/observability";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import type { LibSQLStore } from "@mastra/libsql";
import { z } from "zod";
import type { IdempotencyStore } from "../adapters/state/idempotency.js";
import { maskUrlsInText } from "../core/mask.js";
import type { AgentTool, ChatMessage, Logger, SqlExecutor, StateStore } from "../core/ports.js";
import {
  type DrainResult,
  type ResumeRunInput,
  RunDrainingError,
  RunInputError,
  RunLimitError,
  RunNotFoundError,
  type RunService,
  RunStateError,
  type RunView,
  type StartRunInput,
} from "../core/runs.js";
import type { AgentResult, AgentRuntime } from "./agent.js";
import { type IdempotentToolWrapper, readStoredRun, type StoredRun } from "./runtime.js";

export type {
  DrainResult,
  ResumeRunInput,
  RunService,
  RunStatus,
  RunView,
  StartRunInput,
} from "../core/runs.js";

/** Name of the workflow; also the name the MCP tool is derived from. */
export const WORKFLOW_NAME = "agent-run";
/** Step ids. Stable: stored snapshots refer to them. */
const PREPARE = "prepare";
const RESPOND = "respond";
const FINISH = "finish";
/** Tool through which the model asks the person who started the run. */
export const ASK_HUMAN = "ask_human";
/** Default age, in milliseconds, after which a claim without a workflow run is orphaned. */
const DEFAULT_CLAIM_GRACE_MS = 5_000;
/** Seconds a caller should wait before retrying a refused start. */
const RETRY_AFTER_SECONDS = 5;

const ToolCallSchema = z.object({ id: z.string(), name: z.string(), arguments: z.string() });
const ChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().nullable(),
  toolCalls: z.array(ToolCallSchema).optional(),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
});
const MessagesSchema = z.array(ChatMessageSchema).min(1);
const OutputSchema = z.object({
  text: z.string(),
  profile: z.enum(["full", "reduced"]),
  finishReason: z.string(),
});
const SuspendSchema = z.object({
  reason: z.enum(["agent_question", "paused"]),
  question: z.string().optional(),
  messages: MessagesSchema,
});
const ResumeSchema = z.object({ messages: MessagesSchema });

/** Output of a run that was cancelled before it answered. */
const CANCELLED_OUTPUT = { text: "", profile: "full", finishReason: "cancelled" } as const;

/** Test seam: hooks the run service calls at fixed points. Production passes none. */
export interface RunHooks {
  /** Called before every model call of the respond step, after the step has started. */
  beforeModelCall?: (runId: string) => Promise<void>;
}

/** Dependencies of {@link createRunService}. */
export interface RunServiceDeps {
  /** Migrated state store; the runs and idempotency tables must exist. */
  state: StateStore;
  /** Agent runtime built with `toolWrapper` as its `wrapToolCall`. */
  agent: AgentRuntime;
  /** Store of side-effect keys. */
  idempotency: IdempotencyStore;
  /** Wrapper passed to the agent runtime; told when each step attempt begins. */
  toolWrapper: IdempotentToolWrapper;
  /** Logger for run failures and recovery. */
  logger: Logger;
  /** Returns the concurrency limit. Read on every start. */
  maxConcurrentRuns: () => number;
  /** Workflow lease length; a crashed run is recoverable after it expires. Default 15000. */
  leaseTtlMs?: number;
  /** How often the recovery loop looks for stranded runs. Default 30000. */
  recoveryScanIntervalMs?: number;
  /** How long a run must show no activity before recovery takes it. Default 2000. */
  recoveryGraceMs?: number;
  /**
   * Mastra observability entry point (see `buildTraceObservability`), passed to `new Mastra`.
   * Undefined disables trace export.
   */
  observability?: unknown;
  /**
   * How old a claim without a workflow run must be before it counts as orphaned and is started
   * again. Must exceed the time a live start needs to create its workflow run. Default 5000.
   */
  claimGraceMs?: number;
  /** Clock in milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  /** Test seam. */
  hooks?: RunHooks;
}

/** What the respond step needs from the outside. */
interface StepContext {
  agent: AgentRuntime;
  toolWrapper: IdempotentToolWrapper;
  state: SqlExecutor;
  aborts: Map<string, AbortController>;
  hooks: RunHooks;
}

/** Result of one agent call inside the respond step. */
type AgentOutcome =
  | { kind: "answered"; result: AgentResult }
  | { kind: "question"; question: string }
  | { kind: "cancelled" };

/** Run controls as stored. */
interface Controls {
  pauseRequested: boolean;
  cancelRequested: boolean;
}

/**
 * Builds the `ask_human` tool for one call of the respond step. Calling it reports the question
 * and aborts the agent call, so the step can suspend.
 * @param onQuestion Receives the question text.
 * @returns The tool, which has no side effects.
 */
export function askHumanTool(onQuestion: (question: string) => void): AgentTool {
  return {
    name: ASK_HUMAN,
    description:
      "Ask the person who started this run a question. Use it only when you cannot continue without their answer. The run pauses until they reply, and their reply is returned to you.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string", minLength: 1 } },
      required: ["question"],
      additionalProperties: false,
    },
    sideEffects: false,
    source: "run-service",
    execute: async (args: unknown) => {
      onQuestion(questionOf(args));
      return { status: "waiting_for_answer" };
    },
  };
}

/**
 * Reads the question from the arguments of an `ask_human` call.
 * @param args Arguments from the model.
 * @returns The question text.
 * @throws RangeError when the question is missing or empty.
 */
function questionOf(args: unknown): string {
  const question = (args as { question?: unknown } | null)?.question;
  if (typeof question !== "string" || question.trim() === "") {
    throw new RangeError("ask_human needs a non-empty question");
  }
  return question;
}

/**
 * Builds the conversation that continues after a question was answered: the question as an
 * assistant tool call, and the answer as its result.
 * @param messages Conversation stored with the suspension.
 * @param question The question the model asked.
 * @param answer The person's answer.
 * @returns The conversation to continue.
 */
export function withAnswer(
  messages: ChatMessage[],
  question: string,
  answer: string,
): ChatMessage[] {
  const id = `ask-${messages.length}`;
  return [
    ...messages,
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id, name: ASK_HUMAN, arguments: JSON.stringify({ question }) }],
    },
    { role: "tool", content: answer, toolCallId: id, name: ASK_HUMAN },
  ];
}

/**
 * Builds the agent workflow with its steps bound to the given context.
 * @param ctx Dependencies of the respond step.
 * @param leaseTtlMs Workflow lease length.
 * @returns The committed workflow.
 */
function buildWorkflow(ctx: StepContext, leaseTtlMs: number) {
  const prepare = createStep({
    id: PREPARE,
    inputSchema: z.object({ messages: MessagesSchema }),
    outputSchema: z.object({ messages: MessagesSchema }),
    execute: async ({ inputData }) => ({ messages: inputData.messages }),
  });
  const respond = createStep({
    id: RESPOND,
    inputSchema: z.object({ messages: MessagesSchema }),
    outputSchema: OutputSchema,
    resumeSchema: ResumeSchema,
    suspendSchema: SuspendSchema,
    execute: async ({ inputData, resumeData, suspend, runId }) => {
      const messages = resumeData?.messages ?? inputData.messages;
      ctx.toolWrapper.beginAttempt(runId, RESPOND);
      await ctx.hooks.beforeModelCall?.(runId);
      const controls = await readControls(ctx.state, runId);
      if (controls.cancelRequested) return CANCELLED_OUTPUT;
      if (controls.pauseRequested) return suspend({ reason: "paused", messages });
      const outcome = await askAgent(ctx, runId, messages);
      if (outcome.kind === "question") {
        return suspend({ reason: "agent_question", question: outcome.question, messages });
      }
      if (outcome.kind === "cancelled") return CANCELLED_OUTPUT;
      return outputOf(outcome.result);
    },
  });
  const finish = createStep({
    id: FINISH,
    inputSchema: OutputSchema,
    outputSchema: OutputSchema,
    execute: async ({ inputData }) => inputData,
  });
  return createWorkflow({
    id: WORKFLOW_NAME,
    description: "Answers a conversation with the configured agent; may pause to ask a person.",
    inputSchema: z.object({ messages: MessagesSchema }),
    outputSchema: OutputSchema,
    options: { leaseTtlMs },
  })
    .then(prepare)
    .then(respond)
    .then(finish)
    .commit();
}

/**
 * Runs one agent call and reports whether it answered, asked a question or was cancelled.
 * @param ctx Step dependencies.
 * @param runId Run identifier.
 * @param messages Conversation to answer.
 * @returns The outcome.
 * @throws Error from the agent when the call fails for another reason.
 */
async function askAgent(
  ctx: StepContext,
  runId: string,
  messages: ChatMessage[],
): Promise<AgentOutcome> {
  const controller = new AbortController();
  let question: string | undefined;
  const tool = askHumanTool((text) => {
    question = text;
    controller.abort(new Error("waiting for an answer"));
  });
  ctx.aborts.set(runId, controller);
  try {
    const result = await ctx.agent.generate({
      messages,
      runContext: { runId, stepId: RESPOND },
      extraTools: [tool],
      signal: controller.signal,
    });
    if (question !== undefined) return { kind: "question", question };
    if (controller.signal.aborted) return { kind: "cancelled" };
    return { kind: "answered", result };
  } catch (err) {
    if (question !== undefined) return { kind: "question", question };
    if (controller.signal.aborted) return { kind: "cancelled" };
    throw err;
  } finally {
    ctx.aborts.delete(runId);
  }
}

/**
 * Maps an agent result to the step output.
 * @param result Agent result.
 * @returns The output.
 * @throws Error when the model call ended with an error.
 */
function outputOf(result: AgentResult): z.infer<typeof OutputSchema> {
  if (result.finishReason === "error") {
    throw new Error("the model call ended with an error");
  }
  return { text: result.text, profile: result.profile, finishReason: result.finishReason };
}

/**
 * Reads the pause and cancel flags of a run. A run without a row has neither.
 * @param state Store holding the `run_controls` table.
 * @param runId Run identifier.
 * @returns The flags.
 */
async function readControls(state: SqlExecutor, runId: string): Promise<Controls> {
  const rows = await state.query<{ pause_requested: number; cancel_requested: number }>(
    "SELECT pause_requested, cancel_requested FROM run_controls WHERE run_id = ?",
    [runId],
  );
  const row = rows[0];
  return {
    pauseRequested: Number(row?.pause_requested ?? 0) === 1,
    cancelRequested: Number(row?.cancel_requested ?? 0) === 1,
  };
}

/** Control columns of a claim. */
interface ControlRow {
  /** JSON of the messages the run was claimed with, or null when not recorded. */
  input: string | null;
  /** Why the claim cannot be started, or null. */
  error: string | null;
  /** ISO-8601 time of the claim or its last change. */
  updated_at: string;
}

/**
 * Reads the stored input of a claim.
 * @param input JSON text, or null.
 * @returns The conversation, or undefined when the input is missing or invalid.
 */
function parseStoredInput(input: string | null): ChatMessage[] | undefined {
  if (input === null) return undefined;
  try {
    const parsed = MessagesSchema.safeParse(JSON.parse(input) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Statuses after which a run never changes again. */
const FINAL_STATUSES = new Set(["success", "failed", "canceled", "tripwire", "bailed", "skipped"]);

/**
 * Turns a stored run into the API view.
 * @param runId Run identifier.
 * @param stored Stored run, or undefined when the workflow has not stored it yet.
 * @returns The view.
 * @throws Error when a stored suspension payload is malformed.
 */
export function viewOf(runId: string, stored: StoredRun | undefined): RunView {
  if (stored === undefined) {
    return { id: runId, status: "queued" };
  }
  const base = { id: runId, createdAt: stored.createdAt, updatedAt: stored.updatedAt };
  switch (stored.status) {
    case "pending":
      return { ...base, status: "queued" };
    case "running":
    case "waiting":
    case "paused":
      return { ...base, status: "running" };
    case "suspended":
      return { ...base, status: "waiting_for_input", ...suspensionOf(stored) };
    case "success": {
      const result = stored.result as { text?: unknown; profile?: unknown } | undefined;
      const profile = result?.profile === "reduced" ? "reduced" : "full";
      return { ...base, status: "completed", output: String(result?.text ?? ""), profile };
    }
    case "canceled":
      return { ...base, status: "cancelled" };
    case "failed":
      return { ...base, status: "failed", error: maskUrlsInText(errorText(stored.error)) };
    default:
      return {
        ...base,
        status: "failed",
        error: maskUrlsInText(`run ended with status "${stored.status}"`),
      };
  }
}

/**
 * Reads the question and reason from a suspended run.
 * @param stored Suspended run.
 * @returns The fields of the view that describe the wait.
 * @throws Error when the stored payload does not match the suspension schema.
 */
function suspensionOf(stored: StoredRun): Pick<RunView, "question" | "waitingReason"> {
  const parsed = SuspendSchema.safeParse(stored.steps[RESPOND]?.suspendPayload);
  if (!parsed.success) {
    throw new Error("stored suspension payload is malformed");
  }
  const { reason, question } = parsed.data;
  return reason === "agent_question"
    ? { question, waitingReason: reason }
    : { waitingReason: reason };
}

/**
 * Describes a stored error as text.
 * @param error Error as the framework stored it.
 * @returns Its message.
 */
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return JSON.stringify(error ?? "unknown error") ?? "unknown error";
}

/**
 * Describes an unknown thrown value.
 * @param err Thrown value.
 * @returns Its message.
 */
function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Starts the run service: builds the workflow and the framework instance on the state store, and
 * starts the recovery loop. Migrations, including the Mastra tables, must already be applied.
 * @param deps Dependencies.
 * @returns The run service.
 * @throws Error when the framework cannot start its workers.
 */
export async function createRunService(deps: RunServiceDeps): Promise<RunService> {
  const leaseTtlMs = deps.leaseTtlMs ?? 15_000;
  const aborts = new Map<string, AbortController>();
  const workflow = buildWorkflow(
    {
      agent: deps.agent,
      toolWrapper: deps.toolWrapper,
      state: deps.state,
      aborts,
      hooks: deps.hooks ?? {},
    },
    leaseTtlMs,
  );
  const storage = deps.state.native() as LibSQLStore;
  const mastra = new Mastra({
    workflows: { [WORKFLOW_NAME]: workflow },
    storage,
    logger: false,
    recovery: {
      workflows: "auto",
      workflowGraceMs: deps.recoveryGraceMs ?? 2_000,
      workflowScanIntervalMs: deps.recoveryScanIntervalMs ?? 30_000,
    },
    observability: deps.observability as ObservabilityEntrypoint | undefined,
  });
  await mastra.startWorkers();
  return new RunServiceImpl(deps, workflow, mastra, storage, aborts);
}

/** Implementation behind {@link createRunService}. */
class RunServiceImpl implements RunService {
  private readonly executions = new Map<string, Promise<void>>();
  private recovery: Promise<void> | undefined;
  private draining = false;
  private finished = 0;
  /** Slots taken by starts that have not yet become executions. Counted against the limit. */
  private reserved = 0;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly state: SqlExecutor;
  private readonly claimGraceMs: number;

  /**
   * @param deps Service dependencies.
   * @param workflow The committed agent workflow.
   * @param mastra The framework instance that owns the workflow.
   * @param storage The framework storage, for reading stored runs.
   * @param aborts In-process abort controllers of executing respond steps, by run id.
   */
  constructor(
    private readonly deps: RunServiceDeps,
    private readonly workflow: ReturnType<typeof buildWorkflow>,
    private readonly mastra: Mastra,
    private readonly storage: LibSQLStore,
    private readonly aborts: Map<string, AbortController>,
  ) {
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger.child({ component: "runs" });
    this.state = deps.state;
    this.claimGraceMs = deps.claimGraceMs ?? DEFAULT_CLAIM_GRACE_MS;
  }

  async start(input: StartRunInput): Promise<{ run: RunView; created: boolean }> {
    if (this.draining) {
      throw new RunDrainingError("the service is draining and accepts no new runs");
    }
    const messages = MessagesSchema.safeParse(input.messages);
    if (!messages.success) {
      throw new RunInputError("messages must be a non-empty list of chat messages");
    }
    const runId = input.runId ?? randomUUID();
    const limit = this.deps.maxConcurrentRuns();
    // Taking the slot is synchronous, before the first await, so concurrent starts cannot all
    // pass the check. Without a slot, a known id still returns its run: run ids are stable, so a
    // retried start must not be refused by load. Only a new id is refused.
    if (!this.reserveSlot(limit)) {
      const existing = await this.get(runId);
      if (existing !== undefined) return { run: existing, created: false };
      throw new RunLimitError(limit, RETRY_AFTER_SECONDS);
    }
    try {
      return await this.startReserved(runId, messages.data);
    } finally {
      this.reserved -= 1;
    }
  }

  /**
   * Takes one slot if the limit has room. Synchronous, so the check and the take cannot be split
   * by another start.
   * @param limit Concurrent run limit.
   * @returns True when a slot was taken; the caller must release it.
   */
  private reserveSlot(limit: number): boolean {
    if (this.executions.size + this.reserved >= limit) return false;
    this.reserved += 1;
    return true;
  }

  /**
   * Starts a run while holding a reserved slot. Releases nothing itself: the caller releases the
   * slot on every outcome.
   * @param runId Run identifier.
   * @param messages Validated conversation.
   * @returns The run view and whether this call created the run.
   */
  private async startReserved(
    runId: string,
    messages: ChatMessage[],
  ): Promise<{ run: RunView; created: boolean }> {
    if (await this.hasControls(runId)) {
      await this.adoptOrphan(runId);
      return { run: await this.viewOrThrow(runId), created: false };
    }
    if (!(await this.claim(runId, messages))) {
      await this.adoptOrphan(runId);
      return { run: await this.viewOrThrow(runId), created: false };
    }
    const run = await this.workflow.createRun({ runId });
    this.track(runId, run.start({ inputData: { messages } }));
    return { run: await this.viewOrThrow(runId), created: true };
  }

  async get(runId: string): Promise<RunView | undefined> {
    const stored = await readStoredRun(this.storage, WORKFLOW_NAME, runId);
    if (stored !== undefined) return viewOf(runId, stored);
    const row = await this.controlRow(runId);
    if (row === undefined) return undefined;
    return row.error === null
      ? { id: runId, status: "queued" }
      : { id: runId, status: "failed", error: row.error };
  }

  async pause(runId: string): Promise<RunView> {
    const current = await this.requireRun(runId);
    if (current !== undefined && FINAL_STATUSES.has(current.status)) {
      return viewOf(runId, current);
    }
    await this.setFlag(runId, "pause_requested", 1);
    return this.viewOrThrow(runId);
  }

  async resume(runId: string, input?: ResumeRunInput): Promise<RunView> {
    const stored = await this.requireRun(runId);
    if (this.executions.has(runId)) {
      throw new RunStateError("the run is already executing");
    }
    if (stored === undefined) {
      throw new RunStateError("the run has not started yet");
    }
    if (stored.status !== "suspended") {
      throw new RunStateError(`the run is ${viewOf(runId, stored).status}, not waiting for input`);
    }
    const messages = this.resumeMessages(stored, input?.answer);
    await this.setFlag(runId, "pause_requested", 0);
    const run = await this.workflow.createRun({ runId });
    this.track(runId, run.resume({ step: RESPOND, resumeData: { messages } }));
    return {
      ...viewOf(runId, stored),
      status: "running",
      question: undefined,
      waitingReason: undefined,
    };
  }

  async cancel(runId: string): Promise<RunView> {
    const stored = await this.requireRun(runId);
    if (stored !== undefined && FINAL_STATUSES.has(stored.status)) {
      return viewOf(runId, stored);
    }
    await this.setFlag(runId, "cancel_requested", 1);
    this.aborts.get(runId)?.abort(new Error("run cancelled"));
    const run = await this.workflow.createRun({ runId });
    await run.cancel();
    return this.viewOrThrow(runId);
  }

  async recover(): Promise<{ restarted: number }> {
    const runs = await this.storage.getStore("workflows");
    const listed = await runs?.listWorkflowRuns({ workflowName: WORKFLOW_NAME, status: "running" });
    const candidates = (listed?.runs ?? []).filter((r) => !this.executions.has(r.runId));
    const pass = this.mastra.restartAllActiveWorkflowRuns().catch((err: unknown) => {
      this.logger.error("workflow recovery failed", { error: describe(err) });
    });
    this.recovery = pass;
    const orphans = await this.state.query<ControlRow & { run_id: string }>(
      "SELECT run_id, input, error, updated_at FROM run_controls WHERE error IS NULL AND updated_at < ?",
      [this.cutoff()],
    );
    let adopted = 0;
    for (const row of orphans) {
      if (await this.adoptRow(row.run_id, row)) adopted += 1;
    }
    return { restarted: candidates.length + adopted };
  }

  /**
   * Number of runs in flight, including starts that hold a slot but have not begun executing.
   * @returns The count.
   */
  active(): number {
    return this.executions.size + this.reserved;
  }

  async drain(graceMs: number): Promise<DrainResult> {
    this.draining = true;
    const before = this.finished;
    const pending = [...this.executions.values()];
    if (this.recovery) pending.push(this.recovery);
    await Promise.race([Promise.all(pending), sleep(graceMs)]);
    return { finished: this.finished - before, checkpointed: this.executions.size };
  }

  async close(): Promise<void> {
    this.draining = true;
    await this.mastra.stopWorkers();
  }

  /**
   * Records a run id as claimed by this start, with the input it was started with.
   * @param runId Run identifier.
   * @param messages Conversation the run answers.
   * @returns True when the id was new; false when it already existed.
   */
  private async claim(runId: string, messages: ChatMessage[]): Promise<boolean> {
    const rows = await this.state.query<{ run_id: string }>(
      `INSERT INTO run_controls (run_id, pause_requested, cancel_requested, input, updated_at)
       VALUES (?, 0, 0, ?, ?) ON CONFLICT (run_id) DO NOTHING RETURNING run_id`,
      [runId, JSON.stringify(messages), new Date(this.now()).toISOString()],
    );
    return rows.length === 1;
  }

  /**
   * Reads the control row of a run.
   * @param runId Run identifier.
   * @returns The row, or undefined when the run id was never claimed.
   */
  private async controlRow(runId: string): Promise<ControlRow | undefined> {
    const rows = await this.state.query<ControlRow>(
      "SELECT input, error, updated_at FROM run_controls WHERE run_id = ?",
      [runId],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return { input: row.input ?? null, error: row.error ?? null, updated_at: row.updated_at ?? "" };
  }

  /**
   * The oldest claim time that is not yet orphaned.
   * @returns An ISO-8601 time.
   */
  private cutoff(): string {
    return new Date(this.now() - this.claimGraceMs).toISOString();
  }

  /**
   * Starts a claimed run whose workflow run was never created, if it is old enough to be orphaned.
   * @param runId Run identifier.
   * @returns True when this call started the run.
   */
  private async adoptOrphan(runId: string): Promise<boolean> {
    const row = await this.controlRow(runId);
    return row === undefined ? false : this.adoptRow(runId, row);
  }

  /**
   * Starts an orphaned claim from its stored input. A claim without usable input is recorded as
   * failed. The claim time is compare-and-set first, so only one caller starts the run.
   * @param runId Run identifier.
   * @param row The claim as read.
   * @returns True when this call started the run.
   */
  private async adoptRow(runId: string, row: ControlRow): Promise<boolean> {
    if (row.error !== null || this.executions.has(runId) || row.updated_at >= this.cutoff()) {
      return false;
    }
    if ((await readStoredRun(this.storage, WORKFLOW_NAME, runId)) !== undefined) return false;
    const messages = parseStoredInput(row.input);
    if (messages === undefined) {
      const reason = "no stored input: the run was claimed but its input was not recorded";
      this.logger.error("orphaned run cannot be started", { runId, reason });
      await this.markOrphan(runId, row.updated_at, reason);
      return false;
    }
    if (!(await this.swapClaimTime(runId, row.updated_at))) return false;
    const run = await this.workflow.createRun({ runId });
    this.track(runId, run.start({ inputData: { messages } }));
    this.logger.info("started orphaned run", { runId });
    return true;
  }

  /**
   * Moves a claim's time forward, only if it still has the time that was read. The winner of a
   * race is the only caller that starts the run.
   * @param runId Run identifier.
   * @param expected The claim time that was read.
   * @returns True when this call moved it.
   */
  private async swapClaimTime(runId: string, expected: string): Promise<boolean> {
    const rows = await this.state.query<{ run_id: string }>(
      `UPDATE run_controls SET updated_at = ? WHERE run_id = ? AND updated_at = ? AND error IS NULL
       RETURNING run_id`,
      [new Date(this.now()).toISOString(), runId, expected],
    );
    return rows.length === 1;
  }

  /**
   * Records that an orphaned claim cannot be started.
   * @param runId Run identifier.
   * @param expected The claim time that was read.
   * @param reason Why it cannot be started.
   */
  private async markOrphan(runId: string, expected: string, reason: string): Promise<void> {
    await this.state.query(
      "UPDATE run_controls SET error = ?, updated_at = ? WHERE run_id = ? AND updated_at = ? AND error IS NULL",
      [reason, new Date(this.now()).toISOString(), runId, expected],
    );
  }

  /**
   * Whether a run has controls recorded, meaning it was started through this service.
   * @param runId Run identifier.
   * @returns True when the run id is known.
   */
  private async hasControls(runId: string): Promise<boolean> {
    return (await this.controlRow(runId)) !== undefined;
  }

  /**
   * Reads a run that must exist.
   * @param runId Run identifier.
   * @returns The stored run, or undefined when it is known but not yet stored.
   * @throws RunNotFoundError when the run id is unknown.
   */
  private async requireRun(runId: string): Promise<StoredRun | undefined> {
    const stored = await readStoredRun(this.storage, WORKFLOW_NAME, runId);
    if (stored === undefined && !(await this.hasControls(runId))) {
      throw new RunNotFoundError(`no run with id "${runId}"`);
    }
    return stored;
  }

  /**
   * Reads the view of a run that must exist.
   * @param runId Run identifier.
   * @returns The view.
   * @throws RunNotFoundError when the run id is unknown.
   */
  private async viewOrThrow(runId: string): Promise<RunView> {
    const view = await this.get(runId);
    if (view === undefined) {
      throw new RunNotFoundError(`no run with id "${runId}"`);
    }
    return view;
  }

  /**
   * Sets one run control flag.
   * @param runId Run identifier.
   * @param column Flag column, a fixed name from this module.
   * @param value 0 or 1.
   */
  private async setFlag(
    runId: string,
    column: "pause_requested" | "cancel_requested",
    value: 0 | 1,
  ): Promise<void> {
    await this.state.query(
      `UPDATE run_controls SET ${column} = ?, updated_at = ? WHERE run_id = ?`,
      [value, new Date(this.now()).toISOString(), runId],
    );
  }

  /**
   * Builds the conversation a suspended run continues with.
   * @param stored Suspended run.
   * @param answer Answer from the caller, if any.
   * @returns The messages for the respond step.
   * @throws RunInputError when the answer does not fit the wait.
   */
  private resumeMessages(stored: StoredRun, answer: string | undefined): ChatMessage[] {
    const parsed = SuspendSchema.safeParse(stored.steps[RESPOND]?.suspendPayload);
    if (!parsed.success) {
      throw new Error("stored suspension payload is malformed");
    }
    const { reason, question, messages } = parsed.data;
    if (reason === "paused") {
      if (answer !== undefined) {
        throw new RunInputError("an answer is only accepted when the run waits for a question");
      }
      return messages;
    }
    if (answer === undefined) {
      throw new RunInputError("an answer is required to resume a run that asked a question");
    }
    return withAnswer(messages, question ?? "", answer);
  }

  /**
   * Keeps a launched execution in the active set until it settles.
   * @param runId Run identifier.
   * @param execution The framework call; its rejection is logged, not thrown.
   */
  private track(runId: string, execution: Promise<unknown>): void {
    const settled = execution
      .then(
        () => undefined,
        (err: unknown) => {
          this.logger.error("run execution failed", { runId, error: describe(err) });
        },
      )
      .finally(() => {
        this.executions.delete(runId);
        this.finished += 1;
      });
    this.executions.set(runId, settled);
  }
}

/**
 * Resolves after `ms` milliseconds.
 * @param ms Delay in milliseconds.
 * @returns A promise that resolves after the delay.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
