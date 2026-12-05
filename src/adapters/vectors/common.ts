import type { VectorItem, VectorMatch, VectorStore } from "../../core/ports.js";

/**
 * Index names accepted by every vector backend: a lowercase letter followed by up to 47
 * lowercase letters, digits or underscores. Lowercase only because unquoted Postgres
 * identifiers are case-folded, so `Docs` and `docs` would collide on pgvector. The length
 * leaves room for the suffixes Mastra adds to table and index names within Postgres's
 * 63-byte identifier limit.
 */
export const INDEX_NAME_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

/** Metric used for every index. Scores are cosine similarity: higher is closer. */
export const INDEX_METRIC = "cosine";

/** Raised when an index name does not match {@link INDEX_NAME_PATTERN}. */
export class InvalidIndexNameError extends Error {
  /** The rejected name. */
  readonly indexName: string;

  /**
   * @param indexName the rejected name
   */
  constructor(indexName: string) {
    super(
      `invalid index name "${indexName}": use 1-48 lowercase letters, digits or '_', starting with a letter`,
    );
    this.name = "InvalidIndexNameError";
    this.indexName = indexName;
  }
}

/** Raised when an existing index was created with a different vector dimension. */
export class IndexDimensionError extends Error {
  /** Index that conflicts. */
  readonly indexName: string;
  /** Dimension the caller asked for. */
  readonly expected: number;
  /** Dimension the index actually has. */
  readonly actual: number;

  /**
   * @param indexName index that conflicts
   * @param expected dimension requested by the caller
   * @param actual dimension of the existing index
   */
  constructor(indexName: string, expected: number, actual: number) {
    super(
      `index "${indexName}" has dimension ${actual}, but ${expected} was requested; drop the index or reindex`,
    );
    this.name = "IndexDimensionError";
    this.indexName = indexName;
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Throws unless the name matches {@link INDEX_NAME_PATTERN}.
 *
 * @param name candidate index name
 * @throws InvalidIndexNameError when the name is not allowed
 */
export function assertValidIndexName(name: string): void {
  if (!INDEX_NAME_PATTERN.test(name)) {
    throw new InvalidIndexNameError(name);
  }
}

/** The subset of a Mastra vector class this layer uses. */
export interface MastraVectorLike {
  createIndex(params: { indexName: string; dimension: number; metric?: "cosine" }): Promise<void>;
  listIndexes(): Promise<string[]>;
  describeIndex(params: { indexName: string }): Promise<{ dimension: number; count: number }>;
  upsert(params: {
    indexName: string;
    vectors: number[][];
    metadata?: Record<string, unknown>[];
    ids?: string[];
  }): Promise<string[]>;
  query(params: {
    indexName: string;
    queryVector: number[];
    topK: number;
    filter?: Record<string, unknown>;
  }): Promise<Array<{ id: string; score: number; metadata?: Record<string, unknown> }>>;
  deleteVectors(params: { indexName: string; filter: Record<string, unknown> }): Promise<void>;
  deleteIndex(params: { indexName: string }): Promise<void>;
}

/**
 * Shared {@link VectorStore} logic over a Mastra vector instance. Subclasses only pick
 * the backend and its kind. Every operation fails with a clear error after `close()`.
 */
export abstract class MastraVectorStore implements VectorStore {
  /** Backend in use. */
  abstract readonly kind: "libsql" | "pgvector";
  private closed = false;

  /**
   * @param vector the Mastra vector instance that performs the work
   * @param release releases the backend connections; called once by {@link close}
   */
  protected constructor(
    protected readonly vector: MastraVectorLike,
    private readonly release: () => Promise<void>,
  ) {}

  /**
   * Creates the index when missing, or verifies that an existing one has `dimension`.
   * Calling it again with the same arguments is a no-op.
   *
   * @param name index name
   * @param dimension vector length the index must have
   * @throws InvalidIndexNameError when the name is not allowed
   * @throws IndexDimensionError when the index exists with another dimension
   */
  async ensureIndex(name: string, dimension: number): Promise<void> {
    this.assertOpen();
    assertValidIndexName(name);
    if (!Number.isInteger(dimension) || dimension < 1) {
      throw new RangeError(`dimension must be a positive integer, got ${dimension}`);
    }
    if (await this.exists(name)) {
      const actual = (await this.vector.describeIndex({ indexName: name })).dimension;
      if (actual !== dimension) {
        throw new IndexDimensionError(name, dimension, actual);
      }
      return;
    }
    await this.vector.createIndex({ indexName: name, dimension, metric: INDEX_METRIC });
  }

  /**
   * Inserts or replaces items. An item whose id already exists is replaced.
   *
   * @param name index name
   * @param items vectors with their ids and metadata; ids must be unique within the call
   * @throws Error when an id is empty or repeated within the call
   */
  async upsert(name: string, items: VectorItem[]): Promise<void> {
    this.assertOpen();
    assertValidIndexName(name);
    if (items.length === 0) {
      return;
    }
    const ids = items.map((item) => item.id);
    if (ids.some((id) => id.trim() === "") || new Set(ids).size !== ids.length) {
      throw new Error("upsert requires non-empty item ids that are unique within the call");
    }
    await this.vector.upsert({
      indexName: name,
      vectors: items.map((item) => item.vector),
      metadata: items.map((item) => item.metadata),
      ids,
    });
  }

  /**
   * Returns the nearest items, best first, optionally restricted to metadata that equals
   * every key in `filter`.
   *
   * @param name index name
   * @param vector query vector
   * @param topK maximum number of matches; a positive integer
   * @param filter metadata equality filter
   * @returns matches sorted by score, highest first
   */
  async query(
    name: string,
    vector: number[],
    topK: number,
    filter?: Record<string, unknown>,
  ): Promise<VectorMatch[]> {
    this.assertOpen();
    assertValidIndexName(name);
    if (!Number.isInteger(topK) || topK < 1) {
      throw new RangeError(`topK must be a positive integer, got ${topK}`);
    }
    const rows = await this.vector.query({
      indexName: name,
      queryVector: vector,
      topK,
      ...(filter === undefined ? {} : { filter }),
    });
    return rows
      .map((row) => ({ id: row.id, score: row.score, metadata: row.metadata ?? {} }))
      .sort((a, b) => b.score - a.score);
  }

  /**
   * Deletes every item whose metadata matches `filter`. Uses the backend's native filter
   * delete. An empty filter is refused so that a caller cannot empty an index by accident.
   *
   * @param name index name
   * @param filter metadata equality filter; must have at least one key
   * @throws Error when the filter is empty
   */
  async deleteWhere(name: string, filter: Record<string, unknown>): Promise<void> {
    this.assertOpen();
    assertValidIndexName(name);
    if (Object.keys(filter).length === 0) {
      throw new Error("deleteWhere requires a non-empty filter");
    }
    await this.vector.deleteVectors({ indexName: name, filter });
  }

  /**
   * @returns the names of all indexes in this backend
   */
  async listIndexes(): Promise<string[]> {
    this.assertOpen();
    return this.vector.listIndexes();
  }

  /**
   * @param name index name
   * @returns the dimension and item count
   * @throws InvalidIndexNameError when the name is not allowed
   */
  async describeIndex(name: string): Promise<{ dimension: number; count: number }> {
    this.assertOpen();
    assertValidIndexName(name);
    const { dimension, count } = await this.vector.describeIndex({ indexName: name });
    return { dimension, count };
  }

  /**
   * Drops the index and its items. Deleting a missing index is a no-op.
   *
   * @param name index name
   * @throws InvalidIndexNameError when the name is not allowed
   */
  async deleteIndex(name: string): Promise<void> {
    this.assertOpen();
    assertValidIndexName(name);
    if (await this.exists(name)) {
      await this.vector.deleteIndex({ indexName: name });
    }
  }

  /**
   * Checks reachability with a cheap catalogue read.
   *
   * @throws Error when the backend cannot be reached
   */
  async health(): Promise<void> {
    this.assertOpen();
    await this.vector.listIndexes();
  }

  /**
   * Releases the backend connection. Safe to call more than once.
   */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.release();
  }

  /**
   * @param name index name
   * @returns true when the index exists
   */
  private async exists(name: string): Promise<boolean> {
    return (await this.vector.listIndexes()).includes(name);
  }

  /**
   * @throws Error when the store has been closed
   */
  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`${this.kind} vector store is closed`);
    }
  }
}
