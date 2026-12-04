import { createHash } from "node:crypto";
import type { SqlExecutor } from "../../core/ports.js";

/** Identifiers that say which call a key stands for. */
export interface IdempotencyKeyParts {
  /** Run the call belongs to. */
  runId: string;
  /** Step of the run that makes the call. */
  stepId: string;
  /** Tool name. */
  tool: string;
  /** Arguments of the call. Any JSON value. */
  args: unknown;
  /** Position of this call among identical calls in the same step attempt, starting at 0. */
  occurrence: number;
}

/** Descriptive fields stored with a key, for operators. */
export interface IdempotencyMeta {
  /** Run the call belongs to. */
  runId: string;
  /** Tool name. */
  tool: string;
}

/** Outcome of {@link IdempotencyStore.execute}. */
export interface IdempotentResult<T> {
  /** The call's result: fresh, or the stored one when replayed. */
  value: T;
  /** True when the result came from a previous successful call and `fn` was not run. */
  replayed: boolean;
}

/**
 * Records the outcome of side-effecting calls so a retried step does not repeat them.
 *
 * Lifecycle of a key: no row (call), `started` (call in progress), `done` (result stored).
 * A failed call deletes its `started` row so a later attempt may call again.
 *
 * Residual window: a crash between the external effect and the `done` write leaves a `started`
 * row. The next attempt treats that as "not done" and calls the tool again, so the effect can
 * repeat once. Tools whose effect cannot be repeated need the external system to honour the key.
 * Two concurrent calls with the same key in one process are not serialised; a step attempt runs
 * its calls sequentially, so this does not occur in the agent flow.
 */
export class IdempotencyStore {
  /**
   * @param executor SQL executor over the state store; the `idempotency_keys` table must exist.
   */
  constructor(private readonly executor: SqlExecutor) {}

  /**
   * Runs `fn` at most once per key, unless its previous attempt failed or crashed mid-call.
   * @param key Idempotency key, see {@link makeIdempotencyKey}.
   * @param meta Run and tool, stored for operators.
   * @param fn The side-effecting call.
   * @returns The result and whether it was replayed.
   * @throws Error from `fn` (the `started` row is removed first) or from the database.
   */
  async execute<T>(
    key: string,
    meta: IdempotencyMeta,
    fn: () => Promise<T>,
  ): Promise<IdempotentResult<T>> {
    const stored = await this.readDone(key);
    if (stored !== undefined) {
      return { value: stored.value as T, replayed: true };
    }
    await this.markStarted(key, meta);
    let value: T;
    try {
      value = await fn();
    } catch (err) {
      await this.executor.query(
        "DELETE FROM idempotency_keys WHERE key = ? AND status = 'started'",
        [key],
      );
      throw err;
    }
    await this.markDone(key, value);
    return { value, replayed: false };
  }

  /**
   * Deletes every key recorded for a run.
   * @param runId Run whose keys are removed.
   * @throws Error when the database fails.
   */
  async purgeRun(runId: string): Promise<void> {
    await this.executor.query("DELETE FROM idempotency_keys WHERE run_id = ?", [runId]);
  }

  /** Returns the stored result of a finished call, if any. */
  private async readDone(key: string): Promise<{ value: unknown } | undefined> {
    const rows = await this.executor.query<{ status: string; result: string | null }>(
      "SELECT status, result FROM idempotency_keys WHERE key = ?",
      [key],
    );
    const row = rows[0];
    if (row === undefined || row.status !== "done") {
      return undefined;
    }
    return { value: row.result === null ? null : (JSON.parse(row.result) as unknown) };
  }

  /** Records the call as in progress, keeping any earlier unfinished row. */
  private async markStarted(key: string, meta: IdempotencyMeta): Promise<void> {
    const now = new Date().toISOString();
    await this.executor.query(
      `INSERT INTO idempotency_keys (key, run_id, tool, status, result, created_at, updated_at)
       VALUES (?, ?, ?, 'started', NULL, ?, ?)
       ON CONFLICT (key) DO UPDATE SET status = 'started', updated_at = excluded.updated_at
       WHERE idempotency_keys.status = 'started'`,
      [key, meta.runId, meta.tool, now, now],
    );
  }

  /** Stores the JSON result of a finished call. */
  private async markDone(key: string, value: unknown): Promise<void> {
    const now = new Date().toISOString();
    const json = JSON.stringify(value ?? null);
    await this.executor.query(
      `INSERT INTO idempotency_keys (key, run_id, tool, status, result, created_at, updated_at)
       VALUES (?, NULL, NULL, 'done', ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET status = 'done', result = excluded.result,
         updated_at = excluded.updated_at`,
      [key, json, now, now],
    );
  }
}

/**
 * Builds the idempotency key for one call: SHA-256 (hex) over the canonical JSON of its parts.
 * Object keys are sorted at every depth, so the same call always yields the same key.
 * @param parts Identifiers of the call.
 * @returns A 64-character lowercase hex digest.
 */
export function makeIdempotencyKey(parts: IdempotencyKeyParts): string {
  const canonical = canonicalJson({
    runId: parts.runId,
    stepId: parts.stepId,
    tool: parts.tool,
    args: parts.args,
    occurrence: parts.occurrence,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Serialises a JSON value with object keys sorted at every depth. `undefined` object members
 * are dropped, as `JSON.stringify` does.
 * @param value JSON-compatible value.
 * @returns Canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
