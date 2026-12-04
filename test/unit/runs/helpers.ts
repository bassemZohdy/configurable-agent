import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibSQLStore } from "@mastra/libsql";
import { LibsqlStateStore } from "../../../src/adapters/state/libsql.js";
import { MIGRATIONS, runMigrations } from "../../../src/adapters/state/migrations.js";
import { RUNS_MIGRATION } from "../../../src/adapters/state/migrations-runs.js";

/** A migrated state store on a temporary SQLite file, plus the directory to remove afterwards. */
export interface TempState {
  /** Store with the agent tables, the idempotency table and the run controls table. */
  state: LibsqlStateStore;
  /** Absolute path of the database file. */
  dbPath: string;
  /** Closes the store and removes the directory. */
  dispose(): Promise<void>;
}

/**
 * Opens a fresh SQLite state store and applies every migration, including the runs migration.
 * The Mastra tables are created through the framework's own init, as production does.
 * @param prefix Prefix of the temporary directory name.
 * @returns The migrated store and its disposer.
 */
export async function openTempState(prefix = "runs-"): Promise<TempState> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "state.db");
  const state = new LibsqlStateStore({ url: `file:${dbPath}` });
  await migrateRuns(state);
  return {
    state,
    dbPath,
    async dispose() {
      await state.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Applies the shipped migrations plus the runs migration. Mirrors what `migrate()` does once the
 * runs migration is merged into `migrations.ts`.
 * @param state Store to migrate.
 */
export async function migrateRuns(state: LibsqlStateStore): Promise<void> {
  await runMigrations(state, {
    migrations: [...MIGRATIONS, RUNS_MIGRATION],
    codeVersion: 2,
    frameworkInit: () => (state.native() as LibSQLStore).init(),
  });
}

/** One scripted model reply for {@link RunLlm}. */
export interface RunReply {
  /** Text of the reply. */
  text?: string;
  /** Tool calls the model requests. */
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  /** Never answers: waits until the request signal aborts, or until {@link RunLlm.release}. */
  hang?: boolean;
  /** Fails the request with this message. */
  fail?: string;
}

/**
 * Non-streaming scripted model for run tests. The agent's generate path uses `chat`, which
 * {@link ScriptedLlm} does not support hanging on, so this class adds that. The last reply
 * repeats once the script is exhausted.
 */
export class RunLlm {
  /** Identifier of the provider. */
  readonly id = "run-llm";
  /** Model name. */
  readonly model = "run-model";
  /** Requests received, in order. */
  readonly requests: Array<{ messages: unknown[]; signal?: AbortSignal }> = [];
  private readonly releasers = new Set<(err: Error) => void>();

  /**
   * @param script Replies handed out in order, or a function choosing the reply from the messages.
   */
  constructor(
    private readonly script: RunReply[] | ((messages: unknown[]) => RunReply | undefined),
  ) {}

  /** @returns The prompt profile reported to the runtime. */
  profile(): "full" {
    return "full";
  }

  /**
   * Answers one request from the script.
   * @param req Chat request from the agent.
   * @returns The scripted response.
   * @throws Error when the script is empty, the reply fails, or a hanging reply is released or aborted.
   */
  async chat(req: { messages: unknown[]; signal?: AbortSignal; toolChoice?: unknown }): Promise<{
    content: string | null;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    finishReason: "stop" | "tool_calls";
  }> {
    this.requests.push({ messages: req.messages, signal: req.signal });
    const reply = Array.isArray(this.script)
      ? this.script[Math.min(this.requests.length - 1, this.script.length - 1)]
      : this.script(req.messages);
    if (reply === undefined) throw new Error("RunLlm has no script");
    if (reply.fail !== undefined) throw new Error(reply.fail);
    if (reply.hang) await this.hang(req.signal);
    const toolCalls = reply.toolCalls ?? [];
    return {
      content: reply.text ?? null,
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }

  /**
   * Streaming is not used by the run flow.
   * @throws Error always.
   */
  chatStream(): AsyncIterable<never> {
    throw new Error("RunLlm supports chat only");
  }

  /**
   * Embeddings are not used by the run flow.
   * @throws Error always.
   */
  async embed(): Promise<number[][]> {
    throw new Error("RunLlm supports chat only");
  }

  /** Always healthy. */
  async health(): Promise<void> {
    return undefined;
  }

  /** Fails every hanging request still waiting, so tests can clean up abandoned runs. */
  release(): void {
    for (const fail of [...this.releasers]) fail(new Error("released by test"));
  }

  private hang(signal?: AbortSignal): Promise<never> {
    return new Promise<never>((_, reject) => {
      const fail = (err: Error) => {
        this.releasers.delete(fail);
        reject(err);
      };
      this.releasers.add(fail);
      signal?.addEventListener(
        "abort",
        () => fail(signal.reason instanceof Error ? signal.reason : new Error("aborted")),
        { once: true },
      );
    });
  }
}
