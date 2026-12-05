import type { Embedder, SqlExecutor, VectorMatch, VectorStore } from "../../core/ports.js";
import { assertValidIndexName } from "./common.js";

/** A text chunk to embed and store, with the metadata used for filtering. */
export interface IndexChunk {
  /** Stable id; storing a chunk with an existing id replaces it. */
  id: string;
  /** Text to embed. */
  text: string;
  /** Filterable metadata, such as `{ sourceId, uri }`. */
  metadata: Record<string, unknown>;
}

/** Embedding model and dimension an index was built with. */
export interface IndexMeta {
  /** Identifier of the embedding model that produced the vectors. */
  embeddingModelId: string;
  /** Vector length of the index. */
  dimension: number;
}

/** One row of the index metadata table. */
export interface IndexMetaRecord extends IndexMeta {
  /** Name of the vector index. */
  indexName: string;
  /** When the record was last written, as an ISO-8601 string. */
  updatedAt: string;
}

/**
 * Storage for index metadata. {@link GuardedVectorIndex} depends on this interface, so
 * tests can substitute an in-memory repository for {@link IndexMetaStore}.
 */
export interface IndexMetaRepository {
  /** Returns the record for an index, or undefined when none exists. */
  get(indexName: string): Promise<IndexMeta | undefined>;
  /** Inserts or replaces the record for an index. */
  set(indexName: string, meta: IndexMeta): Promise<void>;
  /** Deletes the record for an index. Deleting a missing record is a no-op. */
  remove(indexName: string): Promise<void>;
  /** Lists every record, ordered by index name. */
  list(): Promise<IndexMetaRecord[]>;
}

/** Shape of a row read from `rag_index_meta`. */
interface MetaRow {
  index_name?: string;
  embedding_model_id: string;
  dimension: number | string | bigint;
  updated_at?: string | null;
}

/**
 * Stores which embedding model and dimension each vector index was built with, in the
 * `rag_index_meta` table. Mastra has no per-index custom metadata, so this table is the
 * source of truth for compatibility. All values are bound as parameters.
 */
export class IndexMetaStore implements IndexMetaRepository {
  /**
   * @param sql executor for the state database that holds `rag_index_meta`
   * @param now clock used for `updated_at`; injectable for tests
   */
  constructor(
    private readonly sql: SqlExecutor,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * @param indexName index name
   * @returns the recorded model and dimension, or undefined when there is no record
   */
  async get(indexName: string): Promise<IndexMeta | undefined> {
    const rows = await this.sql.query<MetaRow>(
      "SELECT embedding_model_id, dimension FROM rag_index_meta WHERE index_name = ?",
      [indexName],
    );
    const row = rows[0];
    return row === undefined ? undefined : toMeta(row);
  }

  /**
   * Inserts or replaces the record. Repeating the call with the same values is safe.
   *
   * @param indexName index name
   * @param meta model id and dimension to record
   * @throws Error when the model id is empty or the dimension is not a positive integer
   */
  async set(indexName: string, meta: IndexMeta): Promise<void> {
    if (meta.embeddingModelId.trim() === "") {
      throw new Error("embeddingModelId must not be empty");
    }
    if (!Number.isInteger(meta.dimension) || meta.dimension < 1) {
      throw new RangeError(`dimension must be a positive integer, got ${meta.dimension}`);
    }
    await this.sql.query(
      `INSERT INTO rag_index_meta (index_name, embedding_model_id, dimension, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(index_name) DO UPDATE SET
         embedding_model_id = excluded.embedding_model_id,
         dimension = excluded.dimension,
         updated_at = excluded.updated_at`,
      [indexName, meta.embeddingModelId, meta.dimension, this.now().toISOString()],
    );
  }

  /**
   * @param indexName index name
   */
  async remove(indexName: string): Promise<void> {
    await this.sql.query("DELETE FROM rag_index_meta WHERE index_name = ?", [indexName]);
  }

  /**
   * @returns every record, ordered by index name
   */
  async list(): Promise<IndexMetaRecord[]> {
    const rows = await this.sql.query<MetaRow>(
      "SELECT index_name, embedding_model_id, dimension, updated_at FROM rag_index_meta ORDER BY index_name",
    );
    return rows.map((row) => ({
      indexName: row.index_name ?? "",
      ...toMeta(row),
      updatedAt: row.updated_at ?? "",
    }));
  }
}

/**
 * @param row a row from `rag_index_meta`
 * @returns the model id and numeric dimension
 */
function toMeta(row: MetaRow): IndexMeta {
  return { embeddingModelId: row.embedding_model_id, dimension: Number(row.dimension) };
}

/** Result of comparing an index's record with the active embedder. */
export interface IndexCompatibility {
  /** True when the index was built with the active model id and dimension. */
  compatible: boolean;
  /** Model the index was built with, or undefined when no record exists. */
  indexModel: string | undefined;
  /** Dimension the index was built with, or undefined when no record exists. */
  indexDimension: number | undefined;
  /** Model id of the active embedder. */
  activeModel: string;
  /** Dimension of the active embedder. */
  activeDimension: number;
}

/** Snapshot of a guarded index for operators. */
export interface GuardedIndexStatus {
  /** True when reads and writes are allowed. */
  compatible: boolean;
  /** Model the index was built with, or undefined when no record exists. */
  indexModel: string | undefined;
  /** Model id of the active embedder. */
  activeModel: string;
  /** Number of stored items; 0 when the index does not exist. */
  count: number;
}

/**
 * Raised when an index was built with a different embedding model or dimension than the
 * active embedder. Queries and writes are refused until `reindexReset()` runs.
 */
export class EmbeddingMismatchError extends Error {
  /** Index that is incompatible. */
  readonly indexName: string;
  /** Model the index was built with, or undefined when no record exists. */
  readonly indexModel: string | undefined;
  /** Dimension the index was built with, or undefined when no record exists. */
  readonly indexDimension: number | undefined;
  /** Model id of the active embedder. */
  readonly activeModel: string;
  /** Dimension of the active embedder. */
  readonly activeDimension: number;

  /**
   * @param compatibility the comparison that failed
   * @param indexName index that is incompatible
   */
  constructor(indexName: string, compatibility: IndexCompatibility) {
    const active = `active embedder is ${compatibility.activeModel} (dim ${compatibility.activeDimension})`;
    const message =
      compatibility.indexModel === undefined
        ? `index "${indexName}" has no recorded embedding model; ${active}; run the reindex command`
        : `index "${indexName}" was built with model ${compatibility.indexModel} (dim ${compatibility.indexDimension}), ${active}; run the reindex command`;
    super(message);
    this.name = "EmbeddingMismatchError";
    this.indexName = indexName;
    this.indexModel = compatibility.indexModel;
    this.indexDimension = compatibility.indexDimension;
    this.activeModel = compatibility.activeModel;
    this.activeDimension = compatibility.activeDimension;
  }
}

/** Dependencies of {@link GuardedVectorIndex}. */
export interface GuardedVectorIndexDeps {
  /** Vector backend. */
  store: VectorStore;
  /** Embedder whose model id and dimension define compatibility. */
  embedder: Embedder;
  /** Repository holding the model and dimension each index was built with. */
  meta: IndexMetaRepository;
}

/**
 * One vector index guarded by its embedding model. Reads and writes first check that the
 * index was built with the active embedder's model id and dimension, and refuse otherwise.
 * The check reads the metadata table on every call, so a reindex by another process takes
 * effect at once.
 */
export class GuardedVectorIndex {
  /**
   * @param name index name; validated against the index name rules
   * @param deps vector store, embedder and metadata repository
   * @throws InvalidIndexNameError when the name is not allowed
   */
  constructor(
    readonly name: string,
    private readonly deps: GuardedVectorIndexDeps,
  ) {
    assertValidIndexName(name);
  }

  /**
   * Creates the index and writes its record when neither exists. When a matching record
   * exists, ensures the index too. A mismatch is reported in the result and never thrown,
   * so startup can continue and degrade.
   *
   * @returns the compatibility after initialisation
   */
  async init(): Promise<IndexCompatibility> {
    const dimension = await this.deps.embedder.dimension();
    const meta = await this.deps.meta.get(this.name);
    if (meta === undefined && !(await this.indexExists())) {
      await this.deps.store.ensureIndex(this.name, dimension);
      await this.deps.meta.set(this.name, {
        embeddingModelId: this.deps.embedder.modelId,
        dimension,
      });
    } else if (meta !== undefined && this.matches(meta, dimension)) {
      await this.deps.store.ensureIndex(this.name, dimension);
    }
    return this.compatibility();
  }

  /**
   * Compares the record with the active embedder without throwing.
   *
   * @returns the comparison
   */
  async compatibility(): Promise<IndexCompatibility> {
    const activeDimension = await this.deps.embedder.dimension();
    const meta = await this.deps.meta.get(this.name);
    return {
      compatible: meta !== undefined && this.matches(meta, activeDimension),
      indexModel: meta?.embeddingModelId,
      indexDimension: meta?.dimension,
      activeModel: this.deps.embedder.modelId,
      activeDimension,
    };
  }

  /**
   * Throws unless the index is compatible with the active embedder.
   *
   * @throws EmbeddingMismatchError when the model id or dimension differs, or no record exists
   */
  async assertCompatible(): Promise<void> {
    const compatibility = await this.compatibility();
    if (!compatibility.compatible) {
      throw new EmbeddingMismatchError(this.name, compatibility);
    }
  }

  /**
   * Embeds the text and returns the nearest items. The text is embedded with the active
   * embedder, so this runs only after the compatibility check.
   *
   * @param text query text
   * @param topK maximum number of matches
   * @param filter optional metadata equality filter
   * @returns matches, best first
   * @throws EmbeddingMismatchError when the index is incompatible
   */
  async query(
    text: string,
    topK: number,
    filter?: Record<string, unknown>,
  ): Promise<VectorMatch[]> {
    await this.assertCompatible();
    const [vector] = await this.deps.embedder.embed([text]);
    if (vector === undefined) {
      throw new Error("embedder returned no vector for the query");
    }
    return this.deps.store.query(this.name, vector, topK, filter);
  }

  /**
   * Embeds the chunks' text and stores them under their ids, replacing items with the same id.
   *
   * @param chunks chunks to store
   * @throws EmbeddingMismatchError when the index is incompatible; nothing is written
   */
  async upsertChunks(chunks: IndexChunk[]): Promise<void> {
    await this.assertCompatible();
    if (chunks.length === 0) {
      return;
    }
    const vectors = await this.deps.embedder.embed(chunks.map((chunk) => chunk.text));
    const items = chunks.map((chunk, i) => {
      const vector = vectors[i];
      if (vector === undefined) {
        throw new Error(`embedder returned no vector for chunk ${chunk.id}`);
      }
      return { id: chunk.id, vector, metadata: chunk.metadata };
    });
    await this.deps.store.upsert(this.name, items);
  }

  /**
   * Deletes items whose metadata matches the filter, for example the chunks of one document.
   *
   * @param filter metadata equality filter
   * @throws EmbeddingMismatchError when the index is incompatible
   */
  async deleteWhere(filter: Record<string, unknown>): Promise<void> {
    await this.assertCompatible();
    await this.deps.store.deleteWhere(this.name, filter);
  }

  /**
   * Drops the index and recreates it with the active embedder's dimension, then rewrites
   * the record. Items are removed; the caller must re-ingest to repopulate the index.
   */
  async reindexReset(): Promise<void> {
    const dimension = await this.deps.embedder.dimension();
    await this.deps.store.deleteIndex(this.name);
    await this.deps.store.ensureIndex(this.name, dimension);
    await this.deps.meta.set(this.name, {
      embeddingModelId: this.deps.embedder.modelId,
      dimension,
    });
  }

  /**
   * Reports compatibility and the item count for operators. Never throws on a mismatch.
   *
   * @returns the status snapshot
   */
  async status(): Promise<GuardedIndexStatus> {
    const compatibility = await this.compatibility();
    const count = (await this.indexExists())
      ? (await this.deps.store.describeIndex(this.name)).count
      : 0;
    return {
      compatible: compatibility.compatible,
      indexModel: compatibility.indexModel,
      activeModel: compatibility.activeModel,
      count,
    };
  }

  /**
   * @param meta recorded model and dimension
   * @param dimension active dimension
   * @returns true when the record matches the active embedder
   */
  private matches(meta: IndexMeta, dimension: number): boolean {
    return meta.embeddingModelId === this.deps.embedder.modelId && meta.dimension === dimension;
  }

  /**
   * @returns true when the backend has an index with this name
   */
  private async indexExists(): Promise<boolean> {
    return (await this.deps.store.listIndexes()).includes(this.name);
  }
}
