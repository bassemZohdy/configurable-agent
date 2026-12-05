/**
 * Schema migration for run controls: the pause and cancel flags of a workflow run, read by the
 * run service and the agent step. Kept in its own module so the runs feature stays separate from
 * the RAG and idempotency tables; `migrations.ts` lists it as version 2.
 */

import type { Migration } from "./migrations.js";

/** Statements shared by both backends; the portable column types make them identical. */
const RUN_CONTROLS_UP: string[] = [
  `CREATE TABLE IF NOT EXISTS run_controls (
    run_id TEXT PRIMARY KEY,
    pause_requested INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    input TEXT,
    error TEXT,
    updated_at TEXT
  )`,
];

/**
 * Version 2: the `run_controls` table. It holds the pause and cancel flags of each run, the JSON
 * input a run was claimed with (so a claim whose workflow never started can be started again), and
 * the error of a claim that cannot be started.
 */
export const RUNS_MIGRATION: Migration = {
  version: 2,
  name: "runs",
  up: { libsql: RUN_CONTROLS_UP, postgres: RUN_CONTROLS_UP },
};
