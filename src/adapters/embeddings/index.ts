import { maskUrl } from "../../config/redact.js";
import type { Config } from "../../config/schema.js";
import type { Embedder, LlmProvider } from "../../core/ports.js";
import { ApiEmbedder } from "./api.js";
import { LOCAL_MODEL_ID, LocalEmbedder } from "./fastembed.js";

/** Connection details for an embeddings endpoint, as built from configuration. */
export interface EmbeddingEndpoint {
  /** Base URL of the OpenAI-compatible API. */
  baseUrl: string;
  /** Embedding model name sent with each request. */
  model: string;
  /** API key, when the endpoint requires one. Never logged. */
  apiKey?: string;
}

/** Dependencies needed to build the embedder. */
export interface EmbedderDeps {
  /** Builds the chat and embedding provider for an endpoint. */
  makeProvider: (endpoint: EmbeddingEndpoint) => LlmProvider;
  /** Directory for the local model files. Defaults to the Mastra cache directory. */
  localCacheDir?: string;
}

/** Human-readable description of the configured and the serving embedder. */
export interface EmbeddingsDescription {
  /** What configuration asks for. */
  desired: string;
  /** What is serving requests. */
  active: string;
}

/**
 * Chooses the embedder from configuration: the API embedder when `embeddings.api` is
 * set, otherwise the local fastembed model.
 *
 * @param config validated configuration
 * @param deps provider factory and optional cache directory
 * @returns the embedder to use
 */
export function createEmbedder(config: Config, deps: EmbedderDeps): Embedder {
  const api = config.embeddings?.api;
  if (api === undefined) {
    return new LocalEmbedder({ cacheDir: deps.localCacheDir });
  }
  const provider = deps.makeProvider({
    baseUrl: api.baseUrl,
    model: api.model,
    apiKey: api.apiKey,
  });
  return new ApiEmbedder({ provider, modelId: api.model, dimension: api.dimension });
}

/**
 * Describes which embedder configuration selects. No fallback exists at this layer, so
 * `active` matches `desired`. The API key is never included.
 *
 * @param config validated configuration
 * @returns the desired and active embedder descriptions
 */
export function describeEmbeddings(config: Config): EmbeddingsDescription {
  const api = config.embeddings?.api;
  const label =
    api === undefined ? `local:${LOCAL_MODEL_ID}` : `api:${api.model}@${maskUrl(api.baseUrl)}`;
  return { desired: label, active: label };
}
