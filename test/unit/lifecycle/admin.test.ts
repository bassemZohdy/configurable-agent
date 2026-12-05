import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adminContext,
  listQuarantined,
  runIngest,
  runMigrate,
  runReindex,
} from "../../../src/composition/admin.js";
import { loadConfig } from "../../../src/config/load.js";
import { fakeEmbedder, type Harness, makeHarness } from "./harness.js";

let h: Harness;

beforeEach(async () => {
  h = await makeHarness();
});

afterEach(async () => {
  await h.dispose();
});

/** Loads the harness configuration with one folder RAG source pointing at a docs directory. */
function ragConfig(docsDir: string) {
  h.writeConfig(
    [
      "schemaVersion: 1",
      `state:\n  dataDir: ${h.dataDir}`,
      `skills:\n  dirs: [${h.skillsDir}]`,
      "rag:",
      "  sources:",
      "    - id: docs",
      "      type: folder",
      `      path: ${docsDir}`,
      "",
    ].join("\n"),
  );
  return loadConfig({
    argv: [],
    env: h.env({ LLM_MODE: "auto", LLM_API_BASE_URL: undefined, LLM_MODEL: undefined }),
  }).config;
}

describe("admin commands", () => {
  it("migrate creates the state store and reports the schema version", async () => {
    const config = loadConfig({
      argv: [],
      env: h.env({ LLM_MODE: "auto", LLM_API_BASE_URL: undefined, LLM_MODEL: undefined }),
    }).config;
    const result = await runMigrate(adminContext(config, h.logger));
    expect(result).toEqual({ migrated: true, schemaVersion: expect.any(Number) });
  });

  it("ingest indexes a folder source and reports the cycle", async () => {
    const docs = join(h.dir, "docs");
    mkdirSync(docs);
    writeFileSync(
      join(docs, "guide.md"),
      "# Guide\n\nThe guide explains the refund policy in detail.\n",
    );
    const config = ragConfig(docs);
    const report = await runIngest(adminContext(config, h.logger, { embedder: fakeEmbedder() }));
    expect(report).toMatchObject({ scanned: 1, indexed: 1, failed: 0 });
    expect(
      await listQuarantined(adminContext(config, h.logger, { embedder: fakeEmbedder() })),
    ).toEqual([]);
  });

  it("reindex clears and re-ingests every document", async () => {
    const docs = join(h.dir, "docs");
    mkdirSync(docs);
    writeFileSync(join(docs, "a.md"), "alpha text for the index\n");
    const config = ragConfig(docs);
    await runIngest(adminContext(config, h.logger, { embedder: fakeEmbedder() }));
    const report = await runReindex(adminContext(config, h.logger, { embedder: fakeEmbedder() }));
    expect(report).toMatchObject({ scanned: 1, indexed: 1 });
  });
});
