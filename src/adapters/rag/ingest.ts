import { createHash } from "node:crypto";
import type { Logger, RagDocument, RagSource, SqlExecutor } from "../../core/ports.js";
import type { CapabilityStatus, StatusRegistry } from "../../core/status.js";
import { chunkText } from "./chunk.js";

/** Vector index as seen by the ingest job. Implemented by the guarded vector index. */
export interface IngestIndex {
  /** Throws when the index was built with a different embedding model. */
  assertCompatible(): Promise<void>;
  /** Stores chunks; ids must be stable so re-ingesting overwrites them. */
  upsertChunks(
    chunks: Array<{ id: string; text: string; metadata: Record<string, unknown> }>,
  ): Promise<void>;
  /** Removes every chunk of one document. */
  deleteDocument(filter: { sourceId: string; uri: string }): Promise<void>;
}

/** Dependencies and live settings of the ingest job. */
export interface IngestOptions {
  /** Database holding the `rag_documents` table; uses `?` placeholders. */
  db: SqlExecutor;
  /** Vector index receiving the chunks. */
  index: IngestIndex;
  /** Returns the configured sources; read at the start of every cycle. */
  sources: () => RagSource[];
  /** Returns the chunk size and overlap; read at the start of every cycle. */
  chunking: () => { size: number; overlap: number };
  /** Returns the schedule and retry settings; read at the start of every cycle. */
  settings: () => { intervalMs: number; maxAttempts: number; retryBaseDelayMs: number };
  /** Registry where the `rag-sources` capability status is published. */
  status: StatusRegistry;
  /** Logger for cycle and document events. */
  logger: Logger;
  /** Returns the current time in milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Optional cross-replica lock. It receives the cycle and returns its result, or undefined
   * when this replica is not the leader, in which case the cycle is skipped.
   */
  leader?: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
}

/** Outcome of one ingest cycle. */
export interface IngestReport {
  /** Documents listed from sources that listed successfully. */
  scanned: number;
  /** Documents (re-)indexed in this cycle. */
  indexed: number;
  /** Documents whose content hash matched the indexed copy. */
  unchanged: number;
  /** Documents that failed in this cycle. */
  failed: number;
  /** Documents in the quarantined state at the end of the cycle. */
  quarantined: number;
  /** Documents removed because they or their source disappeared. */
  removed: number;
  /** Why the cycle did no work, when it did not run. */
  skippedReason?: string;
}

/** A document that exhausted its attempts and waits for {@link IngestJob.release}. */
export interface QuarantinedDocument {
  /** Source id. */
  sourceId: string;
  /** Document uri. */
  uri: string;
  /** Failed attempts so far. */
  attempts: number;
  /** Truncated message of the last failure. */
  lastError: string;
  /** ISO time of the last state change. */
  updatedAt: string;
}

/** Document counts by state. */
export interface IngestStats {
  /** Documents whose chunks are in the index. */
  indexed: number;
  /** Documents waiting for their next attempt. */
  pending: number;
  /** Documents that will not be retried until released. */
  quarantined: number;
}

type Outcome = "indexed" | "unchanged" | "failed" | "deferred";

/** Row shape read from `rag_documents`. Counts may arrive as strings from some drivers. */
interface DocumentRow {
  status: string;
  content_hash: string | null;
  attempts: number | string;
  next_attempt_at: string | null;
  chunk_count: number | string | null;
}

interface RowUpdate {
  contentHash: string | null;
  status: "pending" | "indexed" | "quarantined";
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  chunkCount: number | null;
}

type ListResult = { ok: true; docs: RagDocument[] } | { ok: false; error: string };

/** Maximum characters kept from an error message. */
const MAX_ERROR_CHARS = 500;

/** Name of the capability status this job owns. */
const CAPABILITY = "rag-sources";

/**
 * Background job that keeps the vector index in step with the RAG sources.
 *
 * Each cycle lists every source, hashes each document, and re-indexes the ones whose content
 * changed. Failures back off exponentially and move to quarantine after `maxAttempts`.
 * Cycles run one at a time, either from the loop started by {@link IngestJob.start} or from
 * {@link IngestJob.runOnce}.
 */
export class IngestJob {
  private readonly log: Logger;
  private readonly now: () => number;
  private queue: Promise<unknown> = Promise.resolve();
  private loop: Promise<void> | undefined;
  private stopRequested = false;
  private wake: (() => void) | undefined;

  /** @param opts Dependencies and live settings. */
  constructor(private readonly opts: IngestOptions) {
    this.log = opts.logger.child({ component: "rag-ingest" });
    this.now = opts.now ?? (() => Date.now());
  }

  /** Starts the background loop. Does nothing when it is already running. */
  start(): void {
    if (this.loop !== undefined) {
      return;
    }
    this.stopRequested = false;
    this.loop = this.runLoop().finally(() => {
      this.loop = undefined;
    });
  }

  /**
   * Stops the loop and waits for the cycle in progress to finish.
   * @returns Resolves once no cycle is running from the loop.
   */
  async stop(): Promise<void> {
    this.stopRequested = true;
    this.wake?.();
    await this.loop;
  }

  /**
   * Runs one cycle. Cycles are serialised, so a call made during another cycle waits for it.
   * @param opts `force` re-ingests unchanged documents. Backoff and quarantine still apply.
   * @returns The cycle report.
   * @throws Error when the database or the index fails outside a single document.
   */
  runOnce(opts: { force?: boolean } = {}): Promise<IngestReport> {
    const run = this.queue.then(() => this.cycle(opts.force === true));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Lists documents in the quarantined state.
   * @returns Quarantined documents ordered by source id and uri.
   */
  async quarantined(): Promise<QuarantinedDocument[]> {
    const rows = await this.opts.db.query<{
      source_id: string;
      uri: string;
      attempts: number | string;
      last_error: string | null;
      updated_at: string;
    }>(
      "SELECT source_id, uri, attempts, last_error, updated_at FROM rag_documents WHERE status = ? ORDER BY source_id, uri",
      ["quarantined"],
    );
    return rows.map((row) => ({
      sourceId: row.source_id,
      uri: row.uri,
      attempts: Number(row.attempts),
      lastError: row.last_error ?? "",
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Moves a quarantined document back to pending with its attempts reset.
   * @param sourceId Source id.
   * @param uri Document uri.
   * @returns True when a quarantined document was released, false otherwise.
   */
  async release(sourceId: string, uri: string): Promise<boolean> {
    const rows = await this.opts.db.query(
      "UPDATE rag_documents SET status = ?, attempts = 0, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE source_id = ? AND uri = ? AND status = ? RETURNING source_id",
      ["pending", this.isoNow(), sourceId, uri, "quarantined"],
    );
    const released = rows.length > 0;
    this.log.info(released ? "rag document released" : "rag document not quarantined", {
      sourceId,
      uri,
    });
    return released;
  }

  /**
   * Counts documents by state.
   * @returns Counts of indexed, pending and quarantined documents.
   */
  async stats(): Promise<IngestStats> {
    const rows = await this.opts.db.query<{ status: string; n: number | string }>(
      "SELECT status, COUNT(*) AS n FROM rag_documents GROUP BY status",
    );
    const stats: IngestStats = { indexed: 0, pending: 0, quarantined: 0 };
    for (const row of rows) {
      if (row.status === "indexed") {
        stats.indexed = Number(row.n);
      } else if (row.status === "pending") {
        stats.pending = Number(row.n);
      } else if (row.status === "quarantined") {
        stats.quarantined = Number(row.n);
      }
    }
    return stats;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopRequested) {
      await this.runOnce().catch((err: unknown) => this.reportCycleFailure(err));
      if (this.stopRequested) {
        return;
      }
      await this.pause(this.opts.settings().intervalMs);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.wake = finish;
    });
  }

  private async reportCycleFailure(err: unknown): Promise<void> {
    const message = describe(err);
    this.log.error("rag ingest cycle failed", { error: message });
    this.opts.status.set(CAPABILITY, {
      desired: summarize(this.opts.sources()),
      active: "none",
      state: "degraded",
      reasons: [truncate(`ingest cycle failed: ${message}`)],
      details: { lastRunAt: this.isoNow() },
    });
  }

  private async cycle(force: boolean): Promise<IngestReport> {
    if (this.opts.leader === undefined) {
      return this.execute(force);
    }
    const report = await this.opts.leader(() => this.execute(force));
    if (report === undefined) {
      this.log.debug("rag ingest cycle skipped: not leader");
      return emptyReport("not leader");
    }
    return report;
  }

  private async execute(force: boolean): Promise<IngestReport> {
    const sources = this.opts.sources();
    const settings = this.opts.settings();
    const chunking = this.opts.chunking();
    const incompatibility = await this.checkIndex();
    if (incompatibility !== undefined) {
      this.log.warn("rag ingest skipped: index is incompatible", { reason: incompatibility });
      await this.publish("degraded", [incompatibility], sources, "none");
      return emptyReport(incompatibility);
    }

    const counts = { scanned: 0, indexed: 0, unchanged: 0, failed: 0 };
    const failures: string[] = [];
    const listed = new Map<string, Set<string>>();
    for (const source of sources) {
      const result = await this.collect(source);
      if (!result.ok) {
        failures.push(`source "${source.id}" failed to list: ${result.error}`);
        continue;
      }
      listed.set(source.id, new Set(result.docs.map((doc) => doc.uri)));
      for (const doc of result.docs) {
        counts.scanned++;
        const outcome = await this.ingestDocument(source.id, doc, force, chunking, settings);
        if (outcome !== "deferred") {
          counts[outcome]++;
        }
      }
    }
    const removed = await this.removeStale(sources, listed);
    const stats = await this.stats();
    const reasons = [...failures];
    if (stats.quarantined > 0) {
      reasons.push(`${stats.quarantined} document(s) quarantined`);
    }
    await this.publish(
      reasons.length === 0 ? "ok" : "degraded",
      reasons,
      sources,
      summarize(sources),
      stats,
    );
    return { ...counts, quarantined: stats.quarantined, removed };
  }

  /**
   * Checks the index with the vector store, which may be remote.
   *
   * @returns the index incompatibility message, or undefined when the index is usable
   */
  private async checkIndex(): Promise<string | undefined> {
    try {
      await this.opts.index.assertCompatible();
      return undefined;
    } catch (err) {
      return describe(err);
    }
  }

  private async collect(source: RagSource): Promise<ListResult> {
    try {
      const docs: RagDocument[] = [];
      for await (const doc of source.list()) {
        docs.push(doc);
      }
      return { ok: true, docs };
    } catch (err) {
      const error = describe(err);
      this.log.error("rag source listing failed", { sourceId: source.id, error });
      return { ok: false, error };
    }
  }

  /**
   * Indexes one document if it is new or changed, honouring its backoff and quarantine.
   * Never throws for a document failure; the failure is recorded in the table.
   */
  private async ingestDocument(
    sourceId: string,
    doc: RagDocument,
    force: boolean,
    chunking: { size: number; overlap: number },
    settings: { maxAttempts: number; retryBaseDelayMs: number },
  ): Promise<Outcome> {
    const row = await this.readRow(sourceId, doc.uri);
    if (row?.status === "quarantined" || this.isBackingOff(row)) {
      return "deferred";
    }
    try {
      const text = await doc.load();
      const hash = sha256(text);
      if (!force && row?.status === "indexed" && row.content_hash === hash) {
        return "unchanged";
      }
      const chunks = chunkText(text, chunking);
      await this.opts.index.deleteDocument({ sourceId, uri: doc.uri });
      if (chunks.length > 0) {
        await this.opts.index.upsertChunks(
          chunks.map((chunk, i) => ({
            id: chunkId(sourceId, doc.uri, i),
            text: chunk,
            metadata: { sourceId, uri: doc.uri, chunk: i, text: chunk },
          })),
        );
      }
      await this.saveRow(sourceId, doc.uri, {
        contentHash: hash,
        status: "indexed",
        attempts: 0,
        lastError: null,
        nextAttemptAt: null,
        chunkCount: chunks.length,
      });
      return "indexed";
    } catch (err) {
      await this.recordFailure(sourceId, doc.uri, row, err, settings);
      return "failed";
    }
  }

  private isBackingOff(row: DocumentRow | undefined): boolean {
    if (row?.next_attempt_at === null || row?.next_attempt_at === undefined) {
      return false;
    }
    return Date.parse(row.next_attempt_at) > this.now();
  }

  private async recordFailure(
    sourceId: string,
    uri: string,
    row: DocumentRow | undefined,
    err: unknown,
    settings: { maxAttempts: number; retryBaseDelayMs: number },
  ): Promise<void> {
    const attempts = (row === undefined ? 0 : Number(row.attempts)) + 1;
    const message = truncate(describe(err));
    const quarantine = attempts >= settings.maxAttempts;
    const delay = settings.retryBaseDelayMs * 2 ** (attempts - 1);
    await this.saveRow(sourceId, uri, {
      contentHash: row?.content_hash ?? null,
      status: quarantine ? "quarantined" : "pending",
      attempts,
      lastError: message,
      nextAttemptAt: quarantine ? null : new Date(this.now() + delay).toISOString(),
      chunkCount:
        row?.chunk_count === undefined || row.chunk_count === null ? null : Number(row.chunk_count),
    });
    this.log.warn(quarantine ? "rag document quarantined" : "rag document failed; will retry", {
      sourceId,
      uri,
      attempts,
      error: message,
    });
  }

  /** Deletes documents that vanished from a listed source or from the configuration. */
  private async removeStale(
    sources: RagSource[],
    listed: Map<string, Set<string>>,
  ): Promise<number> {
    const configured = new Set(sources.map((source) => source.id));
    const rows = await this.opts.db.query<{ source_id: string; uri: string }>(
      "SELECT source_id, uri FROM rag_documents",
    );
    let removed = 0;
    for (const row of rows) {
      const keep =
        configured.has(row.source_id) && (listed.get(row.source_id)?.has(row.uri) ?? true);
      if (!keep) {
        await this.opts.index.deleteDocument({ sourceId: row.source_id, uri: row.uri });
        await this.opts.db.query("DELETE FROM rag_documents WHERE source_id = ? AND uri = ?", [
          row.source_id,
          row.uri,
        ]);
        this.log.info("rag document removed", { sourceId: row.source_id, uri: row.uri });
        removed++;
      }
    }
    return removed;
  }

  private async readRow(sourceId: string, uri: string): Promise<DocumentRow | undefined> {
    const rows = await this.opts.db.query<DocumentRow>(
      "SELECT status, content_hash, attempts, next_attempt_at, chunk_count FROM rag_documents WHERE source_id = ? AND uri = ?",
      [sourceId, uri],
    );
    return rows[0];
  }

  private async saveRow(sourceId: string, uri: string, row: RowUpdate): Promise<void> {
    await this.opts.db.query(
      `INSERT INTO rag_documents (source_id, uri, content_hash, status, attempts, last_error, next_attempt_at, chunk_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_id, uri) DO UPDATE SET
         content_hash = excluded.content_hash,
         status = excluded.status,
         attempts = excluded.attempts,
         last_error = excluded.last_error,
         next_attempt_at = excluded.next_attempt_at,
         chunk_count = excluded.chunk_count,
         updated_at = excluded.updated_at`,
      [
        sourceId,
        uri,
        row.contentHash,
        row.status,
        row.attempts,
        row.lastError,
        row.nextAttemptAt,
        row.chunkCount,
        this.isoNow(),
      ],
    );
  }

  private async publish(
    state: CapabilityStatus["state"],
    reasons: string[],
    sources: RagSource[],
    active: string,
    stats?: IngestStats,
  ): Promise<void> {
    const counts = stats ?? (await this.stats());
    this.opts.status.set(CAPABILITY, {
      desired: summarize(sources),
      active,
      state,
      reasons: [...new Set(reasons)],
      details: { ...counts, lastRunAt: this.isoNow() },
    });
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }
}

/**
 * Returns the stable chunk id for one chunk of a document.
 * @param sourceId Source id.
 * @param uri Document uri.
 * @param index Zero-based chunk number.
 * @returns Hex SHA-256 of the three values.
 */
function chunkId(sourceId: string, uri: string, index: number): string {
  return sha256(JSON.stringify([sourceId, uri, index]));
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Summarises sources by type, for example `folder(2),url(1)`.
 * @param sources Sources to summarise.
 * @returns The summary, or `none` when there are no sources.
 */
function summarize(sources: readonly RagSource[]): string {
  const counts = new Map<string, number>();
  for (const source of sources) {
    counts.set(source.type, (counts.get(source.type) ?? 0) + 1);
  }
  if (counts.size === 0) {
    return "none";
  }
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([type, count]) => `${type}(${count})`)
    .join(",");
}

function emptyReport(skippedReason: string): IngestReport {
  return {
    scanned: 0,
    indexed: 0,
    unchanged: 0,
    failed: 0,
    quarantined: 0,
    removed: 0,
    skippedReason,
  };
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}...` : text;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
