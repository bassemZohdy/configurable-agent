import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigWatcher, decideReload } from "../../../src/config/reload.js";
import { type Config, ConfigSchema } from "../../../src/config/schema.js";

/** Builds a valid configuration with the given overrides applied to the minimal input. */
function cfg(overrides: Record<string, unknown> = {}): Config {
  const llm = { primary: { baseUrl: "https://p.test/v1", model: "m" } };
  const merged = { auth: { token: "t" }, llm, ...overrides };
  return ConfigSchema.parse({
    ...merged,
    llm: { ...llm, ...(overrides.llm as object | undefined) },
  });
}

describe("decideReload", () => {
  it("reports unchanged when the candidate equals the live config", () => {
    const running = cfg();
    expect(decideReload({ running, live: running, candidate: running })).toEqual({
      kind: "unchanged",
    });
  });

  it("applies a live-reloadable change and lists the changed paths", () => {
    const running = cfg();
    const candidate = cfg({ agent: { instructions: "Be brief." } });
    const decision = decideReload({ running, live: running, candidate });
    expect(decision).toEqual({
      kind: "apply",
      next: candidate,
      changed: ["agent.instructions"],
    });
  });

  it("applies limits changes", () => {
    const running = cfg();
    const candidate = cfg({ limits: { maxConcurrentRuns: 2 } });
    expect(decideReload({ running, live: running, candidate }).kind).toBe("apply");
  });

  it("keeps the old config and reports structural keys when a structural key changed", () => {
    const running = cfg();
    const candidate = cfg({ llm: { probe: { intervalMs: 999 } } });
    const decision = decideReload({ running, live: running, candidate });
    expect(decision.kind).toBe("restart-required");
    if (decision.kind === "restart-required") {
      expect(decision.structural).toEqual(["llm.probe.intervalMs"]);
    }
  });

  it("keeps the whole old config when a structural and a live change arrive together", () => {
    const running = cfg();
    const candidate = cfg({
      agent: { instructions: "new" },
      llm: { probe: { intervalMs: 999 } },
    });
    expect(decideReload({ running, live: running, candidate }).kind).toBe("restart-required");
  });

  it("clears restart-required when a later candidate has no structural diff from running", () => {
    const running = cfg();
    const structural = cfg({ llm: { probe: { intervalMs: 999 } } });
    const live = running;
    expect(decideReload({ running, live, candidate: structural }).kind).toBe("restart-required");
    // The operator reverted the structural change: the same live config applies again.
    const reverted = cfg({ agent: { instructions: "again" } });
    expect(decideReload({ running, live, candidate: reverted }).kind).toBe("apply");
  });
});

describe("ConfigWatcher", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "reload-"));
    file = join(dir, "agent.yaml");
    writeFileSync(file, "schemaVersion: 1\n");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("calls back when the file changes and stops calling after stop()", async () => {
    let calls = 0;
    const watcher = new ConfigWatcher({ path: file, intervalMs: 20, onChange: () => calls++ });
    watcher.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(file, "schemaVersion: 1\n# changed content is longer now\n");
    await waitFor(() => calls > 0);
    watcher.stop();
    const seen = calls;
    writeFileSync(file, "schemaVersion: 1\n# another change\n");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls).toBe(seen);
  });
});

describe("ConfigWatcher baseline", () => {
  it("sees a change made immediately after start()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reload-race-"));
    try {
      let missed = 0;
      for (let i = 0; i < 20; i++) {
        const file = join(dir, `agent-${i}.yaml`);
        writeFileSync(file, "schemaVersion: 1\n");
        let calls = 0;
        const watcher = new ConfigWatcher({ path: file, intervalMs: 20, onChange: () => calls++ });
        watcher.start();
        writeFileSync(file, "schemaVersion: 1\n# changed right after start, and longer\n");
        await new Promise((resolve) => setTimeout(resolve, 150));
        watcher.stop();
        if (calls === 0) missed++;
      }
      expect(missed).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Polls until the predicate holds or the test times out. */
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
