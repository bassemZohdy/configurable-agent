import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LibsqlStateStore } from "../../src/adapters/state/libsql.js";
import { IndexDimensionError, InvalidIndexNameError } from "../../src/adapters/vectors/common.js";
import { resolveVectorTarget } from "../../src/adapters/vectors/index.js";
import {
  EmbeddingMismatchError,
  GuardedVectorIndex,
  IndexMetaStore,
} from "../../src/adapters/vectors/index-meta.js";
import { LibSqlVectorStore } from "../../src/adapters/vectors/libsql.js";
import { PgVectorStore } from "../../src/adapters/vectors/pgvector.js";
import { ConfigSchema } from "../../src/config/schema.js";
import type { Embedder, SqlExecutor, VectorStore } from "../../src/core/ports.js";
import { libsqlSqlExecutor, pgSqlExecutor, RAG_INDEX_META_DDL } from "../helpers/sql-executors.js";

/** Vector length used by every conformance case. */
const DIM = 8;

/** Unit vector along axis `i`. */
function axis(i: number): number[] {
  return Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0));
}

/** Environment a backend supplies to the shared suite. */
interface Backend {
  /** Name shown in test titles. */
  label: string;
  /** Prepares the backend once for the suite (for example starts a container). */
  setup(): Promise<void>;
  /** Returns a new store; the caller closes it. */
  openStore(): VectorStore;
  /** SQL executor over the same database as the store, for `rag_index_meta`. */
  sql(): SqlExecutor;
  /** Releases resources created by setup. */
  teardown(): Promise<void>;
}

/**
 * Shared conformance suite run against every backend. Every case uses its own index
 * name, so cases do not depend on each other.
 *
 * @param backend the backend under test
 */
function vectorStoreSuite(backend: Backend): void {
  describe(`VectorStore conformance: ${backend.label}`, () => {
    let store: VectorStore;
    let counter = 0;
    /** Returns an index name no other case uses. */
    const fresh = (): string => `conf_${++counter}`;

    beforeAll(async () => {
      await backend.setup();
      store = backend.openStore();
      await backend.sql().query(RAG_INDEX_META_DDL);
    }, 180_000);

    afterAll(async () => {
      await store.close();
      await backend.teardown();
    });

    it("ensureIndex is idempotent", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.ensureIndex(name, DIM);
      expect(await store.listIndexes()).toContain(name);
      expect(await store.describeIndex(name)).toEqual({ dimension: DIM, count: 0 });
    });

    it("rejects an existing index with a different dimension", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await expect(store.ensureIndex(name, 16)).rejects.toBeInstanceOf(IndexDimensionError);
      expect((await store.describeIndex(name)).dimension).toBe(DIM);
    });

    it("rejects an invalid index name before reaching the backend", async () => {
      await expect(store.ensureIndex("Bad-Name", DIM)).rejects.toBeInstanceOf(
        InvalidIndexNameError,
      );
    });

    it("upserts items and returns the nearest first with metadata", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.upsert(name, [
        { id: "x", vector: axis(0), metadata: { label: "x" } },
        { id: "y", vector: axis(1), metadata: { label: "y" } },
        { id: "near", vector: [0.9, 0.1, 0, 0, 0, 0, 0, 0], metadata: { label: "near" } },
      ]);
      const matches = await store.query(name, axis(0), 3);
      expect(matches.map((m) => m.id)).toEqual(["x", "near", "y"]);
      expect(matches[0]?.score).toBeCloseTo(1, 5);
      expect(matches[0]?.metadata).toEqual({ label: "x" });
      expect(matches[1]?.score).toBeLessThan(matches[0]?.score ?? 0);
    });

    it("re-upserting an id replaces the item rather than adding one", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.upsert(name, [{ id: "a", vector: axis(0), metadata: { version: 1 } }]);
      await store.upsert(name, [{ id: "a", vector: axis(1), metadata: { version: 2 } }]);
      expect(await store.describeIndex(name)).toEqual({ dimension: DIM, count: 1 });
      const [match] = await store.query(name, axis(1), 1);
      expect(match?.id).toBe("a");
      expect(match?.metadata).toEqual({ version: 2 });
      expect(match?.score).toBeCloseTo(1, 5);
    });

    it("applies a metadata equality filter to queries", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.upsert(name, [
        { id: "s1", vector: axis(0), metadata: { sourceId: "s1" } },
        { id: "s2", vector: axis(0), metadata: { sourceId: "s2" } },
      ]);
      const matches = await store.query(name, axis(0), 5, { sourceId: "s2" });
      expect(matches.map((m) => m.id)).toEqual(["s2"]);
    });

    it("deleteWhere removes only the items that match", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.upsert(name, [
        { id: "a1", vector: axis(0), metadata: { sourceId: "a", uri: "u1" } },
        { id: "a2", vector: axis(1), metadata: { sourceId: "a", uri: "u2" } },
        { id: "b1", vector: axis(2), metadata: { sourceId: "b", uri: "u1" } },
      ]);
      await store.deleteWhere(name, { sourceId: "a", uri: "u1" });
      const remaining = await store.query(name, axis(0), 10);
      expect(remaining.map((m) => m.id).sort()).toEqual(["a2", "b1"]);
      expect((await store.describeIndex(name)).count).toBe(2);
    });

    it("describeIndex reports dimension and count", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.upsert(name, [
        { id: "p", vector: axis(0), metadata: {} },
        { id: "q", vector: axis(1), metadata: {} },
      ]);
      expect(await store.describeIndex(name)).toEqual({ dimension: DIM, count: 2 });
    });

    it("listIndexes includes created indexes", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      const names = await store.listIndexes();
      expect(names).toContain(name);
    });

    it("deleteIndex removes the index and is a no-op when repeated", async () => {
      const name = fresh();
      await store.ensureIndex(name, DIM);
      await store.deleteIndex(name);
      expect(await store.listIndexes()).not.toContain(name);
      await expect(store.deleteIndex(name)).resolves.toBeUndefined();
    });

    it("health resolves on a reachable store", async () => {
      await expect(store.health()).resolves.toBeUndefined();
    });

    it("refuses every operation after close, and close is idempotent", async () => {
      const closing = backend.openStore();
      await closing.close();
      await expect(closing.health()).rejects.toThrow(/closed/);
      await expect(closing.ensureIndex(fresh(), DIM)).rejects.toThrow(/closed/);
      await expect(closing.query(fresh(), axis(0), 1)).rejects.toThrow(/closed/);
      await expect(closing.close()).resolves.toBeUndefined();
    });

    it("GuardedVectorIndex refuses a mismatched model, then recovers after reindexReset", async () => {
      const meta = new IndexMetaStore(backend.sql());
      const name = fresh();
      const first = new GuardedVectorIndex(name, {
        store,
        meta,
        embedder: lookupEmbedder("model-a"),
      });
      expect((await first.init()).compatible).toBe(true);
      await first.upsertChunks([
        { id: "alpha", text: "alpha", metadata: { uri: "doc-a" } },
        { id: "beta", text: "beta", metadata: { uri: "doc-b" } },
      ]);
      const [best] = await first.query("alpha", 1);
      expect(best?.id).toBe("alpha");

      const changed = new GuardedVectorIndex(name, {
        store,
        meta,
        embedder: lookupEmbedder("model-b"),
      });
      const result = await changed.init();
      expect(result).toMatchObject({
        compatible: false,
        indexModel: "model-a",
        activeModel: "model-b",
      });
      await expect(changed.query("alpha", 1)).rejects.toBeInstanceOf(EmbeddingMismatchError);
      await expect(
        changed.upsertChunks([{ id: "gamma", text: "gamma", metadata: {} }]),
      ).rejects.toBeInstanceOf(EmbeddingMismatchError);
      expect(await meta.get(name)).toEqual({ embeddingModelId: "model-a", dimension: DIM });

      await changed.reindexReset();
      expect(await meta.get(name)).toEqual({ embeddingModelId: "model-b", dimension: DIM });
      expect((await changed.status()).count).toBe(0);
      await changed.upsertChunks([{ id: "alpha", text: "alpha", metadata: { uri: "doc-a" } }]);
      const [after] = await changed.query("alpha", 1);
      expect(after?.id).toBe("alpha");
    });
  });
}

/**
 * Embedder with a fixed table of texts. "alpha" and "beta" map to different axes, so
 * the nearest neighbour of "alpha" is always "alpha" itself.
 *
 * @param modelId model id to report
 * @returns an embedder of dimension {@link DIM}
 */
function lookupEmbedder(modelId: string): Embedder {
  const table: Record<string, number[]> = {
    alpha: axis(0),
    beta: axis(1),
    gamma: axis(2),
  };
  return {
    id: "lookup",
    modelId,
    dimension: async () => DIM,
    embed: async (texts) => texts.map((text) => table[text] ?? axis(7)),
    health: async () => undefined,
  };
}

const tmpDirs: string[] = [];

/** libSQL backend over a temporary file. */
const libsqlBackend = (() => {
  let dir = "";
  let url = "";
  let sqlClient: ReturnType<typeof createClient> | undefined;
  const backend: Backend = {
    label: "libSQL (file)",
    async setup() {
      dir = mkdtempSync(join(tmpdir(), "vectors-conf-"));
      tmpDirs.push(dir);
      url = `file:${join(dir, "vectors.db")}`;
      sqlClient = createClient({ url });
    },
    openStore: () => new LibSqlVectorStore({ url }),
    sql() {
      if (sqlClient === undefined) throw new Error("libSQL backend not set up");
      return libsqlSqlExecutor(sqlClient);
    },
    async teardown() {
      sqlClient?.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return backend;
})();

/** Postgres backend using a pgvector container, started once for the suite. */
const pgBackend = (() => {
  let container: StartedPostgreSqlContainer | undefined;
  let pool: pg.Pool | undefined;
  let connectionString = "";
  const backend: Backend = {
    label: "pgvector (container)",
    async setup() {
      container ??= await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
      connectionString = container.getConnectionUri();
      pool = new pg.Pool({ connectionString });
    },
    openStore: () => new PgVectorStore({ connectionString }),
    sql() {
      if (pool === undefined) throw new Error("pgvector backend not set up");
      return pgSqlExecutor(pool);
    },
    async teardown() {
      await pool?.end();
      pool = undefined;
    },
  };
  afterAll(async () => {
    await container?.stop();
    container = undefined;
  });
  return backend;
})();

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

vectorStoreSuite(libsqlBackend);
vectorStoreSuite(pgBackend);

describe("GuardedVectorIndex with the state store as its SQL executor", () => {
  it("keeps rag_index_meta in the migrated state database and guards a separate vector file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vectors-guard-"));
    tmpDirs.push(dir);
    const state = new LibsqlStateStore({ dataDir: dir });
    await state.migrate();
    const target = resolveVectorTarget(
      ConfigSchema.parse({ auth: { disabled: true }, state: { dataDir: dir } }),
    );
    const vectors = new LibSqlVectorStore({ url: target.url });
    try {
      const tables = await state.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rag_index_meta'",
      );
      expect(tables).toHaveLength(1);
      const meta = new IndexMetaStore(state);
      const guarded = new GuardedVectorIndex("state_guarded", {
        store: vectors,
        meta,
        embedder: lookupEmbedder("model-a"),
      });
      expect((await guarded.init()).compatible).toBe(true);
      await guarded.upsertChunks([{ id: "alpha", text: "alpha", metadata: { uri: "doc-a" } }]);
      const [best] = await guarded.query("alpha", 1);
      expect(best?.id).toBe("alpha");
      expect(await meta.get("state_guarded")).toEqual({
        embeddingModelId: "model-a",
        dimension: DIM,
      });
    } finally {
      await vectors.close();
      await state.close();
    }
  }, 120_000);
});
