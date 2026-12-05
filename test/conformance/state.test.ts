import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LibsqlStateStore } from "../../src/adapters/state/libsql.js";
import { PostgresStateStore } from "../../src/adapters/state/postgres.js";
import type { StateStore } from "../../src/core/ports.js";
import { StartupError } from "../../src/core/resilience.js";

/** Postgres image for tests; override with PG_TEST_IMAGE. */
const PG_IMAGE = process.env.PG_TEST_IMAGE ?? "pgvector/pgvector:pg17";

/** One storage backend under test. */
interface Backend {
  /** Label used in test names. */
  name: string;
  /** Runs once before the file's tests. */
  start(): Promise<void>;
  /** Runs once after the file's tests. */
  stop(): Promise<void>;
  /** Gives each test an empty database. */
  fresh(): Promise<void>;
  /** Opens a new store instance on the current empty database. */
  open(): Promise<StateStore>;
}

/** Returns a backend that stores state in a new temporary directory per test. */
function libsqlBackend(): Backend {
  let dir = "";
  return {
    name: "libsql",
    start: async () => undefined,
    stop: async () => undefined,
    fresh: async () => {
      if (dir !== "") {
        await rm(dir, { recursive: true, force: true });
      }
      dir = await mkdtemp(join(tmpdir(), "state-conformance-"));
    },
    open: async () => new LibsqlStateStore({ dataDir: dir }),
  };
}

/** Returns a backend that runs a pgvector container and gives each test its own database. */
function postgresBackend(): Backend {
  let container: StartedPostgreSqlContainer | undefined;
  let baseUrl = "";
  let currentUrl = "";
  return {
    name: "postgres",
    start: async () => {
      container = await new PostgreSqlContainer(PG_IMAGE).start();
      baseUrl = container.getConnectionUri();
    },
    stop: async () => {
      await container?.stop();
    },
    fresh: async () => {
      const admin = new Pool({ connectionString: baseUrl });
      const name = `s_${randomUUID().replaceAll("-", "")}`;
      try {
        await admin.query(`CREATE DATABASE "${name}"`);
      } finally {
        await admin.end();
      }
      const url = new URL(baseUrl);
      url.pathname = `/${name}`;
      currentUrl = url.toString();
    },
    open: async () => new PostgresStateStore({ connectionString: currentUrl }),
  };
}

/** Tables the migrations and the framework must create. */
const EXPECTED_TABLES = [
  "agent_schema_version",
  "rag_index_meta",
  "rag_documents",
  "idempotency_keys",
  "run_controls",
  "mastra_workflow_snapshot",
];

/**
 * Lists the rows of the version table as version and count pairs.
 *
 * @param store store to query
 * @returns one entry per recorded version
 */
async function versionRows(store: StateStore): Promise<{ version: number; n: number }[]> {
  const rows = await store.query<{ version: number | string; n: number | string }>(
    "SELECT version, COUNT(*) AS n FROM agent_schema_version GROUP BY version ORDER BY version",
  );
  return rows.map((row) => ({ version: Number(row.version), n: Number(row.n) }));
}

/** Pauses for `ms` milliseconds. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs the shared state-store conformance cases against one backend.
 *
 * @param backend the backend to exercise
 */
function runConformance(backend: Backend): void {
  describe(`state store conformance: ${backend.name}`, () => {
    beforeAll(() => backend.start());
    afterAll(() => backend.stop());
    beforeEach(() => backend.fresh());

    it("migrate creates every table and records versions 1 and 2", async () => {
      const store = await backend.open();
      try {
        await store.migrate();
        for (const table of EXPECTED_TABLES) {
          await expect(store.query(`SELECT 1 FROM ${table} LIMIT 0`)).resolves.toEqual([]);
        }
        expect(await versionRows(store)).toEqual([
          { version: 1, n: 1 },
          { version: 2, n: 1 },
        ]);
      } finally {
        await store.close();
      }
    });

    it("migrate twice is a no-op", async () => {
      const store = await backend.open();
      try {
        await store.migrate();
        await store.migrate();
        expect(await versionRows(store)).toEqual([
          { version: 1, n: 1 },
          { version: 2, n: 1 },
        ]);
      } finally {
        await store.close();
      }
    });

    it("two instances migrating concurrently apply each migration once", async () => {
      const first = await backend.open();
      const second = await backend.open();
      try {
        await Promise.all([first.migrate(), second.migrate()]);
        expect(await versionRows(first)).toEqual([
          { version: 1, n: 1 },
          { version: 2, n: 1 },
        ]);
      } finally {
        await first.close();
        await second.close();
      }
    });

    it("migrate rejects with StartupError mentioning 'newer' when the recorded version is 3", async () => {
      const store = await backend.open();
      try {
        await store.migrate();
        await store.query("INSERT INTO agent_schema_version (version, applied_at) VALUES (?, ?)", [
          3,
          new Date().toISOString(),
        ]);
        const attempt = store.migrate();
        await expect(attempt).rejects.toBeInstanceOf(StartupError);
        await expect(attempt).rejects.toThrow(/newer/);
      } finally {
        await store.close();
      }
    });

    it("query round-trips insert, select and update with ? parameters including null and integers", async () => {
      const store = await backend.open();
      try {
        await store.migrate();
        await store.query(
          "INSERT INTO rag_documents (source_id, uri, content_hash, status, attempts, last_error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          ["src", "file:///a.md", "hash1", "pending", 0, null, "2026-01-01T00:00:00.000Z"],
        );
        await store.query(
          "UPDATE rag_documents SET attempts = ?, status = ? WHERE source_id = ? AND uri = ?",
          [3, "quarantined", "src", "file:///a.md"],
        );
        const rows = await store.query<{
          attempts: number | string;
          status: string;
          last_error: string | null;
        }>(
          "SELECT attempts, status, last_error FROM rag_documents WHERE source_id = ? AND uri = ?",
          ["src", "file:///a.md"],
        );
        expect(rows).toHaveLength(1);
        expect(Number(rows[0]?.attempts)).toBe(3);
        expect(rows[0]?.status).toBe("quarantined");
        expect(rows[0]?.last_error).toBeNull();
      } finally {
        await store.close();
      }
    });

    it("withLock is mutually exclusive across two instances and the second waits", async () => {
      const first = await backend.open();
      const second = await backend.open();
      const events: string[] = [];
      try {
        await first.migrate();
        const holder = first.withLock("demo", async () => {
          events.push("first-in");
          await delay(300);
          events.push("first-out");
        });
        await delay(50);
        const waiter = second.withLock("demo", async () => {
          events.push("second-in");
        });
        await Promise.all([holder, waiter]);
        expect(events).toEqual(["first-in", "first-out", "second-in"]);
      } finally {
        await first.close();
        await second.close();
      }
    });

    it("withLock releases the lock when the work throws", async () => {
      const first = await backend.open();
      const second = await backend.open();
      try {
        await first.migrate();
        await expect(
          first.withLock("boom", async () => {
            throw new Error("work failed");
          }),
        ).rejects.toThrow("work failed");
        await expect(second.withLock("boom", async () => "acquired")).resolves.toBe("acquired");
      } finally {
        await first.close();
        await second.close();
      }
    });

    it("native() is a Mastra store whose workflow snapshot survives reopening the store", async () => {
      const runId = randomUUID();
      const workflowName = "conformance-flow";
      const snapshot = {
        runId,
        status: "success",
        value: {},
        context: {},
        activePaths: [],
        activeStepsPath: {},
        serializedStepGraph: [],
        suspendedPaths: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: Date.now(),
      };
      const writer = await backend.open();
      try {
        await writer.migrate();
        const storage = writer.native() as {
          getStore(name: "workflows"): Promise<
            | {
                persistWorkflowSnapshot(args: {
                  workflowName: string;
                  runId: string;
                  snapshot: unknown;
                }): Promise<void>;
              }
            | undefined
          >;
        };
        const workflows = await storage.getStore("workflows");
        await workflows?.persistWorkflowSnapshot({ workflowName, runId, snapshot });
      } finally {
        await writer.close();
      }

      const reader = await backend.open();
      try {
        const storage = reader.native() as {
          getStore(name: "workflows"): Promise<
            | {
                getWorkflowRunById(args: {
                  runId: string;
                  workflowName: string;
                }): Promise<{ snapshot: { status?: string } | string } | null>;
              }
            | undefined
          >;
        };
        const workflows = await storage.getStore("workflows");
        const run = await workflows?.getWorkflowRunById({ runId, workflowName });
        const snapshot =
          typeof run?.snapshot === "string" ? JSON.parse(run.snapshot) : run?.snapshot;
        expect(snapshot?.status).toBe("success");
      } finally {
        await reader.close();
      }
    });

    it("health resolves on a live store and rejects after close", async () => {
      const store = await backend.open();
      await store.migrate();
      await expect(store.health()).resolves.toBeUndefined();
      await store.close();
      await expect(store.health()).rejects.toThrow();
    });
  });
}

runConformance(libsqlBackend());
runConformance(postgresBackend());
