/**
 * Schema migrations for the state store. This service owns the schema: Mastra
 * creates its own tables in `init()`, and the numbered migrations here create
 * the tables the agent itself needs. Running migrations is serialised by the
 * `migrate` lock, so concurrent starts apply each migration exactly once.
 */

import type { Logger, SqlExecutor, StateStore } from "../../core/ports.js";
import { StartupError } from "../../core/resilience.js";
import { RUNS_MIGRATION } from "./migrations-runs.js";

/** Highest schema version this build knows. Must equal the newest migration. */
export const SCHEMA_VERSION = 2;

/** Name of the lock that serialises migrations. */
const MIGRATE_LOCK = "migrate";

/** A numbered, forward-only schema change with one statement list per backend. */
export interface Migration {
  /** Positive, unique version number. Applied in ascending order. */
  version: number;
  /** Short human-readable description, logged when applied. */
  name: string;
  /** Statements to run, per backend. Each must be safe to re-run after a crash. */
  up: { libsql: string[]; postgres: string[] };
}

/** Options for {@link runMigrations}. */
export interface MigrationOptions {
  /** Highest version this build understands. Defaults to {@link SCHEMA_VERSION}. */
  codeVersion?: number;
  /** Migration list to apply. Defaults to {@link MIGRATIONS}. */
  migrations?: Migration[];
  /** Receives one info record per applied migration. */
  logger?: Logger;
  /** Initialises the framework's own tables. Runs under the lock, before pending migrations. */
  frameworkInit?: () => Promise<void>;
}

/** Statements shared by both backends; the portable column types make them identical. */
const MIGRATION_1: string[] = [
  `CREATE TABLE IF NOT EXISTS rag_index_meta (
    index_name TEXT PRIMARY KEY,
    embedding_model_id TEXT NOT NULL,
    dimension INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rag_documents (
    source_id TEXT NOT NULL,
    uri TEXT NOT NULL,
    content_hash TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'indexed', 'quarantined')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TEXT,
    chunk_count INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source_id, uri)
  )`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    run_id TEXT,
    tool TEXT,
    status TEXT NOT NULL CHECK (status IN ('started', 'done')),
    result TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

/** Every migration this build ships, in ascending version order. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "rag index, rag documents and idempotency keys",
    up: { libsql: MIGRATION_1, postgres: MIGRATION_1 },
  },
  RUNS_MIGRATION,
];

/** Creates the table that records applied versions. Runs before every migration check. */
const CREATE_VERSION_TABLE =
  "CREATE TABLE IF NOT EXISTS agent_schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL)";

/**
 * Brings the database schema up to the code's version. Refuses to continue
 * when the database is newer than this build.
 *
 * Order: take the `migrate` lock, ensure the version table, read the recorded
 * version, refuse if it is newer, run the framework init, then apply each
 * pending migration in order and record it.
 *
 * @param store the state store to migrate; its `kind` selects the SQL variant
 * @param opts optional overrides, mainly for tests
 * @returns a promise that resolves when the schema is current
 * @throws RangeError when the migration list has duplicate or invalid versions
 * @throws StartupError with setting `schema` when the database is newer than this build
 * @throws the underlying database error when a statement fails; the lock is released
 */
export async function runMigrations(store: StateStore, opts: MigrationOptions = {}): Promise<void> {
  const codeVersion = opts.codeVersion ?? SCHEMA_VERSION;
  const migrations = sortedMigrations(opts.migrations ?? MIGRATIONS);
  await store.withLock(MIGRATE_LOCK, async (tx) => {
    await tx.query(CREATE_VERSION_TABLE);
    const recorded = await readRecordedVersion(tx);
    assertNotNewer(recorded, codeVersion);
    await opts.frameworkInit?.();
    for (const migration of migrations.filter((m) => m.version > recorded)) {
      await applyMigration(store.kind, tx, migration, opts.logger);
    }
  });
}

/**
 * Returns the migrations sorted by version, after checking the list is valid.
 *
 * @param migrations the migration list
 * @returns a new array sorted ascending by version
 * @throws RangeError when a version is not a positive integer or appears twice
 */
function sortedMigrations(migrations: Migration[]): Migration[] {
  const seen = new Set<number>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new RangeError(
        `migration version must be a positive integer, got ${migration.version}`,
      );
    }
    if (seen.has(migration.version)) {
      throw new RangeError(`duplicate migration version ${migration.version}`);
    }
    seen.add(migration.version);
  }
  return [...migrations].sort((a, b) => a.version - b.version);
}

/**
 * Reads the highest applied version, or 0 when nothing has been applied.
 *
 * @param tx executor inside the migrate lock
 * @returns the recorded schema version
 */
async function readRecordedVersion(tx: SqlExecutor): Promise<number> {
  const rows = await tx.query<{ v: number | string | null }>(
    "SELECT MAX(version) AS v FROM agent_schema_version",
  );
  return Number(rows[0]?.v ?? 0);
}

/**
 * Throws when the database was migrated by a newer build than this one.
 *
 * @param recorded version recorded in the database
 * @param codeVersion highest version this build understands
 * @throws StartupError with setting `schema` when `recorded` is greater than `codeVersion`
 */
function assertNotNewer(recorded: number, codeVersion: number): void {
  if (recorded > codeVersion) {
    throw new StartupError(
      "state",
      "schema",
      `database schema version ${recorded} is newer than this build (${codeVersion}); upgrade the image`,
    );
  }
}

/**
 * Runs one migration's statements for the store's backend and records its version.
 *
 * @param kind backend in use
 * @param tx executor inside the migrate lock
 * @param migration the migration to apply
 * @param logger optional logger for the applied record
 */
async function applyMigration(
  kind: StateStore["kind"],
  tx: SqlExecutor,
  migration: Migration,
  logger: Logger | undefined,
): Promise<void> {
  for (const statement of migration.up[kind]) {
    await tx.query(statement);
  }
  await tx.query("INSERT INTO agent_schema_version (version, applied_at) VALUES (?, ?)", [
    migration.version,
    new Date().toISOString(),
  ]);
  logger?.info("state migration applied", { version: migration.version, name: migration.name });
}
