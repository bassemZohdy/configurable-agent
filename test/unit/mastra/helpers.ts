import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
  FinishReason,
  LlmProvider,
  Logger,
  LogLevel,
  ToolCall,
  Usage,
} from "../../../src/core/ports.js";

/** A scripted non-streamed or streamed reply for {@link ScriptedLlm}. */
export interface ScriptedReply {
  /** Text content of the reply. */
  text?: string | null;
  /** Tool calls the model requests. */
  toolCalls?: ToolCall[];
  /** Finish reason. Defaults to `tool_calls` when tool calls exist, otherwise `stop`. */
  finishReason?: FinishReason;
  /** Token usage reported with the reply. */
  usage?: Usage;
  /** Raw chunks to emit when streamed. Overrides the chunks derived from the fields above. */
  chunks?: ChatChunk[];
  /** Error thrown after the chunks have been emitted. */
  errorAfterChunks?: Error;
  /** Emits the chunks, then waits until the request signal aborts. */
  hangUntilAborted?: boolean;
}

/** Scripted in-memory LlmProvider that records every request it receives. */
export class ScriptedLlm implements LlmProvider {
  /** Identifier of the provider. */
  readonly id = "scripted";
  /** Requests received, in order. */
  readonly requests: ChatRequest[] = [];
  private current: string;
  private profileValue: "full" | "reduced" = "full";

  /**
   * @param replies Replies handed out in order; the last one repeats once the list is exhausted.
   * @param model Initial model name.
   */
  constructor(
    private readonly replies: ScriptedReply[],
    model = "scripted-model",
  ) {
    this.current = model;
  }

  /** Model name of the provider's current endpoint. */
  get model(): string {
    return this.current;
  }

  /**
   * Switches the model name, as a failover would.
   * @param name New model name.
   */
  setModel(name: string): void {
    this.current = name;
  }

  /**
   * Sets the profile reported to the runtime.
   * @param p Profile name.
   */
  setProfile(p: "full" | "reduced"): void {
    this.profileValue = p;
  }

  /** @returns The active profile. */
  profile(): "full" | "reduced" {
    return this.profileValue;
  }

  /**
   * Returns the next scripted reply.
   * @param req Request being served.
   * @returns The reply for this request.
   */
  private next(req: ChatRequest): ScriptedReply {
    this.requests.push(req);
    const index = Math.min(this.requests.length - 1, this.replies.length - 1);
    const reply = this.replies[index];
    if (!reply) throw new Error("ScriptedLlm has no replies");
    return reply;
  }

  /**
   * Non-streamed completion.
   * @param req Request.
   * @returns The scripted response.
   */
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const r = this.next(req);
    const toolCalls = r.toolCalls ?? [];
    return {
      content: r.text ?? null,
      toolCalls,
      finishReason: r.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
      ...(r.usage ? { usage: r.usage } : {}),
    };
  }

  /**
   * Streamed completion driven by the scripted reply.
   * @param req Request.
   * @yields Chunks of the scripted reply.
   */
  async *chatStream(req: ChatRequest): AsyncGenerator<ChatChunk> {
    const r = this.next(req);
    for (const chunk of r.chunks ?? chunksFor(r)) yield chunk;
    if (r.hangUntilAborted) {
      await new Promise((_, reject) => {
        req.signal?.addEventListener("abort", () => reject(req.signal?.reason));
      });
    }
    if (r.errorAfterChunks) throw r.errorAfterChunks;
  }

  /** Embeddings are not used by these tests. */
  async embed(): Promise<number[][]> {
    throw new Error("embed not scripted");
  }

  /** Always healthy. */
  async health(): Promise<void> {}
}

/**
 * Derives stream chunks from a scripted reply: text in 3-character deltas, and each tool
 * call's arguments split into two deltas so assembly across chunks is exercised.
 * @param r Scripted reply.
 * @returns Chunks ending with a finish chunk.
 */
function chunksFor(r: ScriptedReply): ChatChunk[] {
  const out: ChatChunk[] = [];
  const text = r.text ?? "";
  for (let i = 0; i < text.length; i += 3) out.push({ type: "text", delta: text.slice(i, i + 3) });
  (r.toolCalls ?? []).forEach((call, index) => {
    const half = Math.ceil(call.arguments.length / 2);
    out.push({ type: "tool_call", index, id: call.id, name: call.name });
    out.push({ type: "tool_call", index, argumentsDelta: call.arguments.slice(0, half) });
    out.push({ type: "tool_call", index, argumentsDelta: call.arguments.slice(half) });
  });
  const toolCalls = r.toolCalls ?? [];
  out.push({
    type: "finish",
    finishReason: r.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
    ...(r.usage ? { usage: r.usage } : {}),
  });
  return out;
}

/** One record captured by {@link RecordingLogger}. */
export interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  fields: Record<string, unknown>;
}

/** Severity order used to filter records. */
const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** Logger that keeps every record in memory so tests can assert on warnings. */
export class RecordingLogger implements Logger {
  readonly entries: LogEntry[];
  private level: LogLevel = "debug";

  /**
   * @param entries Shared record list; children append to the same list.
   * @param base Fields added to every record.
   */
  constructor(
    entries: LogEntry[] = [],
    private readonly base: Record<string, unknown> = {},
  ) {
    this.entries = entries;
  }

  /** @inheritdoc */
  debug(msg: string, f?: Record<string, unknown>): void {
    this.write("debug", msg, f);
  }
  /** @inheritdoc */
  info(msg: string, f?: Record<string, unknown>): void {
    this.write("info", msg, f);
  }
  /** @inheritdoc */
  warn(msg: string, f?: Record<string, unknown>): void {
    this.write("warn", msg, f);
  }
  /** @inheritdoc */
  error(msg: string, f?: Record<string, unknown>): void {
    this.write("error", msg, f);
  }
  /** @inheritdoc */
  child(f: Record<string, unknown>): Logger {
    return new RecordingLogger(this.entries, { ...this.base, ...f });
  }
  /** @inheritdoc */
  setLevel(l: LogLevel): void {
    this.level = l;
  }

  private write(level: LogEntry["level"], msg: string, f?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) return;
    this.entries.push({ level, msg, fields: { ...this.base, ...f } });
  }
}
