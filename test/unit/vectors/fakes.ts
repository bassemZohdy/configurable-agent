import type {
  IndexMeta,
  IndexMetaRecord,
  IndexMetaRepository,
} from "../../../src/adapters/vectors/index-meta.js";
import type { Embedder, VectorItem, VectorMatch, VectorStore } from "../../../src/core/ports.js";

/** Deterministic embedder: the vector is the text length spread over `dim` slots. */
export class FakeEmbedder implements Embedder {
  readonly id = "fake";
  constructor(
    readonly modelId: string,
    private readonly dim: number,
  ) {}
  async dimension(): Promise<number> {
    return this.dim;
  }
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) =>
      Array.from({ length: this.dim }, (_, i) => (i === 0 ? text.length : 1)),
    );
  }
  async health(): Promise<void> {}
}

/** In-memory VectorStore that records calls and scores by dot product. */
export class FakeVectorStore implements VectorStore {
  readonly kind = "libsql" as const;
  readonly indexes = new Map<string, { dimension: number; items: VectorItem[] }>();
  readonly writes: string[] = [];

  async ensureIndex(name: string, dimension: number): Promise<void> {
    const existing = this.indexes.get(name);
    if (existing === undefined) {
      this.indexes.set(name, { dimension, items: [] });
    } else if (existing.dimension !== dimension) {
      throw new Error(`index ${name} has dimension ${existing.dimension}, not ${dimension}`);
    }
  }
  async upsert(name: string, items: VectorItem[]): Promise<void> {
    this.writes.push(`upsert:${name}`);
    const index = this.must(name);
    for (const item of items) {
      index.items = index.items.filter((existing) => existing.id !== item.id);
      index.items.push(item);
    }
  }
  async query(
    name: string,
    vector: number[],
    topK: number,
    filter?: Record<string, unknown>,
  ): Promise<VectorMatch[]> {
    const index = this.must(name);
    return index.items
      .filter(
        (item) =>
          filter === undefined || Object.entries(filter).every(([k, v]) => item.metadata[k] === v),
      )
      .map((item) => ({
        id: item.id,
        score: item.vector.reduce((sum, value, i) => sum + value * (vector[i] ?? 0), 0),
        metadata: item.metadata,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
  async deleteWhere(name: string, filter: Record<string, unknown>): Promise<void> {
    this.writes.push(`deleteWhere:${name}`);
    const index = this.must(name);
    index.items = index.items.filter(
      (item) => !Object.entries(filter).every(([k, v]) => item.metadata[k] === v),
    );
  }
  async listIndexes(): Promise<string[]> {
    return [...this.indexes.keys()];
  }
  async describeIndex(name: string): Promise<{ dimension: number; count: number }> {
    const index = this.must(name);
    return { dimension: index.dimension, count: index.items.length };
  }
  async deleteIndex(name: string): Promise<void> {
    this.indexes.delete(name);
  }
  async health(): Promise<void> {}
  async close(): Promise<void> {}

  private must(name: string) {
    const index = this.indexes.get(name);
    if (index === undefined) throw new Error(`index ${name} does not exist`);
    return index;
  }
}

/** In-memory IndexMetaRepository. */
export class FakeIndexMeta implements IndexMetaRepository {
  readonly rows = new Map<string, IndexMeta>();
  async get(indexName: string): Promise<IndexMeta | undefined> {
    return this.rows.get(indexName);
  }
  async set(indexName: string, meta: IndexMeta): Promise<void> {
    this.rows.set(indexName, { ...meta });
  }
  async remove(indexName: string): Promise<void> {
    this.rows.delete(indexName);
  }
  async list(): Promise<IndexMetaRecord[]> {
    return [...this.rows].map(([indexName, meta]) => ({ indexName, ...meta, updatedAt: "" }));
  }
}
