import type { Client } from "@libsql/client";
import type { Pool } from "pg";
import type { SqlExecutor, SqlValue } from "../../src/core/ports.js";

/**
 * Same DDL as migration 1 in `src/adapters/state/migrations.ts`. Tests create the table
 * themselves because the migration runner is owned by the state adapter.
 */
export const RAG_INDEX_META_DDL = `CREATE TABLE IF NOT EXISTS rag_index_meta (
  index_name TEXT PRIMARY KEY,
  embedding_model_id TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  updated_at TEXT
)`;

/**
 * Adapts a libSQL client to the `SqlExecutor` port. The `?` placeholders are native here.
 *
 * @param client an open libSQL client
 * @returns an executor that returns rows as objects keyed by column name
 */
export function libsqlSqlExecutor(client: Client): SqlExecutor {
  return {
    query: async <T>(sql: string, params: SqlValue[] = []) => {
      const result = await client.execute({ sql, args: params as never[] });
      return result.rows.map((row) =>
        Object.fromEntries(result.columns.map((column, i) => [column, row[i]])),
      ) as T[];
    },
  };
}

/**
 * Adapts a `pg` pool to the `SqlExecutor` port by rewriting `?` placeholders to `$n`.
 * The SQL used by this project never contains a literal `?`, so the rewrite is safe.
 *
 * @param pool an open pg pool
 * @returns an executor that returns the pg rows
 */
export function pgSqlExecutor(pool: Pool): SqlExecutor {
  return {
    query: async <T>(sql: string, params: SqlValue[] = []) => {
      let index = 0;
      const text = sql.replace(/\?/g, () => `$${++index}`);
      const result = await pool.query(text, params as unknown[]);
      return result.rows as T[];
    },
  };
}
