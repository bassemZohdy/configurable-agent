import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createStateStore } from "../../src/adapters/state/index.js";
import type { PostgresStateStore } from "../../src/adapters/state/postgres.js";
import { ConfigSchema } from "../../src/config/schema.js";
import type { Logger } from "../../src/core/ports.js";
import { StartupError } from "../../src/core/resilience.js";
import { StatusRegistry } from "../../src/core/status.js";

/** Postgres image for tests; override with PG_TEST_IMAGE. */
const PG_IMAGE = process.env.PG_TEST_IMAGE ?? "pgvector/pgvector:pg17";

/**
 * Runs a docker CLI command against the test container.
 *
 * @param args docker subcommand and arguments
 * @returns a promise that resolves when the command exits successfully
 */
function docker(...args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, (err) => (err ? reject(err) : resolve()));
  });
}

/** Logger that records messages so tests can count transitions. */
function recordingLogger(): Logger & { messages: string[] } {
  const messages: string[] = [];
  const logger: Logger & { messages: string[] } = {
    messages,
    debug: () => undefined,
    info: (msg) => {
      messages.push(`info:${msg}`);
    },
    warn: (msg) => {
      messages.push(`warn:${msg}`);
    },
    error: (msg) => {
      messages.push(`error:${msg}`);
    },
    child: () => logger,
    setLevel: () => undefined,
  };
  return logger;
}

describe("postgres outage", () => {
  let container: StartedPostgreSqlContainer;
  let dataDir: string;
  let store: PostgresStateStore | undefined;
  const status = new StatusRegistry();

  beforeAll(async () => {
    container = await new PostgreSqlContainer(PG_IMAGE).start();
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
  });

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "outage-"));
    status.set("state", { desired: "postgres", active: "postgres", state: "ok", reasons: [] });
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    await rm(dataDir, { recursive: true, force: true });
  });

  it("reports unavailable while down, never creates a SQLite file, and recovers on restart", async () => {
    const config = ConfigSchema.parse({
      auth: { disabled: true },
      state: { databaseUrl: container.getConnectionUri(), dataDir },
    });
    const created = createStateStore(config);
    if (created.kind !== "postgres") {
      throw new Error("expected a postgres store");
    }
    store = created as PostgresStateStore;
    await store.migrate();
    const logger = recordingLogger();
    store.startMonitor({
      status,
      logger,
      intervalMs: 100,
      backoff: { baseDelayMs: 50, maxDelayMs: 200 },
    });

    // Pause keeps the container, its port and its data; a restart would change the host port.
    await docker("pause", container.getId());
    await vi.waitFor(() => expect(status.get("state")?.state).toBe("unavailable"), {
      timeout: 30_000,
      interval: 100,
    });
    expect(await readdir(dataDir)).toEqual([]);

    await docker("unpause", container.getId());
    await vi.waitFor(() => expect(status.get("state")?.state).toBe("ok"), {
      timeout: 60_000,
      interval: 100,
    });
    await expect(store.query("SELECT 1 AS one")).resolves.toEqual([{ one: 1 }]);

    const transitions = logger.messages.filter(
      (m) => m.includes("unavailable") || m.includes("reachable"),
    );
    expect(transitions).toHaveLength(2);
  }, 240_000);

  it("rejects migrate with StartupError and no password when DATABASE_URL is unreachable", async () => {
    const config = ConfigSchema.parse({
      auth: { disabled: true },
      state: {
        databaseUrl: "postgres://app:s3cret-pass@127.0.0.1:1/app",
        dataDir,
      },
    });
    const unreachable = createStateStore(config);
    try {
      const error: unknown = await unreachable.migrate().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(StartupError);
      expect((error as Error).message).not.toContain("s3cret-pass");
      expect((error as Error).message).not.toContain("app:");
    } finally {
      await unreachable.close();
    }
  });
});
