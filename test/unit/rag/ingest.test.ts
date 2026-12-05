import { afterEach, describe, expect, it } from "vitest";
import { IngestJob, type IngestOptions } from "../../../src/adapters/rag/ingest.js";
import type { RagSource } from "../../../src/core/ports.js";
import { StatusRegistry } from "../../../src/core/status.js";
import {
  createSqlite,
  FakeIndex,
  MemorySource,
  RecordingLogger,
  type SqliteHandle,
  waitFor,
} from "./helpers.js";

interface Harness {
  job: IngestJob;
  index: FakeIndex;
  status: StatusRegistry;
  logger: RecordingLogger;
  sqlite: SqliteHandle;
  config: {
    sources: RagSource[];
    clock: number;
    settings: { intervalMs: number; maxAttempts: number; retryBaseDelayMs: number };
  };
}

function harness(sources: RagSource[], overrides: Partial<IngestOptions> = {}): Harness {
  const sqlite = createSqlite();
  const index = new FakeIndex();
  const status = new StatusRegistry();
  const logger = new RecordingLogger();
  const config = {
    sources,
    clock: 0,
    settings: { intervalMs: 1000, maxAttempts: 3, retryBaseDelayMs: 100 },
  };
  const job = new IngestJob({
    db: sqlite.sql,
    index,
    sources: () => config.sources,
    chunking: () => ({ size: 50, overlap: 10 }),
    settings: () => ({ ...config.settings }),
    status,
    logger,
    now: () => config.clock,
    ...overrides,
  });
  return { job, index, status, logger, sqlite, config };
}

function rowCount(h: Harness, sourceId: string, uri?: string): number {
  const sql =
    uri === undefined
      ? "SELECT COUNT(*) AS n FROM rag_documents WHERE source_id = ?"
      : "SELECT COUNT(*) AS n FROM rag_documents WHERE source_id = ? AND uri = ?";
  const params = uri === undefined ? [sourceId] : [sourceId, uri];
  const row = h.sqlite.db.prepare(sql).get(...params) as { n: number };
  return Number(row.n);
}

describe("IngestJob", () => {
  let job: IngestJob | undefined;

  afterEach(async () => {
    await job?.stop();
    job = undefined;
  });

  function docs(): MemorySource {
    return new MemorySource(
      "docs",
      new Map([
        ["a.md", "alpha text"],
        ["b.md", "beta text"],
      ]),
    );
  }

  describe("runOnce", () => {
    it("indexes every document on the first run", async () => {
      const h = harness([docs()]);
      const report = await h.job.runOnce();
      expect(report).toEqual({
        scanned: 2,
        indexed: 2,
        unchanged: 0,
        failed: 0,
        quarantined: 0,
        removed: 0,
      });
      expect(h.index.chunkTexts("docs", "a.md")).toEqual(["alpha text"]);
      expect(await h.job.stats()).toEqual({ indexed: 2, pending: 0, quarantined: 0 });
    });

    it("leaves unchanged documents alone on the second run", async () => {
      const h = harness([docs()]);
      await h.job.runOnce();
      const callsBefore = h.index.calls.length;
      const report = await h.job.runOnce();
      expect(report).toMatchObject({ scanned: 2, indexed: 0, unchanged: 2, failed: 0 });
      expect(h.index.calls.length).toBe(callsBefore);
    });

    it("re-indexes a modified document, deleting its old chunks first", async () => {
      const source = docs();
      const h = harness([source]);
      await h.job.runOnce();
      source.docs.set("a.md", "alpha changed");
      const callsBefore = h.index.calls.length;
      const report = await h.job.runOnce();
      expect(report).toMatchObject({ indexed: 1, unchanged: 1 });
      expect(h.index.calls.slice(callsBefore)).toEqual(["delete:docs:a.md", "upsert:docs:a.md"]);
      expect(h.index.chunkTexts("docs", "a.md")).toEqual(["alpha changed"]);
    });

    it("removes a deleted document from the index and the table", async () => {
      const source = docs();
      const h = harness([source]);
      await h.job.runOnce();
      source.docs.delete("b.md");
      const report = await h.job.runOnce();
      expect(report.removed).toBe(1);
      expect(h.index.chunkTexts("docs", "b.md")).toEqual([]);
      expect(rowCount(h, "docs", "b.md")).toBe(0);
      expect(await h.job.stats()).toEqual({ indexed: 1, pending: 0, quarantined: 0 });
    });

    it("retries a failing document with exponential backoff, then quarantines it", async () => {
      const source = docs();
      source.failLoad.add("b.md");
      const h = harness([source]);

      h.config.clock = 0;
      expect(await h.job.runOnce()).toMatchObject({ indexed: 1, failed: 1, quarantined: 0 });

      h.config.clock = 50; // before next_attempt_at = 100
      expect(await h.job.runOnce()).toMatchObject({ failed: 0 });
      expect(source.loadCount("b.md")).toBe(1);

      h.config.clock = 100; // attempt 2; next_attempt_at = 100 + 200
      expect(await h.job.runOnce()).toMatchObject({ failed: 1, quarantined: 0 });

      h.config.clock = 299;
      expect(await h.job.runOnce()).toMatchObject({ failed: 0 });

      h.config.clock = 300; // attempt 3 reaches maxAttempts
      expect(await h.job.runOnce()).toMatchObject({ failed: 1, quarantined: 1 });
      expect(source.loadCount("b.md")).toBe(3);

      expect(await h.job.quarantined()).toEqual([
        {
          sourceId: "docs",
          uri: "b.md",
          attempts: 3,
          lastError: "cannot read b.md",
          updatedAt: new Date(300).toISOString(),
        },
      ]);

      h.config.clock = 100_000;
      await h.job.runOnce();
      expect(source.loadCount("b.md")).toBe(3);
    });

    it("keeps one failing document from blocking the others", async () => {
      const source = new MemorySource(
        "docs",
        new Map([
          ["a.md", "a"],
          ["b.md", "b"],
          ["c.md", "c"],
        ]),
      );
      source.failLoad.add("b.md");
      const h = harness([source]);
      expect(await h.job.runOnce()).toMatchObject({ scanned: 3, indexed: 2, failed: 1 });
      expect(h.index.chunkTexts("docs", "c.md")).toEqual(["c"]);
    });

    it("records an index write failure for one document and continues", async () => {
      const source = new MemorySource(
        "docs",
        new Map([
          ["a.md", "a"],
          ["b.md", "b"],
        ]),
      );
      const h = harness([source]);
      h.index.failUpsertFor.add("a.md");
      expect(await h.job.runOnce()).toMatchObject({ indexed: 1, failed: 1 });
      expect(await h.job.quarantined()).toEqual([]);
      const pending = h.sqlite.db
        .prepare("SELECT status, last_error FROM rag_documents WHERE uri = 'a.md'")
        .get() as { status: string; last_error: string };
      expect(pending).toEqual({ status: "pending", last_error: "index unavailable" });
    });

    it("re-ingests everything with force, keeping chunk ids stable", async () => {
      const h = harness([docs()]);
      await h.job.runOnce();
      const idsBefore = h.index.chunkIds("docs", "a.md");
      const report = await h.job.runOnce({ force: true });
      expect(report).toMatchObject({ indexed: 2, unchanged: 0 });
      expect(h.index.chunkIds("docs", "a.md")).toEqual(idsBefore);
      expect(idsBefore).toHaveLength(1);
    });

    it("skips the whole cycle and degrades status when the index is incompatible", async () => {
      const h = harness([docs()]);
      h.index.incompatible = "embedding model mismatch: index built with model-a";
      const report = await h.job.runOnce();
      expect(report).toMatchObject({ scanned: 0, indexed: 0, skippedReason: h.index.incompatible });
      expect(h.index.calls).toEqual([]);
      expect(rowCount(h, "docs")).toBe(0);
      expect(h.status.get("rag-sources")).toMatchObject({
        state: "degraded",
        reasons: [h.index.incompatible],
        active: "none",
      });

      h.index.incompatible = undefined;
      expect(await h.job.runOnce()).toMatchObject({ indexed: 2 });
      expect(h.status.get("rag-sources")?.state).toBe("ok");
    });

    it("removes documents of a source that was removed from configuration", async () => {
      const docsSource = docs();
      const other = new MemorySource("other", new Map([["x.md", "x"]]));
      const h = harness([docsSource, other]);
      await h.job.runOnce();
      h.config.sources = [docsSource];
      const report = await h.job.runOnce();
      expect(report.removed).toBe(1);
      expect(h.index.chunkTexts("other", "x.md")).toEqual([]);
      expect(rowCount(h, "other")).toBe(0);
      expect(rowCount(h, "docs")).toBe(2);
    });

    it("keeps the documents of a source whose listing failed and reports it", async () => {
      const healthy = docs();
      const flaky = new MemorySource("other", new Map([["x.md", "x"]]));
      const h = harness([healthy, flaky]);
      await h.job.runOnce();
      flaky.listError = new Error("unreachable");
      const report = await h.job.runOnce();
      expect(report.removed).toBe(0);
      expect(rowCount(h, "other", "x.md")).toBe(1);
      expect(h.status.get("rag-sources")).toMatchObject({
        state: "degraded",
        reasons: ['source "other" failed to list: unreachable'],
      });
    });

    it("re-reads sources, chunking and settings on every cycle", async () => {
      let sourceReads = 0;
      let chunkReads = 0;
      let settingReads = 0;
      const first = docs();
      const extra = new MemorySource("extra", new Map([["e.md", "e"]]));
      let current: RagSource[] = [first];
      const job = new IngestJob({
        db: createSqlite().sql,
        index: new FakeIndex(),
        sources: () => {
          sourceReads++;
          return current;
        },
        chunking: () => {
          chunkReads++;
          return { size: 50, overlap: 10 };
        },
        settings: () => {
          settingReads++;
          return { intervalMs: 1000, maxAttempts: 3, retryBaseDelayMs: 100 };
        },
        status: new StatusRegistry(),
        logger: new RecordingLogger(),
      });
      await job.runOnce();
      current = [first, extra];
      expect(await job.runOnce()).toMatchObject({ indexed: 1, unchanged: 2 });
      expect(sourceReads).toBe(2);
      expect(chunkReads).toBe(2);
      expect(settingReads).toBe(2);
    });

    it("publishes ok status with counts and the active source summary", async () => {
      const h = harness([docs()]);
      await h.job.runOnce();
      expect(h.status.get("rag-sources")).toEqual({
        desired: "folder(1)",
        active: "folder(1)",
        state: "ok",
        reasons: [],
        details: {
          indexed: 2,
          pending: 0,
          quarantined: 0,
          lastRunAt: new Date(0).toISOString(),
        },
      });
    });

    it("reports quarantined documents as a degraded reason", async () => {
      const source = docs();
      source.failLoad.add("b.md");
      const h = harness([source], {
        settings: () => ({ intervalMs: 1000, maxAttempts: 1, retryBaseDelayMs: 0 }),
      });
      await h.job.runOnce();
      expect(h.status.get("rag-sources")).toMatchObject({
        state: "degraded",
        reasons: ["1 document(s) quarantined"],
      });
    });

    it("skips the cycle without touching anything when the leader yields no result", async () => {
      const h = harness([docs()], { leader: async () => undefined });
      const report = await h.job.runOnce();
      expect(report).toMatchObject({ scanned: 0, skippedReason: "not leader" });
      expect(h.index.calls).toEqual([]);
    });

    it("runs the cycle inside the leader when it is leader", async () => {
      let wrapped = 0;
      const h = harness([docs()], {
        leader: async <T>(fn: () => Promise<T>) => {
          wrapped++;
          return fn();
        },
      });
      expect(await h.job.runOnce()).toMatchObject({ indexed: 2 });
      expect(wrapped).toBe(1);
    });
  });

  describe("release", () => {
    it("moves a quarantined document back to pending and it is indexed next cycle", async () => {
      const source = docs();
      source.failLoad.add("b.md");
      const h = harness([source], {
        settings: () => ({ intervalMs: 1000, maxAttempts: 1, retryBaseDelayMs: 0 }),
      });
      job = h.job;
      await h.job.runOnce();
      expect(await h.job.quarantined()).toHaveLength(1);

      source.failLoad.delete("b.md");
      expect(await h.job.release("docs", "b.md")).toBe(true);
      expect(await h.job.quarantined()).toEqual([]);
      expect(await h.job.release("docs", "b.md")).toBe(false);
      expect(await h.job.release("docs", "missing.md")).toBe(false);

      expect(await h.job.runOnce()).toMatchObject({ indexed: 1 });
      expect(await h.job.stats()).toEqual({ indexed: 2, pending: 0, quarantined: 0 });
    });
  });

  describe("stats", () => {
    it("counts documents by status", async () => {
      const source = docs();
      const h = harness([source]);
      expect(await h.job.stats()).toEqual({ indexed: 0, pending: 0, quarantined: 0 });
      await h.job.runOnce();
      expect(await h.job.stats()).toEqual({ indexed: 2, pending: 0, quarantined: 0 });
    });
  });

  describe("start and stop", () => {
    it("loops without overlapping cycles and stops cleanly", async () => {
      const source = docs();
      source.listDelayMs = 3;
      const h = harness([source]);
      h.config.settings.intervalMs = 2;
      job = h.job;
      h.job.start();
      await waitFor(() => source.listCalls >= 3);
      await h.job.stop();
      const listedAtStop = source.listCalls;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(source.listCalls).toBe(listedAtStop);
      expect(source.maxActive).toBe(1);
    });

    it("stop resolves when the job was never started", async () => {
      const h = harness([docs()]);
      await expect(h.job.stop()).resolves.toBeUndefined();
    });
  });
});
