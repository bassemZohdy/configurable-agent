/**
 * Run API types shared by the API layer and the framework layer. This module has no runtime
 * dependencies, so `src/api/**` can import it without pulling in the agent framework.
 */
import type { ChatMessage } from "./ports.js";

/** Lifecycle state of a run as the API reports it. */
export type RunStatus =
  | "queued"
  | "running"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "cancelled";

/** Public view of one run. */
export interface RunView {
  /** Stable run identifier. */
  id: string;
  /** Current status. */
  status: RunStatus;
  /** Final answer text, when completed. */
  output?: string;
  /** Masked error message, when failed. */
  error?: string;
  /** Question the agent asked, when waiting for an answer. */
  question?: string;
  /** Why the run waits, when waiting for input. */
  waitingReason?: "agent_question" | "paused";
  /** ISO-8601 creation time. */
  createdAt?: string;
  /** ISO-8601 time of the last change. */
  updatedAt?: string;
  /** Prompt profile the run executes with. */
  profile?: "full" | "reduced";
}

/** Input to {@link RunService.start}. */
export interface StartRunInput {
  /** Conversation the agent answers. */
  messages: ChatMessage[];
  /** Caller-chosen stable identifier. Starting an existing id returns that run. */
  runId?: string;
}

/** Input to {@link RunService.resume}. */
export interface ResumeRunInput {
  /** Answer to the agent's question. Required when the run waits for a question. */
  answer?: string;
}

/** Result of {@link RunService.drain}. */
export interface DrainResult {
  /** Runs that finished while waiting. */
  finished: number;
  /** Runs still in flight when the grace period ended; they resume from their stored snapshots. */
  checkpointed: number;
}

/** Operations on durable agent runs. */
export interface RunService {
  /**
   * Starts a run, or returns the existing run for the same id.
   * @param input Messages and optional stable run id.
   * @returns The run view and whether this call created it.
   * @throws RunLimitError when the concurrency limit is reached.
   * @throws RunDrainingError when the service is draining.
   * @throws RunInputError when the messages are empty or malformed.
   */
  start(input: StartRunInput): Promise<{ run: RunView; created: boolean }>;
  /**
   * Reads a run.
   * @param runId Run identifier.
   * @returns The view, or undefined when the run is unknown.
   */
  get(runId: string): Promise<RunView | undefined>;
  /**
   * Requests a pause at the next safe point. A finished run is returned unchanged.
   * @param runId Run identifier.
   * @returns The run view.
   * @throws RunNotFoundError when the run is unknown.
   */
  pause(runId: string): Promise<RunView>;
  /**
   * Continues a run that waits for input, or resumes a paused one.
   * @param runId Run identifier.
   * @param input Optional answer to the agent's question.
   * @returns The run view after the resume was requested.
   * @throws RunNotFoundError when the run is unknown.
   * @throws RunStateError when the run is not waiting.
   * @throws RunInputError when the answer does not fit the wait.
   */
  resume(runId: string, input?: ResumeRunInput): Promise<RunView>;
  /**
   * Cancels a run. A finished run is returned unchanged.
   * @param runId Run identifier.
   * @returns The run view.
   * @throws RunNotFoundError when the run is unknown.
   */
  cancel(runId: string): Promise<RunView>;
  /**
   * Re-drives runs whose process stopped. Call once at boot.
   * @returns How many runs were restarted.
   */
  recover(): Promise<{ restarted: number }>;
  /** Number of runs executing in this process. */
  active(): number;
  /**
   * Stops accepting runs and waits for the ones in flight.
   * @param graceMs Milliseconds to wait before leaving the rest to their stored snapshots.
   * @returns How many finished and how many were left in flight.
   */
  drain(graceMs: number): Promise<DrainResult>;
  /**
   * Returns the workflows the MCP endpoint exposes. The shape belongs to the framework layer.
   * @returns An opaque value for `createMcpHandler`.
   */
  mcpWorkflows(): unknown;
  /** Stops background work and releases the framework's resources. */
  close(): Promise<void>;
}

/** Base class of run errors that the API maps to HTTP statuses. */
export class RunError extends Error {
  /**
   * @param message Client-facing message.
   */
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The run id is unknown. */
export class RunNotFoundError extends RunError {}

/** The run is not in a state that allows the request. */
export class RunStateError extends RunError {}

/** The request does not fit the run's wait, such as an answer when no question is pending. */
export class RunInputError extends RunError {}

/** The concurrency limit is reached. */
export class RunLimitError extends RunError {
  /** Suggested wait before retrying, in seconds. */
  readonly retryAfterSeconds: number;

  /**
   * @param limit Configured concurrency limit.
   * @param retryAfterSeconds Suggested wait before retrying.
   */
  constructor(limit: number, retryAfterSeconds: number) {
    super(`concurrent run limit of ${limit} reached`);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The service is draining and accepts no new runs. */
export class RunDrainingError extends RunError {}
