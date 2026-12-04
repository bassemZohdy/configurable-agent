import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { maskUrl } from "../../config/redact.js";
import type { Logger } from "../../core/ports.js";
import { StartupError } from "../../core/resilience.js";
import type { RegistryDir } from "./discover.js";

/** One Git registry from `skills.registries`. */
export interface RegistrySpec {
  /** Registry id; becomes the local folder name. */
  id: string;
  /** Repository URL: https, ssh, scp-style `git@host:path` or file. */
  url: string;
  /** Branch or tag to track. */
  ref: string;
}

/** Runs one external command without a shell. Injectable for tests. */
export type ExecFn = (
  file: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<void>;

/** Options for {@link syncRegistries}. */
export interface SyncRegistriesOptions {
  /** Registries to clone or update. */
  registries: RegistrySpec[];
  /** Directory that holds one subfolder per registry. */
  cacheDir: string;
  /** Git executable; defaults to `git` on the PATH. */
  gitBinary?: string;
  /** Time limit for each git invocation, in milliseconds. */
  timeoutMs: number;
  /** Receives progress messages. */
  logger: Logger;
  /** Replaces the process runner, for tests. */
  exec?: ExecFn;
}

/** Registry ids must be safe single path segments. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Accepted URL forms: https, ssh, file, and scp-style `git@host:path`. */
const URL_PATTERNS = [/^https:\/\/\S+$/, /^ssh:\/\/\S+$/, /^file:\/\/\S+$/, /^git@[^\s:/]+:\S+$/];
/** A ref must not look like an option or contain whitespace. */
const REF_PATTERN = /^[^\s-]\S*$/;

/**
 * Clones each registry into `<cacheDir>/<id>`, or updates an existing clone to the
 * newest commit on its ref (fetch, then hard reset and clean). Runs git with an argument
 * array and no shell, and never prompts for credentials.
 *
 * @param opts Registries, cache location, timeouts and logger.
 * @returns One entry per registry with the local directory holding its skills.
 * @throws StartupError with setting `skills.registries[<id>]` when a registry is invalid
 *   or git fails. Credentials in URLs are masked in the message.
 */
export async function syncRegistries(opts: SyncRegistriesOptions): Promise<RegistryDir[]> {
  const exec = opts.exec ?? defaultExec;
  const git = opts.gitBinary ?? "git";
  const result: RegistryDir[] = [];
  for (const spec of opts.registries) {
    const setting = `skills.registries[${spec.id}]`;
    assertValidSpec(spec, setting);
    const dir = join(opts.cacheDir, spec.id);
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    try {
      if (existsSync(join(dir, ".git"))) {
        opts.logger.info("updating skills registry", { id: spec.id });
        await updateClone(exec, git, dir, spec.ref, env, opts.timeoutMs);
      } else {
        opts.logger.info("cloning skills registry", { id: spec.id, url: maskUrl(spec.url) });
        await cloneInto(exec, git, spec, dir, env, opts.timeoutMs);
      }
    } catch (err) {
      throw new StartupError("skills", setting, safeError(err, spec.url));
    }
    result.push({ id: spec.id, dir });
  }
  return result;
}

/**
 * Clones a registry at its ref with depth 1. Removes a partial clone on failure so the
 * next start tries again cleanly.
 * @param exec Process runner.
 * @param git Git executable.
 * @param spec Registry to clone.
 * @param dir Target directory.
 * @param env Environment for git.
 * @param timeoutMs Time limit in milliseconds.
 */
async function cloneInto(
  exec: ExecFn,
  git: string,
  spec: RegistrySpec,
  dir: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<void> {
  try {
    await exec(git, ["clone", "--depth", "1", "--branch", spec.ref, "--", spec.url, dir], {
      env,
      timeoutMs,
    });
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Fetches the ref and makes the working tree match it exactly.
 * @param exec Process runner.
 * @param git Git executable.
 * @param dir Existing clone.
 * @param ref Branch or tag to track.
 * @param env Environment for git.
 * @param timeoutMs Time limit in milliseconds.
 */
async function updateClone(
  exec: ExecFn,
  git: string,
  dir: string,
  ref: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<void> {
  const cwd = dir;
  await exec(git, ["fetch", "--depth", "1", "origin", ref], { cwd, env, timeoutMs });
  await exec(git, ["reset", "--hard", "FETCH_HEAD"], { cwd, env, timeoutMs });
  await exec(git, ["clean", "-ffdx"], { cwd, env, timeoutMs });
}

/**
 * Rejects registry settings that are unsafe to pass to git.
 * @param spec Registry to check.
 * @param setting Configuration path used in the error.
 * @throws StartupError when the id, URL or ref is not acceptable.
 */
function assertValidSpec(spec: RegistrySpec, setting: string): void {
  if (!ID_PATTERN.test(spec.id)) {
    throw new StartupError(
      "skills",
      setting,
      "id must be a safe path segment of letters, digits, '_' or '-'",
    );
  }
  if (!URL_PATTERNS.some((p) => p.test(spec.url))) {
    throw new StartupError(
      "skills",
      setting,
      `url must start with https://, ssh://, file:// or git@host: (got ${maskUrl(spec.url)})`,
    );
  }
  if (!REF_PATTERN.test(spec.ref)) {
    throw new StartupError(
      "skills",
      setting,
      "ref must be a branch or tag name without spaces or a leading '-'",
    );
  }
}

/**
 * Builds an error whose message has credentials masked, for safe logging.
 * @param err Original failure.
 * @param url Repository URL that may appear in the message.
 * @returns A new Error with a masked message and the original as cause.
 */
function safeError(err: unknown, url: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const masked = maskUrl(raw.split(url).join(maskUrl(url)));
  return new Error(masked, { cause: err });
}

/**
 * Default process runner: execFile with no shell, a timeout and a bounded output buffer.
 * @param file Executable to run.
 * @param args Arguments; never interpreted by a shell.
 * @param opts Working directory, environment and timeout.
 * @returns Resolves when the process exits with code 0.
 */
function defaultExec(
  file: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (err, _stdout, stderr) => {
        if (err === null) {
          resolve();
          return;
        }
        reject(
          new Error(`${err.message}${stderr ? ` ${String(stderr).trim()}` : ""}`, { cause: err }),
        );
      },
    );
  });
}
