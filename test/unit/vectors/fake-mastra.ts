import type { MastraVectorLike } from "../../../src/adapters/vectors/common.js";

/** One stored row in the fake Mastra vector. */
interface FakeRow {
  id: string;
  vector: number[];
  metadata: Record<string, unknown>;
}

/**
 * In-memory stand-in for a Mastra vector class. It keeps indexes and rows, scores by
 * dot product, and records calls, so the shared store logic can be tested without a
 * database.
 */
export class FakeMastraVector implements MastraVectorLike {
  /** Index name to its dimension and rows. */
  readonly indexes = new Map<string, { dimension: number; rows: FakeRow[] }>();
  /** Names of methods called, in order. */
  readonly calls: string[] = [];
  /** Filters passed to query and deleteVectors. */
  readonly filters: Record<string, unknown>[] = [];

  async createIndex(params: { indexName: string; dimension: number }): Promise<void> {
    this.calls.push("createIndex");
    if (!this.indexes.has(params.indexName)) {
      this.indexes.set(params.indexName, { dimension: params.dimension, rows: [] });
    }
  }

  async listIndexes(): Promise<string[]> {
    this.calls.push("listIndexes");
    return [...this.indexes.keys()];
  }

  async describeIndex(params: { indexName: string }) {
    this.calls.push("describeIndex");
    const index = this.must(params.indexName);
    return { dimension: index.dimension, count: index.rows.length };
  }

  async upsert(params: {
    indexName: string;
    vectors: number[][];
    metadata?: Record<string, unknown>[];
    ids?: string[];
  }): Promise<string[]> {
    this.calls.push("upsert");
    const index = this.must(params.indexName);
    params.vectors.forEach((vector, i) => {
      const id = params.ids?.[i] ?? `auto-${index.rows.length}`;
      index.rows = index.rows.filter((row) => row.id !== id);
      index.rows.push({ id, vector, metadata: params.metadata?.[i] ?? {} });
    });
    return params.ids ?? [];
  }

  async query(params: {
    indexName: string;
    queryVector: number[];
    topK: number;
    filter?: Record<string, unknown>;
  }) {
    this.calls.push("query");
    if (params.filter !== undefined) this.filters.push(params.filter);
    const index = this.must(params.indexName);
    return index.rows
      .filter((row) => matches(row.metadata, params.filter))
      .map((row) => ({
        id: row.id,
        score: dot(row.vector, params.queryVector),
        metadata: row.metadata,
      }))
      .slice(0, params.topK);
  }

  async deleteVectors(params: { indexName: string; filter: Record<string, unknown> }) {
    this.calls.push("deleteVectors");
    this.filters.push(params.filter);
    const index = this.must(params.indexName);
    index.rows = index.rows.filter((row) => !matches(row.metadata, params.filter));
  }

  async deleteIndex(params: { indexName: string }): Promise<void> {
    this.calls.push("deleteIndex");
    this.indexes.delete(params.indexName);
  }

  /**
   * @param name index name
   * @returns the stored index
   * @throws Error when the index does not exist
   */
  private must(name: string) {
    const index = this.indexes.get(name);
    if (index === undefined) throw new Error(`index ${name} does not exist`);
    return index;
  }
}

/**
 * @param metadata stored metadata
 * @param filter equality filter, or undefined for no filter
 * @returns true when every filter key equals the stored value
 */
function matches(metadata: Record<string, unknown>, filter?: Record<string, unknown>): boolean {
  if (filter === undefined) return true;
  return Object.entries(filter).every(([key, value]) => metadata[key] === value);
}

/**
 * @param a first vector
 * @param b second vector
 * @returns the dot product
 */
function dot(a: number[], b: number[]): number {
  return a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
}
