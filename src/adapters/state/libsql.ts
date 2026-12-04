import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Client, createClient, type InValue } from "@libsql/client";
import { LibSQLStore } from "@mastra/libsql";
import type { SqlExecutor, SqlValue, StateStore } from "../../core/ports.js";
import { StartupError } from "../../core/resilience.js";
import { runMigrations } from "./migrations.js";

/** Busy timeout for SQLite lock contention, in milliseconds. */
const BUSY_TIMEOUT_MS = 5000;
/** Default lock lease, in milliseconds. A crashed holder's lock expires after this. */
const DEFAULT_LOCK_TTL_MS = 60_000;
/** Default time to wait for a contended lock, in milliseconds. */
const DEFAULT_LOCK_WAIT_MS = 30_000;
/** Delay between lock attempts, in milliseconds. */
const LOCK_POLL_MS = 50;
/** Name of the Mastra store, as seen by Mastra. */
const MASTRA_STORE_ID = "configurable-agent-state";

/** Where the SQLite file lives: a data directory, or an explicit URL for tests. */
export type LibsqlLocation = { dataDir: string; fileName?: string } | { url: string };

/** Lock timing options. */
export interface LockTiming {
  /** Lease length of a lock row, in milliseconds. */
  lockTtlMs?: number;
  /** Longest wait for a contended lock, in milliseconds. */
  lockWaitMs?: number;
}

/** Options for {@link LibsqlStateStore}. */
export type LibsqlStateStoreOptions = LibsqlLocation & LockTiming;

/**
 * State store backed by a SQLite file through `@libsql/client`. One client is
 * shared with the Mastra `LibSQLStore` returned by {@link LibsqlStateStore.native}.
 * Locks are rows in `agent_locks`, so no write transaction is held on the shared client.
 */
export class LibsqlStateStore implements StateStore {
  /** Backend identifier. */
  readonly kind = "libsql" as const;
  private readonly client: Client;
  private readonly mastra: LibSQLStore;
  private readonly ready: Promise<void>;
  private readonly lockTtlMs: number;
  private readonly lockWaitMs: number;
  private lockTable: Promise<void> | undefined;
  private closed = false;

  /**
   * Opens (or creates) the database file and configures WAL and the busy timeout.
   *
   * @param opts file location and optional lock timing
   * @throws StartupError with setting `state.dataDir` when the directory cannot be created or written
   */
  constructor(opts: LibsqlStateStoreOptions) {
    this.lockTtlMs = opts.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
    this.lockWaitMs = opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    this.client = createClient({ url: resolveUrl(opts) });
    this.ready = this.configure();
    // Failures surface from the first operation that awaits `ready`.
    this.ready.catch(() => undefined);
    this.mastra = new LibSQLStore({ id: MASTRA_STORE_ID, client: this.client, disableInit: true });
  }

  /**
   * Runs a parameterised statement and returns its rows as plain objects.
   *
   * @param sql SQL text with `?` placeholders
   * @param params values bound in order
   * @returns one object per row, keyed by column name
   * @throws Error when the store is closed or the statement fails
   */
  async query<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    this.assertOpen();
    await this.ready;
    const result = await this.client.execute({ sql, args: params as InValue[] });
    return result.rows.map((row) =>
      Object.fromEntries(result.columns.map((column) => [column, row[column]])),
    ) as T[];
  }

  /**
   * Applies pending migrations, including the Mastra tables.
   *
   * @returns a promise that resolves when the schema is current
   * @throws StartupError when the schema is newer than this build
   */
  async migrate(): Promise<void> {
    await runMigrations(this, { frameworkInit: () => this.mastra.init() });
  }

  /**
   * Resolves when the database answers a trivial query.
   *
   * @throws Error when the store is closed or the database cannot be read
   */
  async health(): Promise<void> {
    await this.query("SELECT 1");
  }

  /**
   * Releases the database client. Calling it again has no effect.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.client.close();
  }

  /**
   * Runs `fn` while holding a named lock. Waits up to the configured wait time.
   * The executor passed to `fn` is this store, which is not a transaction.
   *
   * @param name lock name
   * @param fn work to run while the lock is held
   * @returns the result of `fn`
   * @throws Error when the lock cannot be taken in time; `fn` errors are rethrown after release
   */
  async withLock<T>(name: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const owner = randomUUID();
    await this.acquireLock(name, owner);
    try {
      return await fn(this);
    } finally {
      await this.query("DELETE FROM agent_locks WHERE name = ? AND owner = ?", [name, owner]);
    }
  }

  /**
   * Returns the Mastra storage object that shares this store's client.
   *
   * @returns a `LibSQLStore`; cast it to the framework's type at the call site
   */
  native(): unknown {
    return this.mastra;
  }

  private async configure(): Promise<void> {
    await this.client.execute(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    await this.client.execute("PRAGMA journal_mode = WAL");
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("state store is closed");
    }
  }

  private ensureLockTable(): Promise<void> {
    this.lockTable ??= this.query(
      "CREATE TABLE IF NOT EXISTS agent_locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at TEXT NOT NULL)",
    )
      .then(() => undefined)
      .catch((err: unknown) => {
        this.lockTable = undefined;
        throw err;
      });
    return this.lockTable;
  }

  private async acquireLock(name: string, owner: string): Promise<void> {
    await this.ensureLockTable();
    const deadline = Date.now() + this.lockWaitMs;
    for (;;) {
      const now = new Date();
      const expires = new Date(now.getTime() + this.lockTtlMs).toISOString();
      await this.query(
        `INSERT INTO agent_locks (name, owner, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE agent_locks.expires_at < ?`,
        [name, owner, expires, now.toISOString()],
      );
      const holder = await this.query<{ owner: string }>(
        "SELECT owner FROM agent_locks WHERE name = ?",
        [name],
      );
      if (holder[0]?.owner === owner) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${this.lockWaitMs}ms waiting for lock "${name}"`);
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, LOCK_POLL_MS));
    }
  }
}

/**
 * Builds the libSQL URL, creating and checking the data directory when a directory is given.
 *
 * @param opts file location
 * @returns a `file:` URL or the explicit URL
 * @throws StartupError with setting `state.dataDir` when the directory is not writable
 */
function resolveUrl(opts: LibsqlLocation): string {
  if ("url" in opts) {
    return opts.url;
  }
  const dir = resolve(opts.dataDir);
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  } catch (cause) {
    throw new StartupError("state", "state.dataDir", cause);
  }
  return `file:${join(dir, opts.fileName ?? "agent.db")}`;
}
