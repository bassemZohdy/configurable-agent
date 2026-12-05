import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdempotencyStore, makeIdempotencyKey } from "../../../src/adapters/state/idempotency.js";
import { openTempState, type TempState } from "./helpers.js";

let temp: TempState;
let store: IdempotencyStore;

beforeEach(async () => {
  temp = await openTempState("idem-");
  store = new IdempotencyStore(temp.state);
});

afterEach(async () => {
  await temp.dispose();
});

describe("IdempotencyStore.execute", () => {
  it("calls fn once, stores the JSON result, and replays it without calling fn again", async () => {
    const fn = vi.fn(async () => ({ id: 7, ok: true }));
    const first = await store.execute("k1", { runId: "r1", tool: "charge" }, fn);
    expect(first).toEqual({ value: { id: 7, ok: true }, replayed: false });

    const replay = vi.fn(async () => ({ id: 99 }));
    const second = await store.execute("k1", { runId: "r1", tool: "charge" }, replay);
    expect(second).toEqual({ value: { id: 7, ok: true }, replayed: true });
    expect(replay).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not store a failed call, rethrows the error, and lets the next attempt call fn", async () => {
    await expect(
      store.execute("k2", { runId: "r1", tool: "send" }, async () => {
        throw new Error("upstream 503");
      }),
    ).rejects.toThrow("upstream 503");

    const rows = await temp.state.query<{ status: string }>(
      "SELECT status FROM idempotency_keys WHERE key = ?",
      ["k2"],
    );
    expect(rows).toEqual([]);

    const retry = vi.fn(async () => "sent");
    const result = await store.execute("k2", { runId: "r1", tool: "send" }, retry);
    expect(result).toEqual({ value: "sent", replayed: false });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("treats a started row left by a crash as not done, so the call is made again", async () => {
    await temp.state.query(
      "INSERT INTO idempotency_keys (key, run_id, tool, status, result, created_at, updated_at) VALUES (?, ?, ?, 'started', NULL, ?, ?)",
      ["k3", "r1", "charge", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"],
    );
    const fn = vi.fn(async () => 42);
    const result = await store.execute("k3", { runId: "r1", tool: "charge" }, fn);
    expect(result).toEqual({ value: 42, replayed: false });
    expect(fn).toHaveBeenCalledTimes(1);
    const rows = await temp.state.query<{ status: string; result: string }>(
      "SELECT status, result FROM idempotency_keys WHERE key = ?",
      ["k3"],
    );
    expect(rows).toEqual([{ status: "done", result: "42" }]);
  });

  it("stores null for a call that returns undefined", async () => {
    const first = await store.execute("k4", { runId: "r1", tool: "noop" }, async () => undefined);
    expect(first).toEqual({ value: undefined, replayed: false });
    const second = await store.execute("k4", { runId: "r1", tool: "noop" }, async () => 1);
    expect(second).toEqual({ value: null, replayed: true });
  });
});

describe("makeIdempotencyKey", () => {
  const base = {
    runId: "run-1",
    stepId: "respond",
    tool: "charge",
    args: { b: 2, a: 1 },
    occurrence: 0,
  };

  it("is deterministic and independent of argument key order", () => {
    const reordered = { ...base, args: { a: 1, b: 2 } };
    expect(makeIdempotencyKey(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(makeIdempotencyKey(reordered)).toBe(makeIdempotencyKey(base));
  });

  it("changes with each field that identifies the call", () => {
    const key = makeIdempotencyKey(base);
    expect(makeIdempotencyKey({ ...base, runId: "run-2" })).not.toBe(key);
    expect(makeIdempotencyKey({ ...base, stepId: "other" })).not.toBe(key);
    expect(makeIdempotencyKey({ ...base, tool: "refund" })).not.toBe(key);
    expect(makeIdempotencyKey({ ...base, args: { a: 1, b: 3 } })).not.toBe(key);
    expect(makeIdempotencyKey({ ...base, occurrence: 1 })).not.toBe(key);
  });

  it("canonicalises nested objects and arrays", () => {
    const one = makeIdempotencyKey({ ...base, args: { x: { q: 1, p: [{ z: 1, y: 2 }] } } });
    const two = makeIdempotencyKey({ ...base, args: { x: { p: [{ y: 2, z: 1 }], q: 1 } } });
    expect(one).toBe(two);
  });
});

describe("IdempotencyStore.purgeRun", () => {
  it("removes the keys of one run and keeps the others", async () => {
    await store.execute("a", { runId: "r1", tool: "t" }, async () => 1);
    await store.execute("b", { runId: "r2", tool: "t" }, async () => 2);
    await store.purgeRun("r1");
    const keys = await temp.state.query<{ key: string }>("SELECT key FROM idempotency_keys");
    expect(keys.map((k) => k.key)).toEqual(["b"]);
  });
});
