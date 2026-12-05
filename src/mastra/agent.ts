/**
 * The service's single agent, built on Mastra. Ports-level tools, instructions, skills and the
 * model are supplied through getters that are read on every request, so hot reloads and MCP
 * circuit breakers take effect without a restart. Mastra types stay inside this framework layer.
 *
 * Design: one Mastra `Agent` is built per request. That is cheap, and it keeps the per-request
 * step cap, the tool-call counter and the extra tools out of shared mutable state.
 */
import { Agent } from "@mastra/core/agent";
import type { MessageListInput } from "@mastra/core/agent/message-list";
import type { StandardSchemaWithJSON } from "@mastra/core/schema";
import { createTool } from "@mastra/core/tools";
import type {
  AgentTool,
  ChatMessage,
  LlmProvider,
  Logger,
  ToolContext,
  Usage,
} from "../core/ports.js";
import { createModelBridge, type LanguageModelV2 } from "./model-bridge.js";

/** Model-call cap used by the reduced (small local model) profile: one tool round plus the answer. */
const REDUCED_MAX_STEPS = 2;

/** Identifiers of the run a tool call belongs to, supplied by the caller. */
export interface RunContext {
  /** Identifier of the run. */
  runId: string;
  /** Identifier of the step within the run. */
  stepId: string;
}

/** Options for {@link createAgentRuntime}. */
export interface AgentRuntimeOptions {
  /** Agent name, also used as its identifier. */
  name: string;
  /** Returns the configured instructions. Read on every request. */
  instructions: () => string;
  /** LLM provider that also reports its prompt profile. */
  llm: LlmProvider & { profile(): "full" | "reduced" };
  /** Returns the tools currently available. Read on every request. */
  tools: () => AgentTool[];
  /** Returns absolute directories of pre-validated skills. Read on every request. */
  skillDirs: () => string[];
  /** Model-call cap for the full profile. */
  maxSteps: number;
  /** Logger for dropped and failed tool calls. */
  logger: Logger;
  /**
   * Wraps every tool execution, for example to attach an idempotency key, to short-circuit with
   * a stored result, or to apply a circuit breaker. The wrapper may throw; the agent turns that
   * into an error result for the model.
   */
  wrapToolCall?: <T>(
    info: { tool: AgentTool; args: unknown; runContext?: RunContext; signal?: AbortSignal },
    call: (ctx: ToolContext) => Promise<T>,
  ) => Promise<T>;
}

/** Input to one agent request. */
export interface AgentInput {
  /** Conversation so far. Client system messages follow the configured instructions. */
  messages: ChatMessage[];
  /** Cancels the request when aborted. */
  signal?: AbortSignal;
  /** Identifiers passed to `wrapToolCall`. */
  runContext?: RunContext;
  /** Tools added for this request only. */
  extraTools?: AgentTool[];
}

/** One tool call made during a request. */
export interface ToolCallRecord {
  /** Tool name. */
  name: string;
  /** Arguments the model supplied. */
  args: unknown;
  /** Value returned by the tool, when it succeeded. */
  result?: unknown;
  /** Error message, when the call failed or was dropped. */
  error?: string;
}

/** Outcome of one agent request. */
export interface AgentResult {
  /** Final text of the answer. */
  text: string;
  /** Why generation stopped. */
  finishReason: "stop" | "length" | "tool_calls" | "error";
  /** Token usage, when reported. */
  usage?: Usage;
  /** Every tool call made, in order. */
  toolCalls: ToolCallRecord[];
  /** Profile the request ran with. */
  profile: "full" | "reduced";
}

/** One event of a streamed request. */
export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; phase: "start" | "end"; error?: string }
  | { type: "finish"; result: AgentResult };

/** The agent runtime used by the API layer. */
export interface AgentRuntime {
  /**
   * Runs a request to completion.
   * @param input Messages and per-request options.
   * @returns The final result.
   * @throws Error when the model cannot be reached or the request is aborted.
   */
  generate(input: AgentInput): Promise<AgentResult>;
  /**
   * Runs a request and yields events as they happen.
   * @param input Messages and per-request options.
   * @returns Events ending with a finish event.
   * @throws Error when the stream fails mid-way.
   */
  stream(input: AgentInput): AsyncIterable<AgentEvent>;
  /**
   * Describes the current capabilities. Reads the profile and getters now.
   * @returns Profile, effective step cap, tool names and skill count.
   */
  describe(): { profile: "full" | "reduced"; maxSteps: number; tools: string[]; skills: number };
}

/**
 * Creates the agent runtime.
 * @param opts Runtime configuration and the getters read per request.
 * @returns A runtime that serves generate, stream and describe.
 */
export function createAgentRuntime(opts: AgentRuntimeOptions): AgentRuntime {
  const model = createModelBridge(opts.llm);
  return {
    async generate(input) {
      const run = startRun(opts, model, input);
      const out = await run.agent.generate(run.messages, run.options);
      // Read after the call: a failover during the request changes the endpoint that answered.
      return buildResult(run, out.text, out.finishReason, out.usage, opts.llm.profile());
    },
    stream(input) {
      return streamEvents(startRun(opts, model, input), () => opts.llm.profile());
    },
    describe() {
      const profile = opts.llm.profile();
      return {
        profile,
        maxSteps: stepCap(opts, profile),
        tools: opts.tools().map((t) => t.name),
        skills: opts.skillDirs().length,
      };
    },
  };
}

/** Per-request state, built once per call. */
interface Run {
  agent: Agent;
  messages: MessageListInput;
  options: { maxSteps: number; abortSignal?: AbortSignal };
  scope: RequestScope;
  profile: "full" | "reduced";
}

/**
 * Returns the model-call cap for a profile.
 * @param opts Runtime options with the full-profile cap.
 * @param profile Active profile.
 * @returns The cap for this request.
 */
function stepCap(opts: AgentRuntimeOptions, profile: "full" | "reduced"): number {
  return profile === "reduced" ? REDUCED_MAX_STEPS : opts.maxSteps;
}

/**
 * Reads the per-request getters and builds the agent for one request.
 * @param opts Runtime options.
 * @param model Model bridge shared by all requests.
 * @param input Request input.
 * @returns Everything one run needs.
 * @throws RangeError when the input has no messages.
 */
function startRun(opts: AgentRuntimeOptions, model: LanguageModelV2, input: AgentInput): Run {
  if (input.messages.length === 0) throw new RangeError("at least one message is required");
  const profile = opts.llm.profile();
  const scope = new RequestScope(opts, profile, input);
  const tools = [...opts.tools(), ...(input.extraTools ?? [])];
  const skills = opts.skillDirs();
  const agent = new Agent({
    id: opts.name,
    name: opts.name,
    instructions: opts.instructions(),
    model,
    tools: toolRecord(tools, scope),
    ...(skills.length > 0 ? { skills } : {}),
  });
  return {
    agent,
    // The shapes built by toModelMessage are the AI SDK message shapes Mastra accepts.
    messages: input.messages.map(toModelMessage) as MessageListInput,
    options: { maxSteps: stepCap(opts, profile), abortSignal: input.signal },
    scope,
    profile,
  };
}

/**
 * Converts ports tools to the Mastra tool record, rejecting duplicate names.
 * @param tools Tools to expose.
 * @param scope Request scope that executes them.
 * @returns Tools keyed by name.
 * @throws Error when two tools share a name.
 */
function toolRecord(tools: AgentTool[], scope: RequestScope) {
  const record: Record<string, ReturnType<typeof createTool>> = {};
  for (const tool of tools) {
    if (record[tool.name]) throw new Error(`duplicate tool name "${tool.name}"`);
    record[tool.name] = scope.mastraTool(tool);
  }
  return record;
}

/**
 * Wraps a JSON Schema as a standard schema with JSON output, so Mastra forwards the schema to
 * the model as-is. Validation is left to the tool itself, so the wrapper passes values through.
 * @param schema JSON Schema for the tool's arguments.
 * @returns A schema object Mastra's `createTool` accepts.
 */
function jsonSchemaInput(schema: Record<string, unknown>): StandardSchemaWithJSON {
  return {
    "~standard": {
      version: 1,
      vendor: "configurable-agent",
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        input: () => schema,
        output: () => schema,
      },
    },
  } as unknown as StandardSchemaWithJSON;
}

/** Executes tools for one request, applying the reduced-profile limit and error handling. */
class RequestScope {
  /** Every tool call made in this request, in order. */
  readonly toolCalls: ToolCallRecord[] = [];
  private executed = 0;

  /**
   * @param opts Runtime options holding the wrapper and logger.
   * @param profile Profile of this request.
   * @param input Request input holding the run context.
   */
  constructor(
    private readonly opts: AgentRuntimeOptions,
    private readonly profile: "full" | "reduced",
    private readonly input: AgentInput,
  ) {}

  /**
   * Builds the Mastra tool for one ports tool.
   * @param tool Tool to expose.
   * @returns A Mastra tool whose execution goes through this scope.
   */
  mastraTool(tool: AgentTool) {
    return createTool({
      id: tool.name,
      description: tool.description,
      inputSchema: jsonSchemaInput(tool.inputSchema),
      execute: async (args: unknown, context?: { abortSignal?: AbortSignal }) =>
        this.invoke(tool, args, context?.abortSignal),
    });
  }

  /**
   * Runs one tool call. Failures and dropped calls become error results for the model, so the
   * request continues.
   * @param tool Tool to run.
   * @param args Arguments from the model.
   * @param signal Abort signal of the request.
   * @returns The tool's result, or `{ error }` when it failed or was dropped.
   */
  private async invoke(tool: AgentTool, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const record: ToolCallRecord = { name: tool.name, args };
    this.toolCalls.push(record);
    if (this.profile === "reduced" && this.executed > 0) {
      const message = `${tool.name} not run: the reduced profile allows one tool call per request`;
      record.error = message;
      this.opts.logger.warn("dropped tool call", { tool: tool.name, reason: "reduced profile" });
      return { error: message };
    }
    this.executed++;
    try {
      const result = await this.runWrapped(tool, args, signal);
      record.result = result;
      return result;
    } catch (err) {
      const message = errorMessage(err);
      record.error = message;
      this.opts.logger.warn("tool call failed", { tool: tool.name, error: message });
      return { error: `${tool.name} failed: ${message}` };
    }
  }

  /**
   * Executes the tool through the optional `wrapToolCall`.
   * @param tool Tool to run.
   * @param args Arguments from the model.
   * @param signal Abort signal of the request.
   * @returns The tool's result.
   */
  private runWrapped(tool: AgentTool, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const call = (ctx: ToolContext) => tool.execute(args, ctx);
    if (this.opts.wrapToolCall) {
      return this.opts.wrapToolCall(
        { tool, args, runContext: this.input.runContext, signal },
        call,
      );
    }
    return call({ signal });
  }
}

/**
 * Converts a ports message to the shape Mastra's message list accepts.
 * @param message Message from the caller.
 * @returns The Mastra message.
 * @throws RangeError when a tool message has no call id or a tool call has invalid JSON arguments.
 */
function toModelMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content: message.content ?? "" };
    case "assistant":
      return assistantMessage(message);
    case "tool":
      if (!message.toolCallId) throw new RangeError("tool message needs a toolCallId");
      return {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: message.toolCallId,
            toolName: message.name ?? "tool",
            output: { type: "text", value: message.content ?? "" },
          },
        ],
      };
  }
}

/**
 * Builds an assistant message with optional text and tool-call parts.
 * @param message Assistant message from the caller.
 * @returns The Mastra assistant message.
 * @throws RangeError when a tool call's arguments are not valid JSON.
 */
function assistantMessage(message: ChatMessage): Record<string, unknown> {
  const calls = (message.toolCalls ?? []).map((call) => ({
    type: "tool-call",
    toolCallId: call.id,
    toolName: call.name,
    input: parseArguments(call.id, call.arguments),
  }));
  if (calls.length === 0) return { role: "assistant", content: message.content ?? "" };
  const parts: Array<Record<string, unknown>> = [];
  if (message.content) parts.push({ type: "text", text: message.content });
  return { role: "assistant", content: [...parts, ...calls] };
}

/**
 * Parses the JSON arguments of a tool call.
 * @param id Call identifier, for the error message.
 * @param json Arguments as JSON text.
 * @returns The parsed value.
 * @throws RangeError when the text is not valid JSON.
 */
function parseArguments(id: string, json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    throw new RangeError(`tool call ${id} arguments are not valid JSON`);
  }
}

/**
 * Builds the final result from a completed run.
 * @param run The run that produced the output.
 * @param text Final text.
 * @param finishReason Mastra finish reason.
 * @param usage Mastra usage, when reported.
 * @returns The agent result.
 */
function buildResult(
  run: Run,
  text: string,
  finishReason: unknown,
  usage: { inputTokens?: number; outputTokens?: number } | undefined,
  profile: "full" | "reduced",
): AgentResult {
  return {
    text,
    finishReason: mapFinishReason(finishReason),
    usage: usage
      ? { promptTokens: usage.inputTokens ?? 0, completionTokens: usage.outputTokens ?? 0 }
      : undefined,
    toolCalls: [...run.scope.toolCalls],
    profile,
  };
}

/**
 * Maps a Mastra finish reason to the port vocabulary. Anything unrecognised is an error.
 * @param reason Mastra finish reason.
 * @returns The port finish reason.
 */
function mapFinishReason(reason: unknown): AgentResult["finishReason"] {
  switch (reason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool-calls":
      return "tool_calls";
    default:
      return "error";
  }
}

/**
 * Streams a run as agent events, ending with the finish event.
 * @param run The prepared run.
 * @yields Text deltas, tool start and end events, then the finish event.
 */
async function* streamEvents(
  run: Run,
  currentProfile: () => "full" | "reduced",
): AsyncGenerator<AgentEvent> {
  const out = await run.agent.stream(run.messages, run.options);
  for await (const part of out.fullStream as AsyncIterable<StreamPart>) {
    if (part.type === "error") throw streamFailure(part.payload);
    const event = toEvent(part);
    if (event) yield event;
  }
  const [text, finishReason, usage] = await Promise.all([out.text, out.finishReason, out.usage]);
  yield {
    type: "finish",
    result: buildResult(run, text, finishReason, usage, currentProfile()),
  };
}

/** The subset of a Mastra stream part this module reads. */
interface StreamPart {
  type: string;
  payload?: Record<string, unknown>;
}

/**
 * Converts the error part of a Mastra stream into a thrown error. Mastra reports provider
 * failures as stream parts rather than rejections, so the runtime must rethrow them.
 * @param payload Payload of the error part.
 * @returns The error to throw.
 */
function streamFailure(payload: Record<string, unknown> | undefined): Error {
  const cause = payload?.error;
  return cause instanceof Error ? cause : new Error(`LLM stream failed: ${String(cause)}`);
}

/**
 * Maps one Mastra stream part to an agent event, if it is one the caller sees.
 * @param part Mastra stream part.
 * @returns The event, or undefined for parts that are not surfaced.
 */
function toEvent(part: StreamPart): AgentEvent | undefined {
  const payload = part.payload ?? {};
  switch (part.type) {
    case "text-delta":
      return { type: "text", delta: String(payload.text ?? "") };
    case "tool-call":
      return { type: "tool", name: String(payload.toolName), phase: "start" };
    case "tool-result": {
      const error = failureOf(payload.result);
      return {
        type: "tool",
        name: String(payload.toolName),
        phase: "end",
        ...(error !== undefined ? { error } : {}),
      };
    }
    default:
      return undefined;
  }
}

/**
 * Detects the `{ error }` result that {@link RequestScope} returns for a failed or dropped call.
 * @param result Tool result as seen in the stream.
 * @returns The error message, or undefined when the result is not a failure.
 */
function failureOf(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const keys = Object.keys(result);
  const error = (result as { error?: unknown }).error;
  return keys.length === 1 && typeof error === "string" ? error : undefined;
}

/**
 * Describes an unknown thrown value.
 * @param err Thrown value.
 * @returns Its message.
 */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
