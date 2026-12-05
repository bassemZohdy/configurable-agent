import { PgVector } from "@mastra/pg";
import { type MastraVectorLike, MastraVectorStore } from "./common.js";

/** Options for {@link PgVectorStore}. */
export interface PgVectorOptions {
  /** Postgres connection string. Credentials are never logged. */
  connectionString: string;
}

/**
 * Vector store backed by Postgres with the pgvector extension, using Mastra's
 * `PgVector` with cosine similarity.
 */
export class PgVectorStore extends MastraVectorStore {
  /** Backend identifier. */
  readonly kind = "pgvector" as const;

  /**
   * Creates the connection pool. Mastra connects lazily on first use.
   *
   * @param opts connection options
   */
  constructor(opts: PgVectorOptions) {
    const vector = new PgVector({
      id: "pgvector-vectors",
      connectionString: opts.connectionString,
    });
    // Mastra's filter type is a strict operator union. This layer only issues equality
    // filters, which both backends accept, so the cast is limited to this boundary.
    super(vector as unknown as MastraVectorLike, () => vector.pool.end());
  }
}
