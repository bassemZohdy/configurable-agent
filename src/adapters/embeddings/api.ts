import type { Embedder, LlmProvider } from "../../core/ports.js";
import { embedInBatches, validateVectors } from "./batching.js";

/** Inputs sent per embeddings request. */
const API_BATCH_SIZE = 64;

/** Text sent to measure the dimension when it is not configured. */
const PROBE_TEXT = "dimension probe";

/** Options for {@link ApiEmbedder}. */
export interface ApiEmbedderOptions {
  /** Provider whose `embed` and `health` are used. */
  provider: LlmProvider;
  /** Embedding model identifier, recorded with every vector index. */
  modelId: string;
  /** Vector length from configuration. When omitted it is measured once on first use. */
  dimension?: number;
  /** Inputs per request. Must be a positive integer. Defaults to 64. */
  batchSize?: number;
}

/**
 * Embedder that calls an embeddings endpoint through an {@link LlmProvider}.
 * Requests are batched, and every response is checked for count and vector length.
 */
export class ApiEmbedder implements Embedder {
  /** Stable identifier of this embedder. */
  readonly id = "api";
  /** Configured embedding model identifier. */
  readonly modelId: string;
  private readonly provider: LlmProvider;
  private readonly batchSize: number;
  private knownDimension: number | undefined;
  private measuring: Promise<number> | undefined;

  /**
   * @param opts provider, model id and optional dimension and batch size
   * @throws Error when `modelId` is empty
   * @throws RangeError when `dimension` or `batchSize` is not a positive integer
   */
  constructor(opts: ApiEmbedderOptions) {
    if (opts.modelId.trim() === "") {
      throw new Error("ApiEmbedder: modelId must not be empty");
    }
    this.provider = opts.provider;
    this.modelId = opts.modelId;
    this.batchSize = opts.batchSize ?? API_BATCH_SIZE;
    this.knownDimension = opts.dimension;
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1) {
      throw new RangeError(`batchSize must be a positive integer, got ${this.batchSize}`);
    }
    if (opts.dimension !== undefined && (!Number.isInteger(opts.dimension) || opts.dimension < 1)) {
      throw new RangeError(`dimension must be a positive integer, got ${opts.dimension}`);
    }
  }

  /**
   * Returns the configured dimension, or measures it once with a probe request and
   * caches the result. Concurrent callers share one probe.
   *
   * @returns the vector length
   * @throws EmbeddingResponseError when the probe response is malformed
   */
  dimension(): Promise<number> {
    if (this.knownDimension !== undefined) {
      return Promise.resolve(this.knownDimension);
    }
    this.measuring ??= this.measure().catch((err: unknown) => {
      this.measuring = undefined;
      throw err;
    });
    return this.measuring;
  }

  /**
   * Embeds texts in requests of at most 64 inputs, in input order.
   *
   * @param texts the inputs
   * @returns one vector per input; all share one length
   * @throws EmbeddingResponseError when a response has the wrong count or ragged lengths
   */
  embed(texts: string[]): Promise<number[][]> {
    return embedInBatches(
      texts,
      this.batchSize,
      (batch) => this.provider.embed(batch),
      this.knownDimension,
    );
  }

  /**
   * Checks the endpoint by delegating to the provider's health check.
   *
   * @throws Error when the endpoint is unreachable
   */
  health(): Promise<void> {
    return this.provider.health();
  }

  /**
   * Sends the probe request and caches the length of its vector.
   *
   * @returns the measured dimension
   */
  private async measure(): Promise<number> {
    const vectors = validateVectors(await this.provider.embed([PROBE_TEXT]), 1);
    const dimension = vectors[0]?.length ?? 0;
    this.knownDimension = dimension;
    return dimension;
  }
}
