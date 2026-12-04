import { describe, expect, it } from "vitest";
import { IndexMetaStore } from "../../../src/adapters/vectors/index-meta.js";
import type { SqlExecutor, SqlValue } from "../../../src/core/ports.js";

/** Records every query and answers with canned rows. */
function recordingSql(rows: Record<string, unknown>[] = []) {
  const calls: { sql: string; params: SqlValue[] }[] = [];
  const sql: SqlExecutor = {
    query: async <T>(text: string, params: SqlValue[] = []) => {
      calls.push({ sql: text, params });
      return rows as T[];
    },
  };
  return { sql, calls };
}

const FIXED = new Date("2026-12-04T10:00:00.000Z");

describe("IndexMetaStore.get", () => {
  it("returns undefined when no row exists", async () => {
    const { sql } = recordingSql([]);
    await expect(new IndexMetaStore(sql).get("docs")).resolves.toBeUndefined();
  });

  it("maps the row to model id and dimension, binding the name as a parameter", async () => {
    const { sql, calls } = recordingSql([
      { embedding_model_id: "fastembed/bge-small-en-v1.5", dimension: 384 },
    ]);
    const meta = await new IndexMetaStore(sql).get("docs");
    expect(meta).toEqual({ embeddingModelId: "fastembed/bge-small-en-v1.5", dimension: 384 });
    expect(calls[0]?.params).toEqual(["docs"]);
    expect(calls[0]?.sql).toContain("rag_index_meta");
    expect(calls[0]?.sql).not.toContain("docs");
  });

  it("coerces a dimension returned as a bigint or string", async () => {
    const { sql } = recordingSql([{ embedding_model_id: "m", dimension: "8" }]);
    await expect(new IndexMetaStore(sql).get("docs")).resolves.toEqual({
      embeddingModelId: "m",
      dimension: 8,
    });
  });
});

describe("IndexMetaStore.set", () => {
  it("upserts the row with parameters in column order and a timestamp", async () => {
    const { sql, calls } = recordingSql();
    await new IndexMetaStore(sql, () => FIXED).set("docs", {
      embeddingModelId: "m",
      dimension: 8,
    });
    expect(calls[0]?.sql).toMatch(/INSERT INTO rag_index_meta/);
    expect(calls[0]?.sql).toMatch(/ON CONFLICT\(index_name\) DO UPDATE/);
    expect(calls[0]?.params).toEqual(["docs", "m", 8, FIXED.toISOString()]);
  });

  it("rejects an empty model id", async () => {
    const { sql, calls } = recordingSql();
    await expect(
      new IndexMetaStore(sql).set("docs", { embeddingModelId: "", dimension: 8 }),
    ).rejects.toThrow(/embeddingModelId/);
    expect(calls).toHaveLength(0);
  });

  it("rejects a non-positive dimension", async () => {
    const { sql } = recordingSql();
    await expect(
      new IndexMetaStore(sql).set("docs", { embeddingModelId: "m", dimension: 0 }),
    ).rejects.toThrow(/dimension/);
  });
});

describe("IndexMetaStore.remove and list", () => {
  it("deletes the row for one index", async () => {
    const { sql, calls } = recordingSql();
    await new IndexMetaStore(sql).remove("docs");
    expect(calls[0]?.sql).toMatch(/^DELETE FROM rag_index_meta WHERE index_name = \?$/);
    expect(calls[0]?.params).toEqual(["docs"]);
  });

  it("lists every row in name order", async () => {
    const { sql, calls } = recordingSql([
      { index_name: "a", embedding_model_id: "m1", dimension: 8, updated_at: "t1" },
      { index_name: "b", embedding_model_id: "m2", dimension: 4, updated_at: "t2" },
    ]);
    const rows = await new IndexMetaStore(sql).list();
    expect(rows).toEqual([
      { indexName: "a", embeddingModelId: "m1", dimension: 8, updatedAt: "t1" },
      { indexName: "b", embeddingModelId: "m2", dimension: 4, updatedAt: "t2" },
    ]);
    expect(calls[0]?.sql).toMatch(/ORDER BY index_name/);
  });
});
