/**
 * Ports owned by the core. Adapters implement these interfaces; the agent
 * framework sits behind them and its types must never appear in this module.
 *
 * This module is types only and has no runtime code.
 */

/** Author of a chat message. */
export type Role = "system" | "user" | "assistant" | "tool";

/** A tool invocation requested by the model. */
export interface ToolCall {
  /** Provider-assigned call identifier. */
  id: string;
  /** Name of the tool to invoke. */
  name: string;
  /** Arguments as JSON text. */
  arguments: string;
}

/** One message in a chat conversation. */
export interface ChatMessage {
  /** Who authored the message. */
  role: Role;
  /** Text content, or null when the message only carries tool calls. */
  content: string | null;
  /** Tool calls requested by an assistant message. */
  toolCalls?: ToolCall[];
  /** Identifier of the tool call a `tool` message answers. */
  toolCallId?: string;
  /** Name of the tool or author, when the provider needs it. */
  name?: string;
}

/** A tool the model may call, described with a JSON Schema for its parameters. */
export interface ToolSpec {
  /** Unique tool name. */
  name: string;
  /** Human-readable description shown to the model. */
  description: string;
  /** JSON Schema describing the arguments. */
  parameters: Record<string, unknown>;
}

/** Input to a chat completion. */
export interface ChatRequest {
  /** Conversation so far. */
  messages: ChatMessage[];
  /** Tools the model may call. */
  tools?: ToolSpec[];
  /** Whether the model may, must or must not call tools. */
  toolChoice?: "auto" | "none" | "required";
  /** Sampling temperature. */
  temperature?: number;
  /** Maximum number of tokens to generate. */
  maxTokens?: number;
  /** Cancels the request when aborted. */
  signal?: AbortSignal;
}

/** Token accounting for one call. */
export interface Usage {
  /** Tokens in the prompt. */
  promptTokens: number;
  /** Tokens generated. */
  completionTokens: number;
}

/** Why generation stopped. */
export type FinishReason = "stop" | "tool_calls" | "length" | "error";

/** A complete, non-streamed chat response. */
export interface ChatResponse {
  /** Generated text, or null when the response is only tool calls. */
  content: string | null;
  /** Tool calls the model requested. */
  toolCalls: ToolCall[];
  /** Why generation stopped. */
  finishReason: FinishReason;
  /** Token usage, when the provider reports it. */
  usage?: Usage;
}

/** One increment of a streamed chat response. */
export type ChatChunk =
  | { type: "text"; delta: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: "finish"; finishReason: FinishReason; usage?: Usage };

/** Port for a chat and embedding model provider. */
export interface LlmProvider {
  /** Stable identifier of this provider instance. */
  readonly id: string;
  /** Model name used for requests. */
  readonly model: string;
  /** Performs a non-streamed chat completion. */
  chat(req: ChatRequest): Promise<ChatResponse>;
  /** Performs a streamed chat completion. */
  chatStream(req: ChatRequest): AsyncIterable<ChatChunk>;
  /** Embeds texts with the provider's embedding model. */
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
  /** Resolves when the provider is reachable, rejects otherwise. */
  health(signal?: AbortSignal): Promise<void>;
}

/** Port for a standalone embedding model. */
export interface Embedder {
  /** Stable identifier of this embedder instance. */
  readonly id: string;
  /** Model identifier. */
  readonly modelId: string;
  /** Vector dimension produced by the model. */
  dimension(): Promise<number>;
  /** Embeds texts into vectors. */
  embed(texts: string[]): Promise<number[][]>;
  /** Resolves when the embedder is usable, rejects otherwise. */
  health(): Promise<void>;
}

/** A value bindable to a SQL placeholder. */
export type SqlValue = string | number | bigint | boolean | null | Uint8Array;

/** Port for running parameterised SQL. Adapters translate `?` placeholders. */
export interface SqlExecutor {
  /**
   * Runs a query and returns its rows.
   * @param sql SQL text using `?` placeholders.
   * @param params Values bound to the placeholders, in order.
   */
  query<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

/** Port for durable relational state with migrations and named locks. */
export interface StateStore extends SqlExecutor {
  /** Backend in use. */
  readonly kind: "libsql" | "postgres";
  /** Applies pending migrations. */
  migrate(): Promise<void>;
  /** Resolves when the store is reachable, rejects otherwise. */
  health(): Promise<void>;
  /** Releases connections. */
  close(): Promise<void>;
  /**
   * Runs `fn` while holding the named lock. The executor passed to `fn` is not
   * necessarily a transaction.
   * @param name Lock name; callers with the same name are serialised.
   * @param fn Work to perform with the transaction executor.
   */
  withLock<T>(name: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /** Opaque handle for the framework layer. */
  native(): unknown;
}

/** A vector to store with its metadata. */
export interface VectorItem {
  /** Unique identifier within the index. */
  id: string;
  /** Embedding vector. */
  vector: number[];
  /** Filterable metadata. */
  metadata: Record<string, unknown>;
}

/** A nearest-neighbour result. */
export interface VectorMatch {
  /** Identifier of the matched item. */
  id: string;
  /** Similarity score; higher is closer. */
  score: number;
  /** Metadata stored with the item. */
  metadata: Record<string, unknown>;
}

/** Port for named vector indexes. */
export interface VectorStore {
  /** Backend in use. */
  readonly kind: "libsql" | "pgvector";
  /** Creates the index if it is missing, or verifies its dimension. */
  ensureIndex(name: string, dimension: number): Promise<void>;
  /** Inserts or replaces items. */
  upsert(name: string, items: VectorItem[]): Promise<void>;
  /** Returns the `topK` nearest items, optionally filtered by metadata. */
  query(
    name: string,
    vector: number[],
    topK: number,
    filter?: Record<string, unknown>,
  ): Promise<VectorMatch[]>;
  /** Deletes items whose metadata matches `filter`. */
  deleteWhere(name: string, filter: Record<string, unknown>): Promise<void>;
  /** Lists existing index names. */
  listIndexes(): Promise<string[]>;
  /** Returns the dimension and item count of an index. */
  describeIndex(name: string): Promise<{ dimension: number; count: number }>;
  /** Removes an index and its items. */
  deleteIndex(name: string): Promise<void>;
  /** Resolves when the store is reachable, rejects otherwise. */
  health(): Promise<void>;
  /** Releases connections. */
  close(): Promise<void>;
}

/** One document produced by a RAG source. */
export interface RagDocument {
  /** Stable identifier of the document, such as a path or URL. */
  uri: string;
  /** Loads the document text. */
  load(): Promise<string>;
}

/** Port for a source of documents to index for retrieval. */
export interface RagSource {
  /** Stable identifier of this source. */
  readonly id: string;
  /** Source kind, such as `folder`. */
  readonly type: string;
  /** Rejects when the source is misconfigured or unreachable. */
  check(): Promise<void>;
  /** Enumerates the documents in the source. */
  list(): AsyncIterable<RagDocument>;
}

/** Metadata for one loaded skill. */
export interface SkillInfo {
  /** Skill name. */
  name: string;
  /** Skill description. */
  description: string;
  /** Directory the skill was loaded from. */
  dir: string;
  /** Where the skill came from. */
  source: string;
}

/** A skill that was rejected during loading, with the reasons. */
export interface SkippedSkill {
  /** Directory of the rejected skill. */
  dir: string;
  /** Where the skill came from. */
  source: string;
  /** Why the skill was not loaded. */
  reasons: string[];
}

/** Result of loading skills: what loaded and what was skipped. */
export interface SkillCatalog {
  /** Skills that loaded successfully. */
  loaded: SkillInfo[];
  /** Skills that were skipped. */
  skipped: SkippedSkill[];
}

/** Per-invocation context passed to a tool. */
export interface ToolContext {
  /** Key that makes a side-effecting call idempotent when retried. */
  idempotencyKey?: string;
  /** Cancels the call when aborted. */
  signal?: AbortSignal;
}

/** A tool the agent can execute. */
export interface AgentTool {
  /** Unique tool name. */
  name: string;
  /** Description shown to the model. */
  description: string;
  /** JSON Schema for the arguments. */
  inputSchema: Record<string, unknown>;
  /** Whether the tool changes state outside the agent. */
  sideEffects: boolean;
  /** Where the tool comes from. */
  source: string;
  /** Runs the tool. */
  execute(args: unknown, ctx: ToolContext): Promise<unknown>;
}

/** Port for a group of tools that share a lifecycle. */
export interface ToolProvider {
  /** Stable identifier of this provider. */
  readonly id: string;
  /** Starts the provider and makes its tools available. */
  start(): Promise<void>;
  /** Returns the tools currently available. */
  tools(): AgentTool[];
  /** Stops the provider and releases its resources. */
  close(): Promise<void>;
}

/** Severity of a log record. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Structured fields attached to a log record. */
export type LogFields = Record<string, unknown>;

/** Port for structured logging. */
export interface Logger {
  /** Logs at debug level. */
  debug(msg: string, f?: LogFields): void;
  /** Logs at info level. */
  info(msg: string, f?: LogFields): void;
  /** Logs at warn level. */
  warn(msg: string, f?: LogFields): void;
  /** Logs at error level. */
  error(msg: string, f?: LogFields): void;
  /** Returns a logger that adds `f` to every record and shares this logger's level. */
  child(f: LogFields): Logger;
  /** Changes the minimum level for this logger and its children. */
  setLevel(l: LogLevel): void;
}
