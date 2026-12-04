/**
 * One-off admin commands of the same image: migrate, ingest, reindex and warm-embedder. Each one
 * builds only the capabilities it uses and honours the same startup rules: a configured dependency
 * that cannot be reached is an error.
 */
import { LocalEmbedder } from "../adapters/embeddings/fastembed.js";
import type { IngestReport, QuarantinedDocument } from "../adapters/rag/ingest.js";
import { SCHEMA_VERSION } from "../adapters/state/index.js";
import type { Config } from "../config/schema.js";
import type { Logger } from "../core/ports.js";
import { StartupError } from "../core/resilience.js";
import { buildEmbeddings, buildVectors } from "./embeddings.js";
import { RagRuntime } from "./rag.js";
import { createRuntime, type Runtime, type Seams } from "./runtime.js";
import { buildState } from "./state.js";

/** Context for an admin command: a runtime with no servers started. */
export interface AdminContext {
  /** Runtime used by the builders. */
  rt: Runtime;
}

/**
 * Creates the runtime for an admin command.
 *
 * @param config validated configuration
 * @param logger logger for the command
 * @param seams optional test replacements
 * @returns the context
 */
export function adminContext(config: Config, logger: Logger, seams?: Seams): AdminContext {
  return { rt: createRuntime(config, logger, seams) };
}

/**
 * Migrates the state store and returns the schema version.
 *
 * @param ctx admin context
 * @returns the schema version after migration
 */
export async function runMigrate(
  ctx: AdminContext,
): Promise<{ migrated: true; schemaVersion: number }> {
  try {
    await buildState(ctx.rt, { monitor: false });
    return { migrated: true, schemaVersion: SCHEMA_VERSION };
  } finally {
    await ctx.rt.stack.unwind();
  }
}

/**
 * Builds the RAG pieces an ingest or reindex command needs: state, embeddings and the index.
 *
 * @param ctx admin context
 * @returns the RAG runtime, with the sources already checked
 * @throws StartupError when embeddings are unavailable or a backend is unreachable
 */
async function ragForAdmin(ctx: AdminContext): Promise<RagRuntime> {
  const state = await buildState(ctx.rt, { monitor: false });
  const { embedder, available } = await buildEmbeddings(ctx.rt);
  if (!available) {
    throw new StartupError(
      "embeddings",
      "EMBEDDINGS_CACHE_DIR",
      "the local embedding model could not be loaded",
    );
  }
  const index = await buildVectors(ctx.rt, { state, embedder, available });
  const rag = new RagRuntime(ctx.rt, { state, index });
  await rag.rebuild(ctx.rt.config.rag.sources);
  return rag;
}

/**
 * Runs one ingest cycle and returns its report.
 *
 * @param ctx admin context
 * @returns the cycle report
 */
export async function runIngest(ctx: AdminContext): Promise<IngestReport> {
  try {
    const rag = await ragForAdmin(ctx);
    return await rag.job().runOnce();
  } finally {
    await ctx.rt.stack.unwind();
  }
}

/**
 * Lists the quarantined documents.
 *
 * @param ctx admin context
 * @returns the quarantined documents
 */
export async function listQuarantined(ctx: AdminContext): Promise<QuarantinedDocument[]> {
  try {
    const rag = await ragForAdmin(ctx);
    return await rag.job().quarantined();
  } finally {
    await ctx.rt.stack.unwind();
  }
}

/**
 * Moves one quarantined document back to pending.
 *
 * @param ctx admin context
 * @param sourceId source id of the document
 * @param uri uri of the document
 * @returns true when a quarantined document was released
 */
export async function releaseDocument(
  ctx: AdminContext,
  sourceId: string,
  uri: string,
): Promise<boolean> {
  try {
    const rag = await ragForAdmin(ctx);
    return await rag.job().release(sourceId, uri);
  } finally {
    await ctx.rt.stack.unwind();
  }
}

/**
 * Clears the index and re-ingests every document. This is the way out of an embedding-model
 * mismatch.
 *
 * @param ctx admin context
 * @returns the report of the forced cycle
 */
export async function runReindex(ctx: AdminContext): Promise<IngestReport> {
  try {
    const state = await buildState(ctx.rt, { monitor: false });
    const { embedder, available } = await buildEmbeddings(ctx.rt);
    if (!available) {
      throw new StartupError(
        "embeddings",
        "EMBEDDINGS_CACHE_DIR",
        "the local embedding model could not be loaded",
      );
    }
    const index = await buildVectors(ctx.rt, { state, embedder, available });
    await index.reindexReset();
    const rag = new RagRuntime(ctx.rt, { state, index });
    await rag.rebuild(ctx.rt.config.rag.sources);
    return await rag.job().runOnce({ force: true });
  } finally {
    await ctx.rt.stack.unwind();
  }
}

/**
 * Loads the local embedding model into a cache directory and embeds one string. Needs no
 * configuration; used when the image is built.
 *
 * @param cacheDir directory to store the model files in
 * @returns the summary printed by the command
 * @throws Error when the model cannot be downloaded or loaded
 */
export async function warmEmbedder(
  cacheDir: string,
): Promise<{ warmed: true; model: string; dimension: number }> {
  const embedder = new LocalEmbedder({ cacheDir });
  await embedder.health();
  return { warmed: true, model: embedder.modelId, dimension: await embedder.dimension() };
}
