import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@libsql/client";
import { Mastra } from "@mastra/core/mastra";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import type { LibSQLStore } from "@mastra/libsql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { LibsqlStateStore } from "../../../src/adapters/state/libsql.js";

let dir: string;
let store: LibsqlStateStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "busy-"));
  store = new LibsqlStateStore({ dataDir: dir });
  await store.migrate();
});

afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A three-step workflow whose steps each take a moment, so runs overlap in storage. */
function slowWorkflow() {
  const step = (id: string) =>
    createStep({
      id,
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ n: z.number() }),
      execute: async ({ inputData }) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { n: inputData.n + 1 };
      },
    });
  return createWorkflow({
    id: "busy-wf",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
  })
    .then(step("a"))
    .then(step("b"))
    .then(step("c"))
    .commit();
}

describe("libSQL store under concurrency", () => {
  it("waits for a write transaction held by another connection instead of failing with SQLITE_BUSY", async () => {
    // The store's own client, so the held transaction is one the store's queries must queue behind.
    const client = (store as unknown as { client: Client }).client;
    const tx = await client.transaction("write");
    await tx.execute(
      "INSERT INTO idempotency_keys (key, status, created_at, updated_at) VALUES ('held', 'done', 'x', 'x')",
    );
    const waiting = store.query(
      "INSERT INTO idempotency_keys (key, status, created_at, updated_at) VALUES ('waiter', 'done', 'x', 'x')",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await tx.commit();
    tx.close();
    await expect(waiting).resolves.toEqual([]);
  }, 30_000);

  it("runs concurrent state writes and workflow snapshot writes without SQLITE_BUSY", async () => {
    const workflow = slowWorkflow();
    new Mastra({
      workflows: { "busy-wf": workflow },
      storage: store.native() as LibSQLStore,
      logger: false,
    });
    const writes = Array.from({ length: 300 }, (_, i) =>
      store.query(
        "INSERT INTO idempotency_keys (key, status, created_at, updated_at) VALUES (?, 'done', ?, ?)",
        [`k-${i}`, new Date().toISOString(), new Date().toISOString()],
      ),
    );
    const locks = Array.from({ length: 40 }, (_, i) =>
      store.withLock(`lock-${i % 4}`, async (tx) => tx.query("SELECT 1")),
    );
    const runs = Array.from({ length: 8 }, async (_, i) => {
      const run = await workflow.createRun({ runId: `busy-${i}` });
      return run.start({ inputData: { n: i } });
    });
    const inFlight = await Promise.all(runs);
    const rapid = Array.from({ length: 200 }, (_, i) =>
      store.query(
        "INSERT INTO run_controls (run_id, pause_requested, cancel_requested, updated_at) VALUES (?, 0, 0, ?) ON CONFLICT (run_id) DO NOTHING RETURNING run_id",
        [`rc-${i}`, new Date().toISOString()],
      ),
    );
    const results = await Promise.all([...writes, ...locks, ...rapid, ...inFlight]);
    expect(results).toHaveLength(548);
    const rows = await store.query<{ n: number }>("SELECT COUNT(*) AS n FROM idempotency_keys");
    expect(Number(rows[0]?.n)).toBe(300);
    expect(results.length).toBe(548);
  }, 60_000);
});
