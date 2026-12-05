/**
 * State capability: creates the store, applies migrations and, on Postgres, starts the health
 * monitor that reconnects with backoff.
 */
import { createStateStore, describeState, PostgresStateStore } from "../adapters/state/index.js";
import type { StateStore } from "../core/ports.js";
import { StartupError } from "../core/resilience.js";
import type { Runtime } from "./runtime.js";

/** Interval between Postgres health checks while healthy, in milliseconds (not a schema setting). */
export const STATE_CHECK_INTERVAL_MS = 5000;
/** Reconnect backoff for Postgres while unavailable, in milliseconds (not a schema setting). */
export const STATE_BACKOFF = { baseDelayMs: 500, maxDelayMs: 30000 } as const;

/**
 * Opens and migrates the state store the configuration selects. A failed migration on startup
 * is a {@link StartupError}; the store is then closed.
 *
 * @param rt runtime; its `state` status is set here
 * @param opts `monitor: false` skips the Postgres health monitor (one-off commands)
 * @returns the migrated store
 * @throws StartupError with setting `DATABASE_URL` or `state.dataDir` when it cannot be opened
 */
export async function buildState(
  rt: Runtime,
  opts: { monitor?: boolean } = {},
): Promise<StateStore> {
  const store = createStateStore(rt.config);
  const setting = rt.config.state.databaseUrl !== undefined ? "DATABASE_URL" : "state.dataDir";
  const labels = describeState(rt.config, store);
  rt.status.set("state", {
    desired: labels.desired,
    active: labels.active,
    state: "ok",
    reasons: [],
  });
  try {
    await store.migrate();
  } catch (cause) {
    await store.close().catch(() => undefined);
    // The store already names its port and setting; wrapping it again doubles the prefix.
    throw cause instanceof StartupError ? cause : new StartupError("state", setting, cause);
  }
  rt.stack.add("state", () => store.close());
  if (store instanceof PostgresStateStore && opts.monitor !== false) {
    startPostgresMonitor(rt, store);
  }
  return store;
}

/**
 * Starts the Postgres health monitor and registers its stop before the store's close.
 *
 * @param rt runtime
 * @param store the Postgres store
 */
function startPostgresMonitor(rt: Runtime, store: PostgresStateStore): void {
  store.startMonitor({
    status: rt.status,
    logger: rt.logger.child({ component: "state" }),
    intervalMs: STATE_CHECK_INTERVAL_MS,
    backoff: STATE_BACKOFF,
  });
  rt.stack.add("state monitor", () => store.stopMonitor());
}
