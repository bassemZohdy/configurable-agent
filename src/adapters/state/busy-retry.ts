import type { SqlExecutor, SqlValue } from "../../core/ports.js";

/** Attempts made for one statement before a busy error is returned to the caller. */
const MAX_ATTEMPTS = 20;
/** Base delay between attempts, in milliseconds; grows linearly with the attempt number. */
const BACKOFF_MS = 25;

/**
 * Wraps an executor so that a statement rejected with SQLITE_BUSY is retried.
 *
 * SQLite reports a busy database when another connection holds a write lock. The libSQL client
 * opens extra connections for concurrent work, and the busy timeout set on the first connection
 * does not apply to them, so a statement can fail at once. A busy statement did not run, so
 * retrying it is safe. Other errors are rethrown immediately.
 *
 * @param inner Executor to wrap.
 * @returns An executor with the same contract that retries busy statements a bounded number of times.
 */
export function withBusyRetry(inner: SqlExecutor): SqlExecutor {
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]> {
      for (let attempt = 1; ; attempt++) {
        try {
          return await inner.query<T>(sql, params);
        } catch (err) {
          if (!isBusy(err) || attempt >= MAX_ATTEMPTS) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS * attempt));
        }
      }
    },
  };
}

/**
 * Tells whether an error is a SQLite busy or locked error.
 * @param err Thrown value.
 * @returns True for SQLITE_BUSY, by code or by message.
 */
function isBusy(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : "";
  return code === "SQLITE_BUSY" || /SQLITE_BUSY|database is locked/.test(message);
}
