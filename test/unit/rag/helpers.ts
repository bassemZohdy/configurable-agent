import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { IngestIndex } from "../../../src/adapters/rag/ingest.js";
import type {
  LogFields,
  Logger,
  LogLevel,
  RagDocument,
  RagSource,
  SqlExecutor,
  SqlValue,
} from "../../../src/core/ports.js";

/** One record captured by {@link RecordingLogger}. */
export interface LogEntry {
  level: LogLevel;
  msg: string;
  fields: LogFields;
}

/** Logger that keeps every record in memory so tests can assert on it. */
export class RecordingLogger implements Logger {
  private readonly store: LogEntry[];
  private readonly base: LogFields;

  /**
   * @param store Shared record list; children write to the same list.
   * @param base Fields added to every record.
   */
  constructor(store: LogEntry[] = [], base: LogFields = {}) {
    this.store = store;
    this.base = base;
  }

  /** All records written through this logger or its children. */
  get entries(): LogEntry[] {
    return this.store;
  }

  debug(msg: string, f?: LogFields): void {
    this.push("debug", msg, f);
  }

  info(msg: string, f?: LogFields): void {
    this.push("info", msg, f);
  }

  warn(msg: string, f?: LogFields): void {
    this.push("warn", msg, f);
  }

  error(msg: string, f?: LogFields): void {
    this.push("error", msg, f);
  }

  child(f: LogFields): Logger {
    return new RecordingLogger(this.store, { ...this.base, ...f });
  }

  setLevel(_level: LogLevel): void {}

  private push(level: LogLevel, msg: string, f: LogFields = {}): void {
    this.store.push({ level, msg, fields: { ...this.base, ...f } });
  }
}

/** Table DDL the ingest job expects; the real migration is owned by another module. */
export const RAG_DOCUMENTS_DDL = `CREATE TABLE rag_documents (
  source_id TEXT, uri TEXT, content_hash TEXT, status TEXT, attempts INTEGER,
  last_error TEXT, next_attempt_at TEXT, chunk_count INTEGER, updated_at TEXT,
  PRIMARY KEY(source_id, uri))`;

/** An in-memory SQLite database exposed through the {@link SqlExecutor} port. */
export interface SqliteHandle {
  sql: SqlExecutor;
  db: DatabaseSync;
}

/**
 * Creates an in-memory SQLite database with the `rag_documents` table.
 * @returns The executor and the raw database for direct assertions.
 */
export function createSqlite(): SqliteHandle {
  const db = new DatabaseSync(":memory:");
  db.exec(RAG_DOCUMENTS_DDL);
  const sql: SqlExecutor = {
    query<T = Record<string, unknown>>(text: string, params: SqlValue[] = []): Promise<T[]> {
      const rows = db.prepare(text).all(...(params as SQLInputValue[]));
      return Promise.resolve(rows as unknown as T[]);
    },
  };
  return { sql, db };
}

/** Creates a fresh empty directory under the OS temp dir. */
export function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/**
 * Polls a predicate until it holds or the timeout expires.
 * @param predicate Condition to wait for.
 * @param timeoutMs Maximum wait in milliseconds.
 * @throws Error when the condition does not hold before the timeout.
 */
export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** In-memory RAG source whose documents, failures and listing can be changed by tests. */
export class MemorySource implements RagSource {
  /** Number of times `load` was called per uri. */
  readonly loads = new Map<string, number>();
  /** Uris whose `load` rejects. */
  readonly failLoad = new Set<string>();
  /** When set, `list` rejects with this error. */
  listError: Error | undefined;
  /** Delay before `list` yields, in milliseconds. */
  listDelayMs = 0;
  /** Number of `list` calls started. */
  listCalls = 0;
  /** Number of `list` calls currently running. */
  active = 0;
  /** Highest number of concurrent `list` calls observed. */
  maxActive = 0;

  /**
   * @param id Source id.
   * @param docs Document text keyed by uri; mutate to simulate edits.
   * @param type Source type reported to the job.
   */
  constructor(
    readonly id: string,
    readonly docs: Map<string, string>,
    readonly type: string = "folder",
  ) {}

  async check(): Promise<void> {}

  /** Number of times the given document was loaded. */
  loadCount(uri: string): number {
    return this.loads.get(uri) ?? 0;
  }

  async *list(): AsyncIterable<RagDocument> {
    this.listCalls++;
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.listDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.listDelayMs));
      }
      if (this.listError !== undefined) {
        throw this.listError;
      }
      for (const uri of [...this.docs.keys()].sort()) {
        yield { uri, load: () => this.load(uri) };
      }
    } finally {
      this.active--;
    }
  }

  private async load(uri: string): Promise<string> {
    this.loads.set(uri, this.loadCount(uri) + 1);
    if (this.failLoad.has(uri)) {
      throw new Error(`cannot read ${uri}`);
    }
    return this.docs.get(uri) ?? "";
  }
}

/** In-memory index that records calls and can be made to fail. */
export class FakeIndex implements IngestIndex {
  /** Ordered log of calls such as `upsert:docs:a.md`. */
  readonly calls: string[] = [];
  /** When set, `assertCompatible` throws this message. */
  incompatible: string | undefined;
  /** Uris for which `upsertChunks` throws. */
  readonly failUpsertFor = new Set<string>();
  private readonly store = new Map<string, Array<{ id: string; text: string }>>();

  async assertCompatible(): Promise<void> {
    await Promise.resolve();
    if (this.incompatible !== undefined) {
      throw new Error(this.incompatible);
    }
  }

  async upsertChunks(
    chunks: Array<{ id: string; text: string; metadata: Record<string, unknown> }>,
  ): Promise<void> {
    const first = chunks[0];
    if (first === undefined) {
      return;
    }
    const sourceId = String(first.metadata.sourceId);
    const uri = String(first.metadata.uri);
    if (this.failUpsertFor.has(uri)) {
      throw new Error("index unavailable");
    }
    this.calls.push(`upsert:${sourceId}:${uri}`);
    const key = docKey(sourceId, uri);
    const existing = this.store.get(key) ?? [];
    this.store.set(key, [...existing, ...chunks.map((c) => ({ id: c.id, text: c.text }))]);
  }

  async deleteDocument(filter: { sourceId: string; uri: string }): Promise<void> {
    this.calls.push(`delete:${filter.sourceId}:${filter.uri}`);
    this.store.delete(docKey(filter.sourceId, filter.uri));
  }

  /** Chunk texts currently stored for a document. */
  chunkTexts(sourceId: string, uri: string): string[] {
    return (this.store.get(docKey(sourceId, uri)) ?? []).map((c) => c.text);
  }

  /** Chunk ids currently stored for a document. */
  chunkIds(sourceId: string, uri: string): string[] {
    return (this.store.get(docKey(sourceId, uri)) ?? []).map((c) => c.id);
  }

  /** Number of chunks stored across all documents. */
  totalChunks(): number {
    let total = 0;
    for (const chunks of this.store.values()) {
      total += chunks.length;
    }
    return total;
  }
}

function docKey(sourceId: string, uri: string): string {
  return `${sourceId}\u0000${uri}`;
}
