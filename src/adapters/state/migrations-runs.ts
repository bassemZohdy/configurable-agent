/**
 * Schema migration for run controls: the pause and cancel flags of a workflow run, read by the
 * run service and the agent step. Kept apart from `migrations.ts` so the runs feature can land
 * without touching that file; it must be appended to the migration list before it is applied.
 */

import type { Migration } from "./migrations.js";

/** Statements shared by both backends; the portable column types make them identical. */
const RUN_CONTROLS_UP: string[] = [
  `CREATE TABLE IF NOT EXISTS run_controls (
    run_id TEXT PRIMARY KEY,
    pause_requested INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT
  )`,
];

/** Version 2: the `run_controls` table that holds the pause and cancel flags of each run. */
export const RUNS_MIGRATION: Migration = {
  version: 2,
  name: "runs",
  up: { libsql: RUN_CONTROLS_UP, postgres: RUN_CONTROLS_UP },
};
