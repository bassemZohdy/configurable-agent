import { describe, expect, it } from "vitest";
import {
  MIGRATIONS,
  type Migration,
  runMigrations,
  SCHEMA_VERSION,
} from "../../../src/adapters/state/migrations.js";
import type { SqlExecutor, SqlValue, StateStore } from "../../../src/core/ports.js";
import { StartupError } from "../../../src/core/resilience.js";

/** Records every statement and simulates the version table with a fixed max version. */
class FakeStore implements StateStore {
  readonly kind = "libsql" as const;
  readonly statements: string[] = [];
  readonly inserted: number[] = [];
  readonly events: string[] = [];
  locks: string[] = [];

  constructor(private readonly recordedVersion: number | null) {}

  async query<T = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    this.statements.push(sql);
    if (sql.startsWith("SELECT MAX(version)")) {
      return [{ v: this.recordedVersion }] as unknown as T[];
    }
    if (sql.startsWith("INSERT INTO agent_schema_version")) {
      this.inserted.push(Number(params[0]));
    }
    return [];
  }

  async migrate(): Promise<void> {
    throw new Error("not used");
  }
  async health(): Promise<void> {}
  async close(): Promise<void> {}
  async withLock<T>(name: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    this.locks.push(name);
    try {
      return await fn(this);
    } finally {
      this.locks.push(`release:${name}`);
    }
  }
  native(): unknown {
    return undefined;
  }
}

describe("runMigrations", () => {
  it("keeps SCHEMA_VERSION equal to the newest shipped migration", () => {
    expect(SCHEMA_VERSION).toBe(2);
    expect(Math.max(...MIGRATIONS.map((m) => m.version))).toBe(SCHEMA_VERSION);
  });

  it("creates the three state tables and the version table on a fresh database", async () => {
    const store = new FakeStore(null);
    await runMigrations(store);
    const sql = store.statements.join("\n");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS agent_schema_version");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS rag_index_meta");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS rag_documents");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS idempotency_keys");
    expect(store.inserted).toEqual([1, 2]);
  });

  it("ships the run controls migration as version 2", () => {
    const sql = MIGRATIONS.find((m) => m.version === 2)?.up.libsql.join("\n") ?? "";
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS run_controls");
    expect(sql).toContain("input TEXT");
  });

  it("takes the migrate lock and releases it", async () => {
    const store = new FakeStore(null);
    await runMigrations(store);
    expect(store.locks).toEqual(["migrate", "release:migrate"]);
  });

  it("applies nothing when the recorded version is current", async () => {
    const store = new FakeStore(2);
    await runMigrations(store);
    expect(store.inserted).toEqual([]);
    expect(
      store.statements.some((s) => s.startsWith("CREATE TABLE IF NOT EXISTS rag_documents")),
    ).toBe(false);
  });

  it("rejects with StartupError naming a newer schema and skips framework init", async () => {
    const store = new FakeStore(3);
    let initialised = false;
    const attempt = runMigrations(store, {
      frameworkInit: async () => {
        initialised = true;
      },
    });
    await expect(attempt).rejects.toBeInstanceOf(StartupError);
    await expect(attempt).rejects.toThrow(/newer/);
    expect(initialised).toBe(false);
    expect(store.inserted).toEqual([]);
  });

  it("runs framework init before applying pending migrations", async () => {
    const store = new FakeStore(null);
    const order: string[] = [];
    const originalQuery = store.query.bind(store);
    store.query = async (sql, params) => {
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS rag_documents")) {
        order.push("migration");
      }
      return originalQuery(sql, params);
    };
    await runMigrations(store, {
      frameworkInit: async () => {
        order.push("init");
      },
    });
    expect(order).toEqual(["init", "migration"]);
  });

  it("applies pending migrations in version order and records each", async () => {
    const store = new FakeStore(2);
    const extra: Migration[] = [
      { version: 3, name: "c", up: { libsql: ["SELECT 3"], postgres: ["SELECT 3"] } },
      { version: 2, name: "b", up: { libsql: ["SELECT 2"], postgres: ["SELECT 2"] } },
      { version: 1, name: "a", up: { libsql: ["SELECT 1"], postgres: ["SELECT 1"] } },
    ];
    await runMigrations(store, { codeVersion: 3, migrations: extra });
    expect(store.inserted).toEqual([3]);
    const order = store.statements.filter((s) => s.startsWith("SELECT ") && !s.includes("MAX"));
    expect(order).toEqual(["SELECT 3"]);
  });

  it("uses the postgres statements for a postgres store", async () => {
    const store = new FakeStore(null);
    (store as { kind: string }).kind = "postgres";
    const migrations: Migration[] = [
      { version: 1, name: "a", up: { libsql: ["LIBSQL ONLY"], postgres: ["PG ONLY"] } },
    ];
    await runMigrations(store, { migrations });
    expect(store.statements).toContain("PG ONLY");
    expect(store.statements).not.toContain("LIBSQL ONLY");
  });

  it("rejects duplicate migration versions", async () => {
    const store = new FakeStore(null);
    const dup: Migration[] = [
      { version: 1, name: "a", up: { libsql: [], postgres: [] } },
      { version: 1, name: "b", up: { libsql: [], postgres: [] } },
    ];
    await expect(runMigrations(store, { migrations: dup })).rejects.toThrow(RangeError);
  });
});
