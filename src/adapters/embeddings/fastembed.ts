import { homedir } from "node:os";
import { join } from "node:path";
import type { FlagEmbedding } from "@mastra/fastembed";
import type { Embedder } from "../../core/ports.js";
import { embedInBatches, validateVectors } from "./batching.js";

/** Model identifier reported by the local embedder; part of the index compatibility check. */
export const LOCAL_MODEL_ID = "fastembed/bge-small-en-v1.5";

/** Vector length produced by BGE-small-en-v1.5. */
export const LOCAL_DIMENSION = 384;

/** Inputs embedded per call by the local model. */
const LOCAL_BATCH_SIZE = 32;

/** Text embedded to verify the model's dimension and health. */
const PROBE_TEXT = "dimension probe";

/** Function that embeds texts with the local model. Injected so tests need no download. */
export type EmbedFn = (texts: string[]) => Promise<number[][]>;

/** Options for {@link LocalEmbedder}. */
export interface LocalEmbedderOptions {
  /** Replaces the fastembed model; used by tests. Defaults to {@link fastembedEmbedFn}. */
  embed?: EmbedFn;
  /** Directory the model is downloaded to and read from. Defaults to the Mastra cache directory. */
  cacheDir?: string;
  /** Inputs per model call. Must be a positive integer. Defaults to 32. */
  batchSize?: number;
}

/**
 * Default model cache: the directory `@mastra/fastembed` uses, so a model downloaded
 * by either route is reused.
 *
 * @returns the absolute path of the default cache directory
 */
export function defaultFastembedCacheDir(): string {
  return join(homedir(), ".cache", "mastra", "fastembed-models");
}

/**
 * Loads the fastembed model. The package is imported here, not at module load, because
 * its native ONNX runtime is heavy and may be missing on some platforms; importing this
 * module must stay cheap and safe.
 *
 * @param cacheDir directory for the downloaded model files
 * @returns the initialised fastembed model
 */
async function initModel(cacheDir: string): Promise<FlagEmbedding> {
  const { EmbeddingModel, FlagEmbedding } = await import("@mastra/fastembed");
  return FlagEmbedding.init({ model: EmbeddingModel.BGESmallENV15, cacheDir });
}

/**
 * Creates an embed function backed by fastembed's BGE-small-en-v1.5 model. The model is
 * loaded on the first call and reused; a failed load is cleared so the next call retries.
 *
 * @param cacheDir directory for the downloaded model files; defaults to {@link defaultFastembedCacheDir}
 * @returns an embed function that loads the model lazily
 */
export function fastembedEmbedFn(cacheDir: string = defaultFastembedCacheDir()): EmbedFn {
  let model: Promise<FlagEmbedding> | undefined;
  const load = (): Promise<FlagEmbedding> => {
    model ??= initModel(cacheDir).catch((err: unknown) => {
      model = undefined;
      throw new Error(`failed to load ${LOCAL_MODEL_ID} from ${cacheDir}`, { cause: err });
    });
    return model;
  };
  return async (texts) => {
    const fm = await load();
    const out: number[][] = [];
    for await (const batch of fm.embed(texts)) {
      out.push(...batch.map((vector) => Array.from(vector)));
    }
    return out;
  };
}

/**
 * Embedder that runs a local fastembed model. Nothing is loaded until the first
 * embed, and the dimension is verified against {@link LOCAL_DIMENSION} once.
 */
export class LocalEmbedder implements Embedder {
  /** Stable identifier of this embedder. */
  readonly id = "local";
  /** Model identifier, recorded with every vector index. */
  readonly modelId = LOCAL_MODEL_ID;
  private readonly embedFn: EmbedFn;
  private readonly batchSize: number;
  private verifying: Promise<number> | undefined;

  /**
   * @param opts optional overrides; see {@link LocalEmbedderOptions}
   * @throws RangeError when `batchSize` is not a positive integer
   */
  constructor(opts: LocalEmbedderOptions = {}) {
    this.embedFn = opts.embed ?? fastembedEmbedFn(opts.cacheDir);
    this.batchSize = opts.batchSize ?? LOCAL_BATCH_SIZE;
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1) {
      throw new RangeError(`batchSize must be a positive integer, got ${this.batchSize}`);
    }
  }

  /**
   * Returns the vector dimension. The first call embeds a probe text and checks the
   * length; later calls return the cached value.
   *
   * @returns {@link LOCAL_DIMENSION}
   * @throws EmbeddingResponseError when the model produces a different dimension
   */
  dimension(): Promise<number> {
    this.verifying ??= this.verify().catch((err: unknown) => {
      this.verifying = undefined;
      throw err;
    });
    return this.verifying;
  }

  /**
   * Embeds texts in batches of the configured size, in input order.
   *
   * @param texts the inputs
   * @returns one vector of length {@link LOCAL_DIMENSION} per input
   * @throws EmbeddingResponseError when the model returns malformed vectors
   */
  embed(texts: string[]): Promise<number[][]> {
    return embedInBatches(texts, this.batchSize, this.embedFn, LOCAL_DIMENSION);
  }

  /**
   * Embeds a short probe text and checks the dimension.
   *
   * @throws EmbeddingResponseError when the model returns a wrong-sized vector
   * @throws Error when the model cannot be loaded
   */
  async health(): Promise<void> {
    await this.embedFn([PROBE_TEXT]).then((vectors) =>
      validateVectors(vectors, 1, LOCAL_DIMENSION),
    );
  }

  /**
   * Embeds the probe text once and confirms the dimension.
   *
   * @returns the verified dimension
   */
  private async verify(): Promise<number> {
    await this.health();
    return LOCAL_DIMENSION;
  }
}
