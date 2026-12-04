/**
 * Spike app for Assumption B. Builds the same Mastra + LibSQL + workflow in every process.
 * Each step appends a line to a shared log file so the parent test can see what re-executed.
 */
import { appendFileSync } from "node:fs";
import { Mastra } from "@mastra/core/mastra";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { LibSQLStore } from "@mastra/libsql";
import { z } from "zod";

export interface AppOptions {
  /** Absolute path of the LibSQL database file. */
  dbPath: string;
  /** Absolute path of the append-only step log. */
  logPath: string;
  /** How long step 2 sleeps, in ms. Lets the parent kill the process mid-step. */
  step2Ms: number;
  /** Pass disableInit to the store and call storage.init() explicitly. */
  disableInit?: boolean;
  /** Optional boot/loop recovery tuning passed to the Mastra constructor. */
  recovery?: { workflowScanIntervalMs?: number; workflowGraceMs?: number };
}

const log = (logPath: string, line: string): void => {
  appendFileSync(logPath, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Builds the Mastra instance and the workflow it registers. */
export function buildApp(opts: AppOptions) {
  const storage = new LibSQLStore({
    id: "spike-store",
    url: `file:${opts.dbPath}`,
    disableInit: opts.disableInit ?? false,
  });

  const step1 = createStep({
    id: "step-1",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
    execute: async ({ inputData }) => {
      log(opts.logPath, "step-1 executed");
      return { n: inputData.n + 1 };
    },
  });

  const step2 = createStep({
    id: "step-2",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
    execute: async ({ inputData }) => {
      log(opts.logPath, "step-2 started");
      await sleep(opts.step2Ms);
      log(opts.logPath, "step-2 finished");
      return { n: inputData.n * 10 };
    },
  });

  const step3 = createStep({
    id: "step-3",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
    execute: async ({ inputData }) => {
      log(opts.logPath, "step-3 executed");
      return { n: inputData.n + 100 };
    },
  });

  const workflow = createWorkflow({
    id: "spike-wf",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
    // Short lease so a SIGKILLed run is recoverable within the test budget (default 15s).
    options: { leaseTtlMs: 2000 },
  })
    .then(step1)
    .then(step2)
    .then(step3)
    .commit();

  const approval = createStep({
    id: "ask",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ answer: z.string() }),
    resumeSchema: z.object({ answer: z.string() }),
    suspendSchema: z.object({ question: z.string() }),
    execute: async ({ resumeData, suspend }) => {
      if (!resumeData) {
        log(opts.logPath, "ask suspended");
        return suspend({ question: "approve?" });
      }
      log(opts.logPath, `ask resumed with ${resumeData.answer}`);
      return { answer: resumeData.answer };
    },
  });

  const approvalWorkflow = createWorkflow({
    id: "approval-wf",
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ answer: z.string() }),
  })
    .then(approval)
    .commit();

  const mastra = new Mastra({
    workflows: { "spike-wf": workflow, "approval-wf": approvalWorkflow },
    storage,
    logger: false,
    ...(opts.recovery ? { recovery: opts.recovery } : {}),
  });

  return { mastra, storage, workflow, approvalWorkflow };
}
