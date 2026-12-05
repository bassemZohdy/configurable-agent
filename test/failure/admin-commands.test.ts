/**
 * One-off CLI commands against a real data directory: migrations are idempotent, a database from
 * a newer build stops both `migrate` and `serve`, and the ingest lifecycle (embedder change,
 * reindex, quarantine and release) works through the command line.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import { configYaml } from "../helpers/service-client.js";
import { type CliResult, freePort, runCli, stopAllServices } from "../helpers/service-process.js";

/** Folder source file that every ingest indexes. */
const DOC_TEXT = "# Notes\n\nThe quick brown fox writes tests.\n";

let fake: FakeOpenAi;
let root: string;
let docs: string;
let dataDir: string;
let configPath: string;

/** Report printed by `ingest` and `reindex`. */
interface Report {
  indexed: number;
  quarantined: number;
  skippedReason?: string;
}

beforeAll(async () => {
  fake = await startFakeOpenAi();
  root = mkdtempSync(join(tmpdir(), "admin-suite-"));
  docs = join(root, "docs");
  dataDir = join(root, "data");
  configPath = join(root, "agent.yaml");
  mkdirSync(docs);
  mkdirSync(dataDir);
  writeFileSync(join(docs, "a.md"), DOC_TEXT);
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Writes the configuration for one embedder model and runs a CLI command with it.
 *
 * @param args command and its arguments
 * @param model embedding model name, which decides the index compatibility
 * @param extraSections extra YAML sections such as the RAG sources
 * @returns the command result
 */
function cli(args: string[], model: string, extraSections: string[] = []): Promise<CliResult> {
  writeFileSync(configPath, configYaml(fake.url, ...embedderSection(model), ...extraSections));
  return runCli(args, {
    AUTH_DISABLED: "true",
    DATA_DIR: dataDir,
    CONFIG_FILE: configPath,
  });
}

/**
 * YAML for the embedder and the folder source.
 *
 * @param model embedding model name
 * @returns YAML lines
 */
function embedderSection(model: string): string[] {
  return [
    "embeddings:",
    "  api:",
    `    baseUrl: ${fake.url}`,
    `    model: ${model}`,
    "rag:",
    "  ingest:",
    "    maxAttempts: 1",
    "    retryBaseDelayMs: 0",
    "  sources:",
    "    - id: docs",
    "      type: folder",
    `      path: ${docs}`,
  ];
}

/**
 * Parses the JSON line a command printed on stdout.
 *
 * @param res the command result
 * @returns the parsed value
 */
function jsonOut<T>(res: CliResult): T {
  const lines = res.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1] ?? "null") as T;
}

describe("admin commands", () => {
  it("migrate twice is idempotent and exits 0", async () => {
    const first = await cli(["migrate"], "emb-v1");
    const second = await cli(["migrate"], "emb-v1");
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(jsonOut(second)).toEqual({ migrated: true, schemaVersion: 2 });
  });

  it("a database with a newer schema makes migrate and serve exit 1 mentioning 'newer'", async () => {
    const newer = mkdtempSync(join(tmpdir(), "admin-newer-"));
    try {
      expect((await runCli(["migrate"], { AUTH_DISABLED: "true", DATA_DIR: newer })).code).toBe(0);
      const db = createClient({ url: `file:${join(newer, "agent.db")}` });
      await db.execute(
        "INSERT INTO agent_schema_version (version, applied_at) VALUES (99, 'future')",
      );
      db.close();

      const migrate = await runCli(["migrate"], { AUTH_DISABLED: "true", DATA_DIR: newer });
      expect(migrate.code).toBe(1);
      expect(migrate.stderr).toContain("newer");

      const serve = await runCli(["serve"], {
        AUTH_DISABLED: "true",
        DATA_DIR: newer,
        PORT: String(await freePort()),
        LLM_API_BASE_URL: "https://llm.test/v1",
        LLM_MODEL: "m",
      });
      expect(serve.code).toBe(1);
      expect(serve.stderr).toContain("newer");
    } finally {
      rmSync(newer, { recursive: true, force: true });
    }
  });

  it("ingest, embedder change degrades vectors, reindex restores, quarantine list and release", async () => {
    const indexed = await cli(["ingest"], "emb-v1");
    expect(indexed.code).toBe(0);
    expect(jsonOut<Report>(indexed).indexed).toBe(1);

    // A different embedding model makes the stored index incompatible: ingest skips with a reason.
    const changed = await cli(["ingest"], "emb-v2");
    expect(changed.code).toBe(0);
    expect(jsonOut<Report>(changed).skippedReason).toBeTruthy();

    const reindexed = await cli(["reindex"], "emb-v2");
    expect(reindexed.code).toBe(0);
    expect(jsonOut<Report>(reindexed).indexed).toBe(1);
    const healthy = await cli(["ingest"], "emb-v2");
    expect(jsonOut<Report>(healthy).skippedReason).toBeUndefined();

    // A URL source that answers 404 fails once and, with maxAttempts 1, is quarantined.
    const remote = `${fake.url.replace(/\/v1$/, "")}/missing.md`;
    const withRemote = ["    - id: remote", "      type: url", `      url: ${remote}`];
    const failing = await cli(["ingest"], "emb-v2", [withRemote.join("\n")]);
    expect(failing.code).toBe(0);
    expect(jsonOut<Report>(failing).quarantined).toBe(1);

    const listed = await cli(["ingest", "--list-quarantined"], "emb-v2", [withRemote.join("\n")]);
    expect(listed.code).toBe(0);
    const quarantined = jsonOut<Array<{ sourceId: string; uri: string }>>(listed);
    expect(quarantined.map((d) => [d.sourceId, d.uri])).toEqual([["remote", remote]]);

    const released = await cli(["ingest", "--release", "remote", remote], "emb-v2", [
      withRemote.join("\n"),
    ]);
    expect(jsonOut(released)).toEqual({ released: true });
    const after = await cli(["ingest", "--list-quarantined"], "emb-v2", [withRemote.join("\n")]);
    expect(jsonOut(after)).toEqual([]);
  }, 180_000);
});
