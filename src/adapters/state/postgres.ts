import { PostgresStore } from "@mastra/pg";
import { Pool, type PoolClient } from "pg";
import { maskUrl } from "../../config/redact.js";
import type { Logger, SqlExecutor, SqlValue, StateStore } from "../../core/ports.js";
import { BackoffLoop, StartupError, withTimeout } from "../../core/resilience.js";
import type { StatusRegistry } from "../../core/status.js";
import { runMigrations } from "./migrations.js";
import { toPostgresPlaceholders } from "./placeholders.js";

/** Replacement for secret text in messages. */
const MASK = "***";
/** Default health check time limit, in milliseconds. */
const DEFAULT_HEALTH_TIMEOUT_MS = 2000;
/** Longest wait for a contended lock, in milliseconds. */
const LOCK_WAIT_MS = 30_000;
/** Delay between lock attempts, in milliseconds. */
const LOCK_POLL_MS = 50;
/** Name of the Mastra store, as seen by Mastra. */
const MASTRA_STORE_ID = "configurable-agent-state";

/** Options for {@link PostgresStateStore}. */
export interface PostgresStateStoreOptions {
  /** PostgreSQL connection URL. Never logged in full. */
  connectionString: string;
  /** Maximum pooled connections. Uses the driver default when omitted. */
  poolMax?: number;
  /** Connection timeout in milliseconds. Uses the driver default when omitted. */
  connectTimeoutMs?: number;
  /** Health check time limit in milliseconds. Defaults to 2000. */
  healthTimeoutMs?: number;
  /** Receives pool error reports. Falls back to `console.error` when omitted. */
  logger?: Logger;
}

/** Options for {@link PostgresStateStore.startMonitor}. */
export interface MonitorOptions {
  /** Registry whose `state` capability is updated on transitions. */
  status: StatusRegistry;
  /** Receives one record per transition (outage and recovery). */
  logger: Logger;
  /** Delay between health checks while healthy, in milliseconds. */
  intervalMs: number;
  /** Reconnect backoff while unavailable. */
  backoff: { baseDelayMs: number; maxDelayMs: number };
}

/** Running monitor state. */
interface MonitorState {
  options: MonitorOptions;
  timer: ReturnType<typeof setInterval>;
  loop: BackoffLoop | undefined;
}

/**
 * State store backed by PostgreSQL. One `pg.Pool` is shared with the Mastra
 * `PostgresStore` returned by {@link PostgresStateStore.native}. There is no
 * fallback to another backend: a failing database is reported as unavailable.
 */
export class PostgresStateStore implements StateStore {
  /** Backend identifier. */
  readonly kind = "postgres" as const;
  private readonly pool: Pool;
  private readonly mastra: PostgresStore;
  private readonly connectionString: string;
  private readonly secrets: string[];
  private readonly healthTimeoutMs: number;
  private readonly logger: Logger | undefined;
  private monitor: MonitorState | undefined;
  private down = false;
  private closed = false;

  /**
   * Creates the pool. No connection is opened until the first operation.
   *
   * @param opts connection and pool options
   */
  constructor(opts: PostgresStateStoreOptions) {
    this.connectionString = opts.connectionString;
    this.secrets = secretsOf(opts.connectionString);
    this.healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.logger = opts.logger;
    this.pool = new Pool({
      connectionString: opts.connectionString,
      max: opts.poolMax,
      connectionTimeoutMillis: opts.connectTimeoutMs,
    });
    this.pool.on("error", (err: Error) => this.reportPoolError(err));
    // Not `disableInit`: PostgresStore.init() is a no-op when that flag is set, so the
    // Mastra tables would never be created. migrate() calls init() under the lock instead.
    this.mastra = new PostgresStore({ id: MASTRA_STORE_ID, pool: this.pool });
  }

  /**
   * Runs a parameterised statement and returns its rows.
   *
   * @param sql SQL text with `?` placeholders; translated to `$n`
   * @param params values bound in order
   * @returns the rows as returned by the driver
   * @throws Error when the store is closed or the statement fails
   */
  async query<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    this.assertOpen();
    const result = await this.pool.query(toPostgresPlaceholders(sql), params as unknown[]);
    return result.rows as T[];
  }

  /**
   * Confirms the database is reachable, then applies migrations.
   *
   * @returns a promise that resolves when the schema is current
   * @throws StartupError with setting `DATABASE_URL` when the database is unreachable; the message never contains credentials
   * @throws StartupError with setting `schema` when the schema is newer than this build
   */
  async migrate(): Promise<void> {
    try {
      await this.health();
    } catch (cause) {
      throw new StartupError("state", "DATABASE_URL", new Error(this.redact(describe(cause))));
    }
    await runMigrations(this, { frameworkInit: () => this.mastra.init() });
  }

  /**
   * Resolves when the database answers `SELECT 1` within the health timeout.
   *
   * @throws Error when the store is closed, the query fails, or the timeout passes
   */
  async health(): Promise<void> {
    await withTimeout(() => this.query("SELECT 1"), this.healthTimeoutMs, "state health check");
  }

  /**
   * Stops the monitor, then ends the pool. Calling it again has no effect.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.stopMonitor();
    this.closed = true;
    await this.pool.end();
  }

  /**
   * Runs `fn` while holding `pg_advisory_lock` on a dedicated connection. The
   * connection is returned to the pool after unlocking, or destroyed if the
   * unlock fails, which makes the server drop the session lock.
   *
   * @param name lock name, hashed by `hashtext`
   * @param fn work to run while the lock is held; receives an executor on the locked connection
   * @returns the result of `fn`
   * @throws Error when the store is closed or the lock cannot be taken
   */
  async withLock<T>(name: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    this.assertOpen();
    const client = await this.pool.connect();
    let locked = false;
    try {
      await acquireAdvisoryLock(client, name);
      locked = true;
      return await fn(clientExecutor(client));
    } finally {
      const unlockError = locked ? await unlock(client, name) : undefined;
      client.release(locked ? unlockError : true);
    }
  }

  /**
   * Returns the Mastra storage object that shares this store's pool.
   *
   * @returns a `PostgresStore`; cast it to the framework's type at the call site
   */
  native(): unknown {
    return this.mastra;
  }

  /**
   * Starts periodic health checks. While unavailable, retries with capped
   * exponential backoff and reports one transition each way. Calling it again
   * while running has no effect.
   *
   * @param opts status registry, logger, interval and backoff
   */
  startMonitor(opts: MonitorOptions): void {
    if (this.monitor !== undefined) {
      return;
    }
    const timer = setInterval(() => {
      this.tick().catch((err: unknown) =>
        this.logger?.error("state monitor failed", { error: this.redact(describe(err)) }),
      );
    }, opts.intervalMs);
    timer.unref();
    this.monitor = { options: opts, timer, loop: undefined };
  }

  /**
   * Stops the monitor and cancels any reconnect loop in progress.
   */
  stopMonitor(): void {
    const monitor = this.monitor;
    if (monitor === undefined) {
      return;
    }
    clearInterval(monitor.timer);
    monitor.loop?.stop();
    this.monitor = undefined;
  }

  private async tick(): Promise<void> {
    const monitor = this.monitor;
    if (monitor === undefined || monitor.loop?.running) {
      return;
    }
    try {
      await this.health();
    } catch (err) {
      this.enterOutage(monitor, err);
    }
  }

  private enterOutage(monitor: MonitorState, err: unknown): void {
    if (this.down) {
      return;
    }
    this.down = true;
    const reason = `postgres unavailable: ${this.redact(describe(err))}`;
    monitor.options.status.fail("state", reason);
    monitor.options.logger.warn("state store unavailable; reconnecting with backoff", {
      endpoint: maskUrl(this.connectionString),
      reason,
    });
    const loop = new BackoffLoop({
      task: () => this.health(),
      baseDelayMs: monitor.options.backoff.baseDelayMs,
      maxDelayMs: monitor.options.backoff.maxDelayMs,
      onError: () => undefined,
    });
    monitor.loop = loop;
    loop
      .start()
      .then(() => this.recover(monitor))
      .catch((err: unknown) =>
        this.logger?.error("state reconnect loop failed", { error: describe(err) }),
      );
  }

  private recover(monitor: MonitorState): void {
    if (this.monitor !== monitor) {
      return;
    }
    this.down = false;
    monitor.options.status.recover("state");
    monitor.options.logger.info("state store reachable again");
  }

  private reportPoolError(err: Error): void {
    const message = `postgres pool client error; client discarded: ${this.redact(describe(err))}`;
    if (this.logger !== undefined) {
      this.logger.warn(message);
    } else {
      console.error(message);
    }
  }

  private redact(text: string): string {
    return this.secrets.reduce((out, secret) => out.split(secret).join(MASK), text);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("state store is closed");
    }
  }
}

/**
 * Lists the strings that must never appear in messages: the password and the full URL.
 *
 * @param connectionString the PostgreSQL URL
 * @returns non-empty secret strings, longest first
 */
function secretsOf(connectionString: string): string[] {
  const secrets = [connectionString];
  try {
    const password = decodeURIComponent(new URL(connectionString).password);
    if (password !== "") {
      secrets.push(password);
    }
  } catch {
    // Not parseable as a URL: the full string is still masked.
  }
  return secrets.sort((a, b) => b.length - a.length);
}

/**
 * Builds an executor bound to one connection, translating `?` placeholders.
 *
 * @param client connected pool client
 * @returns a SqlExecutor
 */
function clientExecutor(client: PoolClient): SqlExecutor {
  return {
    query: async <T = Record<string, unknown>>(sql: string, params: SqlValue[] = []) => {
      const result = await client.query(toPostgresPlaceholders(sql), params as unknown[]);
      return result.rows as T[];
    },
  };
}

/**
 * Takes `pg_advisory_lock` by polling `pg_try_advisory_lock`. A blocking call
 * keeps a statement snapshot open while it waits, and that deadlocks with a
 * `CREATE INDEX CONCURRENTLY` issued by the lock holder (Mastra's init does this).
 * Polling keeps each statement short, so the holder can finish.
 *
 * @param client connection that will hold the lock
 * @param name lock name
 * @throws Error when the lock is not taken within the wait limit
 */
async function acquireAdvisoryLock(client: PoolClient, name: string): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [name],
    );
    if (result.rows[0]?.locked === true) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${LOCK_WAIT_MS}ms waiting for lock "${name}"`);
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, LOCK_POLL_MS));
  }
}

/**
 * Releases the advisory lock held by a connection.
 *
 * @param client the connection that took the lock
 * @param name lock name
 * @returns the unlock error, or undefined on success
 */
async function unlock(client: PoolClient, name: string): Promise<Error | undefined> {
  try {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [name]);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * Renders an unknown error value as text.
 *
 * @param cause error or thrown value
 * @returns the message text
 */
function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
