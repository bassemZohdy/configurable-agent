import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Embedder, Logger } from "../../../src/core/ports.js";
import type { RunningService } from "../../../src/lifecycle.js";
import { type StartOptions, startService } from "../../../src/lifecycle.js";
import { type FakeOpenAi, startFakeOpenAi } from "../../helpers/fake-openai.js";
import {
  type LogRecord,
  recordingLogger,
  skillMd,
  writeSkill,
} from "../../helpers/skill-fixtures.js";

/** Dimension of the fake embedder and of the fake OpenAI embeddings. */
export const DIM = 8;

/** A deterministic embedder that never loads a model. */
export function fakeEmbedder(): Embedder {
  const vector = (text: string): number[] => {
    const out = Array.from({ length: DIM }, () => 0);
    for (let i = 0; i < text.length; i++) {
      out[i % DIM] = (out[i % DIM] ?? 0) + text.charCodeAt(i);
    }
    return out.map((v) => v / (text.length + 1));
  };
  return {
    id: "fake-embedder",
    modelId: "fake/embedder",
    dimension: async () => DIM,
    embed: async (texts: string[]) => texts.map(vector),
    health: async () => undefined,
  };
}

/** Returns a loopback port that was free a moment ago. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A temporary project: config file, data directory, one valid skill, and a fake LLM. */
export interface Harness {
  /** Root of the temporary project. */
  dir: string;
  /** Config file path. */
  configPath: string;
  /** Data directory set in the config file. */
  dataDir: string;
  /** Skills directory set in the config file. */
  skillsDir: string;
  /** Fake OpenAI-compatible server. */
  llm: FakeOpenAi;
  /** Logger that records every line. */
  records: LogRecord[];
  /** Logger passed to the service. */
  logger: Logger;
  /** Writes the config file. */
  writeConfig(yaml: string): void;
  /** Builds the environment for startService. */
  env(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv;
  /** Starts the service with the harness environment and seams. */
  start(
    extra?: Record<string, string | undefined>,
    opts?: Partial<StartOptions>,
  ): Promise<RunningService>;
  /** Stops the fake LLM and removes the directory. */
  dispose(): Promise<void>;
}

/** Config file for a harness. Paths are filled in per harness. */
function defaultYaml(dataDir: string, skillsDir: string): string {
  return [
    "schemaVersion: 1",
    "agent:",
    "  name: test-agent",
    "  instructions: Be brief.",
    "state:",
    `  dataDir: ${dataDir}`,
    "skills:",
    `  dirs: [${skillsDir}]`,
    "limits:",
    "  shutdownGraceMs: 2000",
    "",
  ].join("\n");
}

/**
 * Creates a harness. The LLM is a fake OpenAI server; the embedder is injected; the state and
 * vector files live in the temporary directory.
 *
 * @returns the harness
 */
export async function makeHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "lifecycle-"));
  const dataDir = join(dir, "data");
  const skillsDir = join(dir, "skills");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  await writeSkill(skillsDir, "greeter", skillMd("greeter"));
  const llm = await startFakeOpenAi({ dimension: DIM });
  const { logger, records } = recordingLogger();
  const configPath = join(dir, "agent.yaml");
  writeFileSync(configPath, defaultYaml(dataDir, skillsDir));
  const harness: Harness = {
    dir,
    configPath,
    dataDir,
    skillsDir,
    llm,
    records,
    logger,
    writeConfig: (yaml) => writeFileSync(configPath, yaml),
    env: (extra = {}) =>
      withoutUndefined({
        AUTH_DISABLED: "true",
        CONFIG_FILE: configPath,
        LLM_MODE: "api",
        LLM_API_BASE_URL: llm.url,
        LLM_MODEL: "fake-chat",
        ...extra,
      }),
    start: async (extra = {}, opts = {}) => {
      const port = extra.PORT ?? String(await freePort());
      return startService({
        argv: [],
        env: harness.env({ PORT: port, ...extra }),
        logger,
        embedder: fakeEmbedder(),
        watchIntervalMs: 20,
        ...opts,
      });
    },
    dispose: async () => {
      await llm.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

/**
 * Drops keys whose value is undefined, so a test can unset a default variable.
 *
 * @param env environment with possibly undefined values
 * @returns a clean environment
 */
function withoutUndefined(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
}

/**
 * Polls until the predicate is true or the deadline passes.
 *
 * @param predicate condition to wait for
 * @param timeoutMs maximum wait in milliseconds
 */
export async function eventually(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error("condition not met in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
