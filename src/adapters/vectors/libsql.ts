import { LibSQLVector } from "@mastra/libsql";
import { type MastraVectorLike, MastraVectorStore } from "./common.js";

/** Options for {@link LibSqlVectorStore}. */
export interface LibSqlVectorOptions {
  /** libSQL URL, such as `file:/data/vectors.db`. Credentials are never logged. */
  url: string;
}

/**
 * Vector store backed by libSQL (a local file or a `libsql://` server), using Mastra's
 * `LibSQLVector` with cosine similarity.
 */
export class LibSqlVectorStore extends MastraVectorStore {
  /** Backend identifier. */
  readonly kind = "libsql" as const;

  /**
   * Opens the libSQL database. The connection is made lazily by Mastra on first use.
   *
   * @param opts connection options
   */
  constructor(opts: LibSqlVectorOptions) {
    const vector = new LibSQLVector({ id: "libsql-vectors", url: opts.url });
    // Mastra's filter type is a strict operator union. This layer only issues equality
    // filters, which both backends accept, so the cast is limited to this boundary.
    super(vector as unknown as MastraVectorLike, () => vector.close());
  }
}
