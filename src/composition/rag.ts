/**
 * RAG capability: builds the configured sources, keeps the ingest job in step with them, and
 * exposes the search index to the agent. Sources are rebuilt on hot reload; the ingest job reads
 * them through a getter, so a reload takes effect on the next cycle.
 */

import { type IngestIndex, IngestJob, type IngestStats } from "../adapters/rag/ingest.js";
import {
  checkRagSources,
  createRagSources,
  type RagSourceConfig,
} from "../adapters/rag/sources.js";
import type { GuardedVectorIndex } from "../adapters/vectors/index-meta.js";
import { EmbeddingMismatchError } from "../adapters/vectors/index-meta.js";
import type { RagSource, StateStore } from "../core/ports.js";
import type { Runtime } from "./runtime.js";

/** Inputs of {@link RagRuntime}. */
export interface RagDeps {
  /** Migrated state store used by the ingest job. */
  state: StateStore;
  /** Guarded index; undefined when embeddings are not available. */
  index: GuardedVectorIndex | undefined;
}

/**
 * Index as the ingest job sees it. The job checks compatibility synchronously, so the adapter
 * caches the result of an async check made just before each cycle.
 */
class CachedIngestIndex implements IngestIndex {
  private mismatch: string | undefined = "index compatibility has not been checked";

  /** @param index the guarded index */
  constructor(private readonly index: GuardedVectorIndex) {}

  /**
   * Refreshes the cached compatibility from the metadata table.
   *
   * @returns resolves once the cache is refreshed
   */
  async refresh(): Promise<void> {
    const compatibility = await this.index.compatibility();
    this.mismatch = compatibility.compatible
      ? undefined
      : new EmbeddingMismatchError(this.index.name, compatibility).message;
  }

  /**
   * Throws when the cached compatibility says the index cannot be written.
   *
   * @throws Error with the mismatch message
   */
  assertCompatible(): void {
    if (this.mismatch !== undefined) {
      throw new Error(this.mismatch);
    }
  }

  /**
   * Stores chunks in the guarded index.
   *
   * @param chunks chunks with stable ids
   * @returns resolves when stored
   */
  upsertChunks(
    chunks: Array<{ id: string; text: string; metadata: Record<string, unknown> }>,
  ): Promise<void> {
    return this.index.upsertChunks(chunks);
  }

  /**
   * Removes every chunk of one document.
   *
   * @param filter source id and document uri
   * @returns resolves when removed
   */
  deleteDocument(filter: { sourceId: string; uri: string }): Promise<void> {
    return this.index.deleteWhere(filter);
  }
}

/** Owns the RAG sources, the ingest job and the cached ingest stats. */
export class RagRuntime {
  private sources: RagSource[] = [];
  private jobInstance: IngestJob | undefined;
  private statsCache: IngestStats | undefined;

  /**
   * @param rt runtime; its `rag-sources` status is written here
   * @param deps state and the guarded index
   */
  constructor(
    private readonly rt: Runtime,
    private readonly deps: RagDeps,
  ) {}

  /**
   * Builds and checks the sources for the given configuration and replaces the current list.
   * The current list stays in place when the check fails.
   *
   * @param configs `rag.sources` from the configuration to apply
   * @throws StartupError from the first misconfigured source
   */
  async rebuild(configs: readonly RagSourceConfig[]): Promise<void> {
    const next = createRagSources(configs, {
      logger: this.rt.logger.child({ component: "rag-sources" }),
    });
    await checkRagSources(next);
    this.sources = next;
    this.rt.status.set("rag-sources", {
      desired: `sources(${next.length})`,
      active: `sources(${next.length})`,
      state: "ok",
      reasons: [],
    });
  }

  /**
   * Starts the ingest job when at least one source is configured and the index is usable; stops
   * it otherwise. Safe to call after every reload.
   */
  sync(): void {
    if (this.sources.length === 0) {
      this.rt.status.set("rag-sources", {
        desired: "none",
        active: "none",
        state: "ok",
        reasons: [],
      });
      this.jobInstance?.stop().catch(() => undefined);
      return;
    }
    if (this.deps.index === undefined) {
      this.rt.status.degrade("rag-sources", "embeddings are not available; ingest is paused");
      return;
    }
    this.job().start();
  }

  /**
   * Returns the ingest job, creating it on first use without starting it. Admin commands use it
   * to run one cycle or to list and release quarantined documents.
   *
   * @returns the ingest job
   * @throws Error when the index is not available (embeddings missing)
   */
  job(): IngestJob {
    if (this.jobInstance !== undefined) {
      return this.jobInstance;
    }
    const index = this.deps.index;
    if (index === undefined) {
      throw new Error("embeddings are not available; the ingest job cannot run");
    }
    const adapter = new CachedIngestIndex(index);
    const state = this.deps.state;
    this.jobInstance = new IngestJob({
      db: state,
      index: adapter,
      sources: () => this.sources,
      chunking: () => this.rt.config.rag.chunking,
      settings: () => this.rt.config.rag.ingest,
      status: this.rt.status,
      logger: this.rt.logger,
      leader: async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
        await adapter.refresh();
        return state.kind === "postgres" ? state.withLock("ingest", () => fn()) : fn();
      },
    });
    return this.jobInstance;
  }

  /**
   * Returns the current sources, for the agent's search tool and the admin commands.
   *
   * @returns the sources in configured order
   */
  currentSources(): RagSource[] {
    return this.sources;
  }

  /**
   * Returns the guarded index for queries, or undefined when embeddings are not available.
   *
   * @returns the index or undefined
   */
  searchIndex(): GuardedVectorIndex | undefined {
    return this.deps.index;
  }

  /**
   * Returns the ingest statistics from the last completed refresh, and starts a refresh in the
   * background. Never waits, so the capabilities document stays fast.
   *
   * @returns the cached statistics, or undefined before the first refresh
   */
  cachedStats(): IngestStats | undefined {
    if (this.jobInstance !== undefined) {
      this.jobInstance
        .stats()
        .then((stats) => {
          this.statsCache = stats;
        })
        .catch(() => undefined);
    }
    return this.statsCache;
  }

  /**
   * Stops the ingest job and waits for the cycle in progress.
   *
   * @returns resolves when the job has stopped
   */
  async stop(): Promise<void> {
    await this.jobInstance?.stop();
  }
}
