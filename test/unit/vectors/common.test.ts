import { describe, expect, it } from "vitest";
import {
  assertValidIndexName,
  IndexDimensionError,
  InvalidIndexNameError,
  MastraVectorStore,
} from "../../../src/adapters/vectors/common.js";
import { FakeMastraVector } from "./fake-mastra.js";

/** Builds a store and a counter of how many times its connections were released. */
function makeStore() {
  const fake = new FakeMastraVector();
  const released = { count: 0 };
  class Counting extends MastraVectorStore {
    readonly kind = "libsql" as const;
    constructor() {
      super(fake, async () => {
        released.count += 1;
      });
    }
  }
  return { store: new Counting(), fake, released };
}

describe("assertValidIndexName", () => {
  it.each(["docs", "rag_docs_2", "a", "a".repeat(48)])("accepts %s", (name) => {
    expect(() => assertValidIndexName(name)).not.toThrow();
  });

  it.each([
    ["empty", ""],
    ["leading digit", "1docs"],
    ["leading underscore", "_docs"],
    ["uppercase", "Docs"],
    ["hyphen", "rag-docs"],
    ["dot", "rag.docs"],
    ["space", "rag docs"],
    ["semicolon injection", "docs;drop"],
    ["quote", 'docs"x'],
    ["too long", "a".repeat(49)],
  ])("rejects %s", (_label, name) => {
    expect(() => assertValidIndexName(name)).toThrow(InvalidIndexNameError);
  });
});

describe("MastraVectorStore.ensureIndex", () => {
  it("creates a missing index with the cosine metric", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 8);
    expect(fake.indexes.get("docs")?.dimension).toBe(8);
  });

  it("does nothing when the index exists with the same dimension", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 8);
    await store.ensureIndex("docs", 8);
    expect(fake.calls.filter((c) => c === "createIndex")).toHaveLength(1);
  });

  it("rejects an existing index with a different dimension", async () => {
    const { store } = makeStore();
    await store.ensureIndex("docs", 8);
    await expect(store.ensureIndex("docs", 384)).rejects.toMatchObject({
      name: "IndexDimensionError",
      indexName: "docs",
      expected: 384,
      actual: 8,
    });
    await expect(store.ensureIndex("docs", 384)).rejects.toBeInstanceOf(IndexDimensionError);
  });

  it("rejects an invalid name before touching the backend", async () => {
    const { store, fake } = makeStore();
    await expect(store.ensureIndex("Bad-Name", 8)).rejects.toBeInstanceOf(InvalidIndexNameError);
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects a non-positive dimension", async () => {
    const { store } = makeStore();
    await expect(store.ensureIndex("docs", 0)).rejects.toThrow(RangeError);
  });
});

describe("MastraVectorStore.upsert", () => {
  it("is a no-op for an empty list", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 2);
    await store.upsert("docs", []);
    expect(fake.calls).not.toContain("upsert");
  });

  it("refuses duplicate ids within one call", async () => {
    const { store } = makeStore();
    await store.ensureIndex("docs", 2);
    const items = [
      { id: "a", vector: [1, 0], metadata: {} },
      { id: "a", vector: [0, 1], metadata: {} },
    ];
    await expect(store.upsert("docs", items)).rejects.toThrow(/unique/);
  });

  it("refuses empty ids", async () => {
    const { store } = makeStore();
    await store.ensureIndex("docs", 2);
    await expect(store.upsert("docs", [{ id: " ", vector: [1, 0], metadata: {} }])).rejects.toThrow(
      /non-empty/,
    );
  });
});

describe("MastraVectorStore.query", () => {
  it("returns matches best first with metadata", async () => {
    const { store } = makeStore();
    await store.ensureIndex("docs", 2);
    await store.upsert("docs", [
      { id: "far", vector: [0, 1], metadata: { sourceId: "s" } },
      { id: "near", vector: [1, 0], metadata: { sourceId: "s" } },
    ]);
    const matches = await store.query("docs", [1, 0], 2);
    expect(matches.map((m) => m.id)).toEqual(["near", "far"]);
    expect(matches[0]?.metadata).toEqual({ sourceId: "s" });
  });

  it("passes the metadata filter through and omits it when absent", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 2);
    await store.query("docs", [1, 0], 1, { sourceId: "s1" });
    await store.query("docs", [1, 0], 1);
    expect(fake.filters).toEqual([{ sourceId: "s1" }]);
  });

  it("rejects a topK that is not a positive integer", async () => {
    const { store } = makeStore();
    await store.ensureIndex("docs", 2);
    await expect(store.query("docs", [1, 0], 0)).rejects.toThrow(RangeError);
  });
});

describe("MastraVectorStore.deleteWhere", () => {
  it("refuses an empty filter so an index cannot be emptied by accident", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 2);
    await expect(store.deleteWhere("docs", {})).rejects.toThrow(/non-empty filter/);
    expect(fake.calls).not.toContain("deleteVectors");
  });

  it("deletes through the backend filter", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 2);
    await store.deleteWhere("docs", { sourceId: "s1" });
    expect(fake.filters).toEqual([{ sourceId: "s1" }]);
  });
});

describe("MastraVectorStore.deleteIndex", () => {
  it("is idempotent for a missing index", async () => {
    const { store, fake } = makeStore();
    await expect(store.deleteIndex("docs")).resolves.toBeUndefined();
    expect(fake.calls).not.toContain("deleteIndex");
  });

  it("drops an existing index", async () => {
    const { store, fake } = makeStore();
    await store.ensureIndex("docs", 2);
    await store.deleteIndex("docs");
    expect(fake.indexes.has("docs")).toBe(false);
  });
});

describe("MastraVectorStore lifecycle", () => {
  it("reports health through a catalogue read", async () => {
    const { store, fake } = makeStore();
    await store.health();
    expect(fake.calls).toEqual(["listIndexes"]);
  });

  it("releases connections once and refuses use after close", async () => {
    const { store, released } = makeStore();
    await store.close();
    await store.close();
    expect(released.count).toBe(1);
    await expect(store.health()).rejects.toThrow(/closed/);
    await expect(store.query("docs", [1], 1)).rejects.toThrow(/closed/);
  });
});
