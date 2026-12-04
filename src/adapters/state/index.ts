import type { Config } from "../../config/schema.js";
import type { StateStore } from "../../core/ports.js";
import { LibsqlStateStore } from "./libsql.js";
import { PostgresStateStore } from "./postgres.js";

/** Backend identifiers. */
export type StateKind = StateStore["kind"];

/**
 * Chooses the backend from configuration: Postgres when `DATABASE_URL` is set,
 * otherwise libSQL. There is no runtime fallback between them.
 *
 * @param state the `state` section of the resolved configuration
 * @returns `postgres` when a database URL is configured, else `libsql`
 */
export function selectStateKind(state: Pick<Config["state"], "databaseUrl">): StateKind {
  return state.databaseUrl !== undefined ? "postgres" : "libsql";
}

/**
 * Creates the state store the configuration selects. No connection is opened
 * for Postgres until first use; the libSQL file is created on construction.
 *
 * @param config resolved configuration
 * @returns an unmigrated store; call `migrate()` before use
 * @throws StartupError with setting `state.dataDir` when the libSQL directory is not writable
 */
export function createStateStore(config: Pick<Config, "state">): StateStore {
  if (selectStateKind(config.state) === "postgres") {
    return new PostgresStateStore({ connectionString: config.state.databaseUrl ?? "" });
  }
  return new LibsqlStateStore({ dataDir: config.state.dataDir });
}

/**
 * Reports which backend is configured and which one is serving.
 *
 * @param config resolved configuration
 * @param store the running store, when one exists
 * @returns `desired` from configuration and `active` from the store, or `desired` when no store is given
 */
export function describeState(
  config: Pick<Config, "state">,
  store?: Pick<StateStore, "kind">,
): { desired: StateKind; active: StateKind } {
  const desired = selectStateKind(config.state);
  return { desired, active: store?.kind ?? desired };
}

export { LibsqlStateStore } from "./libsql.js";
export { type Migration, runMigrations, SCHEMA_VERSION } from "./migrations.js";
export { PostgresStateStore } from "./postgres.js";
