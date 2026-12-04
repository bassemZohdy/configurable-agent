import { describe, expect, it } from "vitest";
import {
  EmbeddingMismatchError,
  GuardedVectorIndex,
} from "../../../src/adapters/vectors/index-meta.js";
import { FakeEmbedder, FakeIndexMeta, FakeVectorStore } from "./fakes.js";

const MODEL_A = "fastembed/bge-small-en-v1.5";
const MODEL_B = "api/other-model";

/** Builds a guarded index over shared fakes and returns them for inspection. */
function setup() {
  const store = new FakeVectorStore();
  const meta = new FakeIndexMeta();
  const make = (modelId: string, dim: number) =>
    new GuardedVectorIndex("docs", {
      store,
      meta,
      embedder: new FakeEmbedder(modelId, dim),
    });
  return { store, meta, make };
}

describe("GuardedVectorIndex.init on a fresh index", () => {
  it("creates the index and writes the model id and dimension", async () => {
    const { store, meta, make } = setup();
    const index = make(MODEL_A, 8);
    const result = await index.init();
    expect(result.compatible).toBe(true);
    expect(store.indexes.get("docs")?.dimension).toBe(8);
    expect(meta.rows.get("docs")).toEqual({ embeddingModelId: MODEL_A, dimension: 8 });
  });

  it("accepts queries and writes with the same model", async () => {
    const { make } = setup();
    const index = make(MODEL_A, 8);
    await index.init();
    await index.upsertChunks([{ id: "c1", text: "hello", metadata: { sourceId: "s" } }]);
    const matches = await index.query("hello", 1);
    expect(matches.map((m) => m.id)).toEqual(["c1"]);
  });

  it("refuses a name that breaks the index name rules", () => {
    const { store, meta } = setup();
    expect(
      () =>
        new GuardedVectorIndex("Bad Name", { store, meta, embedder: new FakeEmbedder(MODEL_A, 8) }),
    ).toThrow(/invalid index name/);
  });
});

describe("GuardedVectorIndex with a different embedder", () => {
  it.each([
    ["model id", MODEL_B, 8],
    ["dimension", MODEL_A, 16],
  ])("init reports a %s mismatch without throwing", async (_label, modelId, dim) => {
    const { make, meta } = setup();
    await make(MODEL_A, 8).init();
    const changed = make(modelId, dim);
    const result = await changed.init();
    expect(result.compatible).toBe(false);
    expect(meta.rows.get("docs")).toEqual({ embeddingModelId: MODEL_A, dimension: 8 });
  });

  it.each([
    ["model id", MODEL_B, 8],
    ["dimension", MODEL_A, 16],
  ])("query refuses on a %s mismatch", async (_label, modelId, dim) => {
    const { make } = setup();
    await make(MODEL_A, 8).init();
    const changed = make(modelId, dim);
    await changed.init();
    await expect(changed.query("hello", 1)).rejects.toBeInstanceOf(EmbeddingMismatchError);
  });

  it("upsert refuses on a mismatch and writes nothing", async () => {
    const { make, store } = setup();
    await make(MODEL_A, 8).init();
    const changed = make(MODEL_B, 8);
    await changed.init();
    await expect(
      changed.upsertChunks([{ id: "c1", text: "x", metadata: {} }]),
    ).rejects.toBeInstanceOf(EmbeddingMismatchError);
    expect(store.writes).toEqual([]);
  });

  it("deleteWhere also refuses on a mismatch", async () => {
    const { make, store } = setup();
    await make(MODEL_A, 8).init();
    const changed = make(MODEL_B, 8);
    await expect(changed.deleteWhere({ sourceId: "s" })).rejects.toBeInstanceOf(
      EmbeddingMismatchError,
    );
    expect(store.writes).toEqual([]);
  });

  it("the error message names both models, both dimensions and the reindex command", async () => {
    const { make } = setup();
    await make(MODEL_A, 8).init();
    const changed = make(MODEL_B, 16);
    await changed.init();
    const err = await changed.query("x", 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingMismatchError);
    expect((err as Error).message).toBe(
      `index "docs" was built with model ${MODEL_A} (dim 8), active embedder is ${MODEL_B} (dim 16); run the reindex command`,
    );
  });

  it("reindexReset recovers: new dimension, new meta, queries work again", async () => {
    const { make, meta, store } = setup();
    await make(MODEL_A, 8).init();
    await make(MODEL_A, 8).upsertChunks([{ id: "old", text: "old", metadata: {} }]);
    const changed = make(MODEL_B, 16);
    await changed.init();
    await changed.reindexReset();
    expect(store.indexes.get("docs")).toEqual({ dimension: 16, items: [] });
    expect(meta.rows.get("docs")).toEqual({ embeddingModelId: MODEL_B, dimension: 16 });
    await changed.upsertChunks([{ id: "new", text: "new", metadata: {} }]);
    await expect(changed.query("new", 5)).resolves.toHaveLength(1);
  });
});

describe("GuardedVectorIndex without a meta record", () => {
  it("refuses an index that exists with no recorded model", async () => {
    const { store, meta } = setup();
    await store.ensureIndex("docs", 8);
    const index = new GuardedVectorIndex("docs", {
      store,
      meta,
      embedder: new FakeEmbedder(MODEL_A, 8),
    });
    const result = await index.init();
    expect(result.compatible).toBe(false);
    expect(result.indexModel).toBeUndefined();
    await expect(index.query("x", 1)).rejects.toThrow(/no recorded embedding model/);
  });

  it("refuses queries before init writes the record", async () => {
    const { make } = setup();
    await expect(make(MODEL_A, 8).query("x", 1)).rejects.toBeInstanceOf(EmbeddingMismatchError);
  });
});

describe("GuardedVectorIndex.status", () => {
  it("reports compatibility, both models and the item count", async () => {
    const { make } = setup();
    const index = make(MODEL_A, 8);
    await index.init();
    await index.upsertChunks([
      { id: "a", text: "a", metadata: {} },
      { id: "b", text: "bb", metadata: {} },
    ]);
    await expect(index.status()).resolves.toEqual({
      compatible: true,
      indexModel: MODEL_A,
      activeModel: MODEL_A,
      count: 2,
    });
  });

  it("reports an incompatible index without throwing", async () => {
    const { make } = setup();
    await make(MODEL_A, 8).init();
    await expect(make(MODEL_B, 8).status()).resolves.toMatchObject({
      compatible: false,
      indexModel: MODEL_A,
      activeModel: MODEL_B,
      count: 0,
    });
  });

  it("reports zero items for an index that does not exist yet", async () => {
    const { make } = setup();
    await expect(make(MODEL_A, 8).status()).resolves.toMatchObject({ compatible: false, count: 0 });
  });
});

describe("GuardedVectorIndex deleteWhere", () => {
  it("removes matching items when compatible", async () => {
    const { make, store } = setup();
    const index = make(MODEL_A, 8);
    await index.init();
    await index.upsertChunks([
      { id: "a", text: "a", metadata: { uri: "u1" } },
      { id: "b", text: "b", metadata: { uri: "u2" } },
    ]);
    await index.deleteWhere({ uri: "u1" });
    expect(store.indexes.get("docs")?.items.map((i) => i.id)).toEqual(["b"]);
  });
});
