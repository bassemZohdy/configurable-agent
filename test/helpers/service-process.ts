/**
 * Process-level helpers for the integration suites. {@link startService} runs the BUILT service
 * (`dist/main.js serve`) as a child process with a temporary config, data directory, free port and
 * random AUTH_TOKEN; {@link runCli} runs one admin command. Every child is tracked so
 * {@link stopAllServices} can clean up in `afterAll` even when a test fails.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root, resolved from this file. */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Built entry point. */
export const MAIN_JS = join(REPO_ROOT, "dist", "main.js");

/** How a child process ended. */
export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** A running service child process. */
export interface ServiceProcess {
  /** Base URL, such as `http://127.0.0.1:41234`. */
  url: string;
  /** Bearer token the service expects, or "" when auth is disabled. */
  token: string;
  /** Child process id. */
  pid: number;
  /** Captured stdout and stderr lines, in arrival order. */
  logs: string[];
  /** Resolves with the exit status when the process ends. */
  exited: Promise<ExitInfo>;
  /** Polls `/health` until it answers 200; throws with the captured logs when the process exits first. */
  waitReady(timeoutMs?: number): Promise<void>;
  /** Sends a signal (default SIGTERM) and waits for exit. */
  stop(signal?: NodeJS.Signals, timeoutMs?: number): Promise<ExitInfo>;
  /** Sends SIGKILL without waiting. */
  kill9(): void;
  /** Temporary directory owned by this service (config and data). */
  dir: string;
  /** Path of the data directory the service was given (DATA_DIR). */
  dataDir: string;
}

/** Live processes, so {@link stopAllServices} can clean up. */
const live = new Set<ChildProcess>();
/** Temporary directories created for services, removed by {@link stopAllServices}. */
const dirs = new Set<string>();

/**
 * Rebuilds `dist/` when any source file is newer than the built entry point. Runs `npm run build`
 * synchronously and throws when the build fails.
 */
export function ensureBuilt(): void {
  const built = existsSync(MAIN_JS) ? statSync(MAIN_JS).mtimeMs : 0;
  if (newestSourceMtime(join(REPO_ROOT, "src")) <= built) {
    return;
  }
  execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
}

/**
 * Newest modification time of any file under a directory.
 *
 * @param dir directory to scan recursively
 * @returns the newest mtime in milliseconds, or 0 when empty
 */
function newestSourceMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestSourceMtime(path) : statSync(path).mtimeMs;
    newest = Math.max(newest, mtime);
  }
  return newest;
}

/**
 * Environment for a child process: only what the OS needs, plus the given variables. Host
 * variables such as DATABASE_URL or AUTH_TOKEN never leak into a test.
 *
 * @param extra variables to set; undefined values are removed
 * @returns the environment
 */
export function childEnv(extra: Record<string, string | undefined>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG"]) {
    const value = process.env[key];
    if (value !== undefined) base[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) base[key] = value;
  }
  return base;
}

/**
 * Returns a loopback port that was free a moment ago.
 *
 * @returns the port number
 */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * Creates an empty temporary directory.
 *
 * @param prefix name prefix
 * @returns the absolute path
 */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Options for {@link startService}. */
export interface StartOptions {
  /** Config file body (YAML). Written to the temp dir and passed as CONFIG_FILE. */
  yaml?: string;
  /** Extra environment; undefined removes a default. */
  env?: Record<string, string | undefined>;
}

/**
 * Starts the built service as a child process. Defaults: a free PORT, a random AUTH_TOKEN (unless
 * AUTH_DISABLED or AUTH_TOKEN is given), and a temporary DATA_DIR.
 *
 * @param env environment for the child, see {@link StartOptions}
 * @param yaml optional config file body
 * @returns the running service handle; call waitReady before using it
 */
export async function startService(
  env: Record<string, string | undefined>,
  yaml?: string,
): Promise<ServiceProcess> {
  ensureBuilt();
  const dir = tempDir("svc-");
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const port = env.PORT ?? String(await freePort());
  const token =
    env.AUTH_DISABLED === "true" ? "" : (env.AUTH_TOKEN ?? randomBytes(16).toString("hex"));
  const withAuth = env.AUTH_DISABLED === "true" ? {} : { AUTH_TOKEN: token };
  const configPath = join(dir, "agent.yaml");
  if (yaml !== undefined) writeFileSync(configPath, yaml);
  const child = spawn(process.execPath, [MAIN_JS, "serve"], {
    env: childEnv({
      DATA_DIR: dataDir,
      PORT: port,
      CONFIG_FILE: yaml === undefined ? undefined : configPath,
      ...withAuth,
      ...env,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(child);
  dirs.add(dir);
  return wrap(child, { port: Number(port), token, dir, dataDir });
}

/**
 * Wraps a spawned service: collects its output and builds the handle.
 *
 * @param child the spawned process
 * @param meta port, token and directories of the service
 * @returns the handle
 */
function wrap(
  child: ChildProcess,
  meta: { port: number; token: string; dir: string; dataDir: string },
): ServiceProcess {
  const logs: string[] = [];
  collectLines(child.stdout, logs);
  collectLines(child.stderr, logs);
  const exited = new Promise<ExitInfo>((resolve) => {
    child.once("exit", (code, signal) => {
      live.delete(child);
      resolve({ code, signal });
    });
  });
  const handle: ServiceProcess = {
    url: `http://127.0.0.1:${meta.port}`,
    token: meta.token,
    pid: child.pid ?? -1,
    logs,
    exited,
    dir: meta.dir,
    dataDir: meta.dataDir,
    waitReady: (timeoutMs = 30_000) => waitReady(handle, child, timeoutMs),
    stop: (signal = "SIGTERM", timeoutMs = 60_000) => stopChild(child, exited, signal, timeoutMs),
    kill9: () => {
      child.kill("SIGKILL");
    },
  };
  return handle;
}

/**
 * Appends each complete line of a stream to a list.
 *
 * @param stream the child's stdout or stderr
 * @param out the list receiving the lines
 */
function collectLines(stream: NodeJS.ReadableStream | null, out: string[]): void {
  let pending = "";
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    out.push(...lines);
  });
  stream?.on("end", () => {
    if (pending.length > 0) out.push(pending);
  });
}

/**
 * Polls `/health` until 200.
 *
 * @param handle the service
 * @param child the process, to detect an early exit
 * @param timeoutMs deadline
 */
async function waitReady(
  handle: ServiceProcess,
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`service exited before ready:\n${handle.logs.join("\n")}`);
    }
    try {
      const res = await fetch(`${handle.url}/health`);
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`service not ready within ${timeoutMs} ms:\n${handle.logs.join("\n")}`);
}

/**
 * Sends a signal and waits for the exit, killing the child when the deadline passes.
 *
 * @param child the process
 * @param exited its exit promise
 * @param signal signal to send
 * @param timeoutMs deadline before SIGKILL
 * @returns the exit status
 */
async function stopChild(
  child: ChildProcess,
  exited: Promise<ExitInfo>,
  signal: NodeJS.Signals,
  timeoutMs: number,
): Promise<ExitInfo> {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    return await exited;
  } finally {
    clearTimeout(timer);
  }
}

/** Result of {@link runCli}. */
export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs one command of the built CLI to completion.
 *
 * @param args arguments after `dist/main.js`, for example `["migrate"]`
 * @param env environment for the child; undefined removes a variable
 * @param timeoutMs kill deadline
 * @returns exit code and the full output
 */
export async function runCli(
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 120_000,
): Promise<CliResult> {
  ensureBuilt();
  const child = spawn(process.execPath, [MAIN_JS, ...args], {
    env: childEnv(env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (c: string) => {
    stdout += c;
  });
  child.stderr?.setEncoding("utf8").on("data", (c: string) => {
    stderr += c;
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const code = await new Promise<number | null>((resolve) => {
    child.once("exit", (exitCode) => resolve(exitCode));
  }).finally(() => {
    clearTimeout(timer);
    live.delete(child);
  });
  return { code, stdout, stderr };
}

/**
 * Kills every service and CLI child still running and removes the service temporary directories.
 * Call from `afterAll` and after a failing test.
 */
export async function stopAllServices(): Promise<void> {
  for (const child of [...live]) {
    child.kill("SIGKILL");
  }
  live.clear();
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.clear();
}

/**
 * Removes a temporary directory tree.
 *
 * @param dir the directory
 */
export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
