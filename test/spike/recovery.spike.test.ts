/**
 * Assumption B: workflow runs survive a SIGKILL in library mode (no server), are recovered by a
 * second process with restartAllActiveWorkflowRuns(), and suspend/resume/cancel work across processes.
 * Child processes run test/spike/recovery/child.ts with Node's native TypeScript stripping.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error spike child-process code uses .ts specifiers (Node type stripping); tsconfig is not ours to change
import { buildApp } from "./recovery/app.ts";

const CHILD = fileURLToPath(new URL("./recovery/child.ts", import.meta.url));

let dir: string;
let dbPath: string;
let logPath: string;
let reader: ReturnType<typeof buildApp>;

/**
 * Each scenario gets its own DB and log. A shared DB would let a restart pass pick up runs that
 * earlier scenarios left stranded (we observed this: the loop test re-drove a stranded run).
 */
async function useScenario(name: string): Promise<void> {
  dbPath = join(dir, `${name}.db`);
  logPath = join(dir, `${name}.log`);
  reader = buildApp({ dbPath, logPath, step2Ms: 0 });
  await reader.storage.init();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readLog(): string[] {
  return existsSync(logPath)
    ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

/** Lines of the form "<iso> pid=<n> <event>" reduced to "<event>" with a pid tag, for assertions. */
function events(): string[] {
  return readLog().map((l) => l.replace(/^\S+ pid=\d+ /, ""));
}

function countEvent(name: string): number {
  return events().filter((e) => e === name).length;
}

function spawnChild(mode: string, runId: string, step2Ms: number): ChildProcess {
  return spawn(process.execPath, [CHILD, mode, runId], {
    env: { ...process.env, SPIKE_DB: dbPath, SPIKE_LOG: logPath, SPIKE_STEP2_MS: String(step2Ms) },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Runs a child to completion and returns its JSON event lines (stderr is kept for failures). */
function runChild(
  mode: string,
  runId: string,
  step2Ms: number,
): Promise<{ code: number | null; out: Array<Record<string, unknown>>; err: string }> {
  return new Promise((resolve) => {
    const proc = spawnChild(mode, runId, step2Ms);
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    proc.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    proc.on("exit", (code) => {
      const out = stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      resolve({ code, out, err: stderr });
    });
  });
}

/** Polls until the log contains the given event at least `n` times, or throws. */
async function waitForEvent(name: string, n = 1, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (countEvent(name) < n) {
    if (Date.now() > until)
      throw new Error(`timed out waiting for "${name}" x${n}; log=${JSON.stringify(events())}`);
    await sleep(100);
  }
}

async function storedStatus(runId: string, workflowName = "spike-wf"): Promise<string | undefined> {
  const ws = await reader.storage.getStore("workflows");
  const run = await ws?.getWorkflowRunById({ runId, workflowName });
  return (run?.snapshot as { status?: string } | undefined)?.status;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "spike-recovery-"));
  dbPath = join(dir, "spike.db");
  logPath = join(dir, "steps.log");
});

afterAll(async () => {
  await reader?.storage.close?.();
  rmSync(dir, { recursive: true, force: true });
});

describe("Assumption B: crash recovery in library mode", () => {
  it("SIGKILL during step 2, then a second process restarts the run to success with the same runId", async () => {
    const runId = "crash-run-1";
    await useScenario(runId);
    const first = spawnChild("start", runId, 60_000);
    await waitForEvent("step-2 started");
    first.kill("SIGKILL");
    await new Promise((r) => first.on("exit", r));
    expect(await storedStatus(runId)).toBe("running");

    // Lease TTL is 2s (workflow option). Wait past it so the restart pass may take the run over.
    await sleep(3_500);
    const second = await runChild("recover", runId, 200);
    const final = second.out.find((e) => e.event === "final") as {
      run: { snapshot: { status: string; result: unknown } };
    };
    expect(second.code).toBe(0);
    expect(second.out.find((e) => e.event === "init-ok")).toBeDefined(); // disableInit + explicit init()
    expect(final.run.snapshot.status).toBe("success");
    expect(final.run.snapshot.result).toEqual({ n: 120 });

    // Which steps re-executed: step 1 is NOT re-run; step 2 restarts from its beginning.
    expect(countEvent("step-1 executed")).toBe(1);
    expect(countEvent("step-2 started")).toBe(2);
    expect(countEvent("step-2 finished")).toBe(1);
    expect(countEvent("step-3 executed")).toBe(1);
    // eslint-disable-next-line no-console
    console.log("STEP LOG AFTER RECOVERY", events());
  });

  it("a restart attempted before the dead run's lease expires leaves it alone (no re-execution)", async () => {
    const runId = "early-run-1";
    await useScenario(runId);
    const first = spawnChild("start", runId, 60_000);
    await waitForEvent("step-2 started");
    first.kill("SIGKILL");
    await new Promise((r) => first.on("exit", r));
    const before = countEvent("step-2 started");
    const early = await runChild("recover-once", runId, 200);
    expect(early.out.find((e) => e.event === "recover-once")).toMatchObject({ status: "running" });
    expect(countEvent("step-2 started")).toBe(before);
  });

  it("startWorkers() recovery loop alone (no restartAllActiveWorkflowRuns) also finishes the run", async () => {
    const runId = "loop-run-1";
    await useScenario(runId);
    const first = spawnChild("start", runId, 60_000);
    await waitForEvent("step-2 started");
    first.kill("SIGKILL");
    await new Promise((r) => first.on("exit", r));
    const loop = await runChild("recover-loop", runId, 200);
    expect(loop.out.find((e) => e.event === "loop-final")).toMatchObject({ status: "success" });
    expect(countEvent("step-2 started")).toBe(2);
  });

  it("suspend in one process, resume from a NEW process", async () => {
    const runId = "sus-run-1";
    await useScenario(runId);
    const started = await runChild("suspend-start", runId, 0);
    expect(started.out.find((e) => e.event === "suspend-start")).toMatchObject({
      status: "suspended",
    });
    expect(await storedStatus(runId, "approval-wf")).toBe("suspended");

    const resumed = await runChild("suspend-resume", runId, 0);
    expect(resumed.out.find((e) => e.event === "suspend-resume")).toMatchObject({
      status: "success",
      result: { answer: "yes" },
    });
    expect(await storedStatus(runId, "approval-wf")).toBe("success");
  });

  it("cancel from a NEW process stops an in-flight run", async () => {
    const runId = "cancel-run-1";
    await useScenario(runId);
    const first = spawnChild("start", runId, 60_000);
    await waitForEvent("step-2 started");
    const cancelled = await runChild("cancel", runId, 0);
    expect(cancelled.out.find((e) => e.event === "cancelled")).toBeDefined();
    expect(await storedStatus(runId)).toBe("canceled");
    first.kill("SIGKILL");
    await new Promise((r) => first.on("exit", r));
  });
});
