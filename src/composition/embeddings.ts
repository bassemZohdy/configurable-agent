/**
 * Embeddings and vector capabilities. The embedder may be unavailable (local model cannot load);
 * that is reported, not fatal. An API embedder that fails its health check is fatal.
 */
import { createEmbedder, describeEmbeddings } from "../adapters/embeddings/index.js";
import { OpenAiCompatibleProvider } from "../adapters/llm/openai-compatible.js";
import {
  createVectorStore,
  describeVectors,
  resolveVectorTarget,
} from "../adapters/vectors/index.js";
import {
  EmbeddingMismatchError,
  GuardedVectorIndex,
  IndexMetaStore,
} from "../adapters/vectors/index-meta.js";
import type { Embedder, StateStore } from "../core/ports.js";
import { StartupError } from "../core/resilience.js";
import { errorText, type Runtime } from "./runtime.js";

/** Name of the one vector index the service uses. */
export const INDEX_NAME = "rag_default";

/** Result of building the embedder. */
export interface EmbeddingsComponents {
  /** The embedder, available or not. */
  embedder: Embedder;
  /** True when the embedder passed its health check. */
  available: boolean;
}

/**
 * Builds the embedder and checks it. An API embedder must answer; a local one may be unavailable,
 * in which case the capability is reported `unavailable` and startup continues.
 *
 * @param rt runtime
 * @returns the embedder and whether it can be used
 * @throws StartupError with setting `EMBEDDINGS_API_BASE_URL` when the API embedder fails
 */
export async function buildEmbeddings(rt: Runtime): Promise<EmbeddingsComponents> {
  const cfg = rt.config;
  const labels = describeEmbeddings(cfg);
  const embedder =
    rt.seams.embedder ??
    createEmbedder(cfg, {
      makeProvider: (endpoint) =>
        new OpenAiCompatibleProvider({
          id: "embeddings",
          baseUrl: endpoint.baseUrl,
          model: endpoint.model,
          apiKey: endpoint.apiKey,
          requestTimeoutMs: cfg.llm.requestTimeoutMs,
        }),
      localCacheDir: cfg.embeddings?.local.cacheDir,
    });
  const isApi = cfg.embeddings?.api !== undefined;
  try {
    await embedder.health();
  } catch (cause) {
    if (isApi) {
      throw new StartupError("embeddings", "EMBEDDINGS_API_BASE_URL", cause);
    }
    rt.status.set("embeddings", {
      desired: labels.desired,
      active: "none",
      state: "unavailable",
      reasons: [errorText(cause)],
    });
    return { embedder, available: false };
  }
  rt.status.set("embeddings", {
    desired: labels.desired,
    active: labels.active,
    state: "ok",
    reasons: [],
  });
  return { embedder, available: true };
}

/** Inputs of {@link buildVectors}. */
export interface VectorDeps {
  /** Migrated state store, which holds the index metadata table. */
  state: StateStore;
  /** The embedder. */
  embedder: Embedder;
  /** Whether the embedder is usable; when false the index is not initialised. */
  available: boolean;
}

/**
 * Creates the vector store, checks it, and prepares the guarded `rag_default` index. A model
 * mismatch degrades the capability and tells the operator to run `reindex`; it is not fatal.
 *
 * @param rt runtime
 * @param deps state, embedder and its availability
 * @returns the guarded index
 * @throws StartupError naming `VECTOR_URL`, `DATABASE_URL` or `state.dataDir` when unreachable
 */
export async function buildVectors(rt: Runtime, deps: VectorDeps): Promise<GuardedVectorIndex> {
  const store = createVectorStore(rt.config);
  const labels = describeVectors(rt.config);
  rt.status.set("vectors", {
    desired: labels.desired,
    active: labels.active,
    state: "ok",
    reasons: [],
  });
  const setting = vectorSetting(rt);
  try {
    await store.health();
  } catch (cause) {
    await store.close().catch(() => undefined);
    throw new StartupError("vectors", setting, cause);
  }
  rt.stack.add("vectors", () => store.close());
  const index = new GuardedVectorIndex(INDEX_NAME, {
    store,
    embedder: deps.embedder,
    meta: new IndexMetaStore(deps.state),
  });
  if (!deps.available) {
    rt.status.degrade("vectors", "embeddings are not available; knowledge base is offline");
    return index;
  }
  await initIndex(rt, index, setting);
  return index;
}

/**
 * Initialises the index and reports a model mismatch as a degraded capability.
 *
 * @param rt runtime
 * @param index the guarded index
 * @param setting setting named when the store fails
 * @throws StartupError when the store cannot be initialised
 */
async function initIndex(rt: Runtime, index: GuardedVectorIndex, setting: string): Promise<void> {
  let compatibility: Awaited<ReturnType<GuardedVectorIndex["init"]>>;
  try {
    compatibility = await index.init();
  } catch (cause) {
    throw new StartupError("vectors", setting, cause);
  }
  if (!compatibility.compatible) {
    const message = new EmbeddingMismatchError(index.name, compatibility).message;
    rt.status.degrade("vectors", message);
  }
}

/**
 * Names the setting that selected the vector backend, for startup errors.
 *
 * @param rt runtime
 * @returns `VECTOR_URL`, `DATABASE_URL` or `state.dataDir`
 */
function vectorSetting(rt: Runtime): string {
  const source = resolveVectorTarget(rt.config).source;
  if (source === "vectors.url") return "VECTOR_URL";
  return source === "state.databaseUrl" ? "DATABASE_URL" : "state.dataDir";
}
