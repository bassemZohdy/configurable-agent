import { join } from "node:path";
import { maskUrl } from "../../config/redact.js";
import type { Config } from "../../config/schema.js";
import type { VectorStore } from "../../core/ports.js";
import { LibSqlVectorStore } from "./libsql.js";
import { PgVectorStore } from "./pgvector.js";

/** Backends this layer can serve. */
export type VectorBackendKind = "libsql" | "pgvector";

/** Where the vector store's connection comes from. */
export type VectorTargetSource = "vectors.url" | "state.databaseUrl" | "default";

/** The resolved backend, its URL (may include credentials; never print it) and its origin. */
export interface VectorTarget {
  /** Backend to use. */
  kind: VectorBackendKind;
  /** Connection URL for the backend. */
  url: string;
  /** Which setting produced this target. */
  source: VectorTargetSource;
}

/** Human-readable description of the configured and the serving vector store. */
export interface VectorsDescription {
  /** What configuration asks for. */
  desired: string;
  /** What is serving requests. */
  active: string;
}

/**
 * File name of the default libSQL vector database. It is kept apart from the state file
 * (`agent.db`) because Mastra's vector upserts hold interactive write transactions. Under
 * concurrent state writes on the same file this produced SQLITE_BUSY after the busy timeout
 * (see the deviation note in the CA-1 report), even though the state store alone is fine.
 */
const DEFAULT_VECTOR_FILE = "vectors.db";

/**
 * Maps a URL scheme to a backend.
 *
 * @param url vector or state URL
 * @returns the backend for the scheme
 * @throws Error when the scheme is not file:, libsql:, postgres: or postgresql:
 */
export function schemeKind(url: string): VectorBackendKind {
  if (/^(file|libsql):/.test(url)) {
    return "libsql";
  }
  if (/^postgres(ql)?:\/\//.test(url)) {
    return "pgvector";
  }
  throw new Error("unsupported vector URL scheme; use file:, libsql:, postgres: or postgresql:");
}

/**
 * Chooses the vector backend. `vectors.url` wins; otherwise a Postgres state database is
 * shared; otherwise a separate libSQL file is used in the data directory.
 *
 * @param config validated configuration
 * @returns the backend, its URL and its source
 * @throws Error when `vectors.url` has an unsupported scheme
 */
export function resolveVectorTarget(config: Config): VectorTarget {
  const explicit = config.vectors?.url;
  if (explicit !== undefined) {
    return { kind: schemeKind(explicit), url: explicit, source: "vectors.url" };
  }
  const stateUrl = config.state.databaseUrl;
  if (stateUrl !== undefined) {
    return { kind: "pgvector", url: stateUrl, source: "state.databaseUrl" };
  }
  return {
    kind: "libsql",
    url: `file:${join(config.state.dataDir, DEFAULT_VECTOR_FILE)}`,
    source: "default",
  };
}

/**
 * Creates the vector store for the resolved target. Connections open lazily.
 *
 * @param config validated configuration
 * @returns a store for the chosen backend
 * @throws Error when `vectors.url` has an unsupported scheme
 */
export function createVectorStore(config: Config): VectorStore {
  const target = resolveVectorTarget(config);
  return target.kind === "pgvector"
    ? new PgVectorStore({ connectionString: target.url })
    : new LibSqlVectorStore({ url: target.url });
}

/**
 * Describes the vector store: backend, masked target and where the setting came from.
 * No fallback exists at this layer, so `active` matches `desired`.
 *
 * @param config validated configuration
 * @returns the desired and active descriptions, with credentials masked
 */
export function describeVectors(config: Config): VectorsDescription {
  const target = resolveVectorTarget(config);
  const label = `${target.kind} ${maskUrl(target.url)} (${target.source})`;
  return { desired: label, active: label };
}
