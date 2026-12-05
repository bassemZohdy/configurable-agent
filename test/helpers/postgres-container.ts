/**
 * Shared Postgres test container pieces: the image name and a docker CLI runner used to pause and
 * unpause a started container, which keeps its port and data.
 */
import { execFile } from "node:child_process";

/** Postgres image for tests; override with PG_TEST_IMAGE. */
export const PG_IMAGE = process.env.PG_TEST_IMAGE ?? "pgvector/pgvector:pg17";

/**
 * Runs a docker CLI command.
 *
 * @param args docker subcommand and arguments, for example `["pause", id]`
 * @returns a promise that resolves when the command exits successfully
 */
export function docker(...args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, (err) => (err ? reject(err) : resolve()));
  });
}
