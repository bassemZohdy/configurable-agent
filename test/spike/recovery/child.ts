/**
 * Child process entry for Assumption B. Run as: node test/spike/recovery/child.ts <mode> <runId>
 * Env: SPIKE_DB, SPIKE_LOG, SPIKE_STEP2_MS.
 * Modes:
 *   start    createRun({ runId }) + startAsync; stays alive while step 2 sleeps (parent SIGKILLs it).
 *   suspend-start / suspend-resume   approval-wf: suspend in step "ask", then resume from a new process.
 *   cancel   createRun({ runId }).cancel() against an in-flight spike-wf run.
 *   recover-once  restartAllActiveWorkflowRuns() once, then reports the status (no polling).
 *   recover  disableInit store + explicit init(), then mastra.restartAllActiveWorkflowRuns(),
 *            then polls storage until the run is terminal and prints the final status as JSON.
 */
// @ts-expect-error spike: Node runs .ts directly; .ts specifier is required for that
import { buildApp } from "./app.ts";

const [mode, runId] = process.argv.slice(2);
const dbPath = process.env.SPIKE_DB ?? "";
const logPath = process.env.SPIKE_LOG ?? "";
const step2Ms = Number(process.env.SPIKE_STEP2_MS ?? "3000");

function emit(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function readStatus(storage: Awaited<ReturnType<typeof buildApp>>["storage"], id: string) {
  const ws = await storage.getStore("workflows");
  return ws?.getWorkflowRunById({ runId: id, workflowName: "spike-wf" });
}

async function start(): Promise<void> {
  const { workflow } = buildApp({ dbPath, logPath, step2Ms });
  const run = await workflow.createRun({ runId });
  await run.startAsync({ inputData: { n: 1 } });
  emit({ event: "started", runId: run.runId });
  // startAsync returns before the run finishes; keep the process alive until it is killed.
  setInterval(() => undefined, 1_000);
}

/** Recovery loop only: startWorkers() with a short scan interval, no restartAllActiveWorkflowRuns(). */
async function recoverLoop(): Promise<void> {
  const { mastra, storage } = buildApp({
    dbPath,
    logPath,
    step2Ms,
    recovery: { workflowScanIntervalMs: 1_000, workflowGraceMs: 500 },
  });
  await mastra.startWorkers();
  emit({ event: "loop-started" });
  const deadline = Date.now() + 30_000;
  let status: string | undefined;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const ws = await storage.getStore("workflows");
    const run = await ws?.getWorkflowRunById({ runId: runId ?? "", workflowName: "spike-wf" });
    status = (run?.snapshot as { status?: string } | undefined)?.status;
    emit({ event: "loop-poll", status, t: Date.now() });
    if (status === "success") break;
  }
  emit({ event: "loop-final", status });
  await new Promise((r) => setTimeout(r, Number(process.env.SPIKE_TAIL_MS ?? "0")));
  emit({
    event: "loop-tail-done",
    status: (
      await (
        await storage.getStore("workflows")
      )?.getWorkflowRunById({ runId: runId ?? "", workflowName: "spike-wf" })
    )?.snapshot as unknown as { status?: string },
  });
  await mastra.shutdown?.();
  process.exit(0);
}

/** Boot recovery once, without polling: reports the status the restart pass left the run in. */
async function recoverOnce(): Promise<void> {
  const { mastra, storage } = buildApp({ dbPath, logPath, step2Ms });
  await mastra.restartAllActiveWorkflowRuns();
  const run = await readStatus(storage, runId ?? "");
  emit({
    event: "recover-once",
    status: (run?.snapshot as { status?: string } | undefined)?.status ?? null,
  });
  process.exit(0);
}

async function recover(): Promise<void> {
  const { mastra, storage } = buildApp({ dbPath, logPath, step2Ms, disableInit: true });
  await storage.init();
  emit({ event: "init-ok" });
  await mastra.restartAllActiveWorkflowRuns();
  const deadline = Date.now() + 30_000;
  let run = await readStatus(storage, runId ?? "");
  while (
    run &&
    !["success", "failed", "canceled"].includes(
      String(run.snapshot && (run.snapshot as { status?: string }).status),
    ) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 200));
    run = await readStatus(storage, runId ?? "");
  }
  emit({ event: "final", runId, run: run ? JSON.parse(JSON.stringify(run)) : null });
  process.exit(0);
}

async function suspendStart(): Promise<void> {
  const { approvalWorkflow } = buildApp({ dbPath, logPath, step2Ms });
  const run = await approvalWorkflow.createRun({ runId });
  const result = await run.start({ inputData: { n: 1 } });
  emit({
    event: "suspend-start",
    status: result.status,
    suspended: result.status === "suspended" ? result.suspended : null,
  });
}

async function suspendResume(): Promise<void> {
  const { approvalWorkflow } = buildApp({ dbPath, logPath, step2Ms });
  const run = await approvalWorkflow.createRun({ runId });
  const result = await run.resume({ step: "ask", resumeData: { answer: "yes" } });
  emit({
    event: "suspend-resume",
    status: result.status,
    result: result.status === "success" ? result.result : null,
  });
}

async function cancelRun(): Promise<void> {
  const { workflow, storage } = buildApp({ dbPath, logPath, step2Ms });
  const run = await workflow.createRun({ runId });
  await run.cancel();
  emit({
    event: "cancelled",
    run: JSON.parse(JSON.stringify(await readStatus(storage, runId ?? ""))),
  });
  process.exit(0);
}

if (mode === "start") {
  await start();
} else if (mode === "recover") {
  await recover();
} else if (mode === "recover-loop") {
  await recoverLoop();
} else if (mode === "recover-once") {
  await recoverOnce();
} else if (mode === "suspend-start") {
  await suspendStart();
} else if (mode === "suspend-resume") {
  await suspendResume();
} else if (mode === "cancel") {
  await cancelRun();
} else {
  emit({ event: "error", message: `unknown mode ${mode}` });
  process.exit(2);
}
