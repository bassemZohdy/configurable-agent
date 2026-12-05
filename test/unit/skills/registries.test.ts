import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type ExecFn,
  type RegistrySpec,
  syncRegistries,
} from "../../../src/adapters/skills/registries.js";
import { StartupError } from "../../../src/core/resilience.js";
import { recordingLogger, skillMd, tempDir, writeSkill } from "../../helpers/skill-fixtures.js";

const GIT_AVAILABLE = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Runs git synchronously in `cwd` with a fixed identity, for building fixtures. */
function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
}

/**
 * Creates a bare repository with one commit on `main` containing the given skills.
 * @param root Temporary directory to hold the repository.
 * @param skills Skill folder names mapped to their SKILL.md text.
 * @returns file:// URL of the bare repository.
 */
async function makeBareRepo(root: string, skills: Record<string, string>): Promise<string> {
  const work = join(root, "work");
  const bare = join(root, "remote.git");
  await mkdir(work, { recursive: true });
  git(work, ["init", "--initial-branch=main", "-q"]);
  for (const [folder, text] of Object.entries(skills)) {
    await writeSkill(work, folder, text);
  }
  git(work, ["add", "."]);
  git(work, ["commit", "-q", "-m", "initial"]);
  git(root, ["clone", "-q", "--bare", work, bare]);
  return pathToFileURL(bare).href;
}

let root: string;
let cacheDir: string;

beforeEach(async () => {
  root = await tempDir("registries-");
  cacheDir = join(root, "cache");
});

describe.skipIf(!GIT_AVAILABLE)("syncRegistries with the real git binary", () => {
  it("clones a registry from a local bare repository", async () => {
    const url = await makeBareRepo(root, { "remote-skill": skillMd("remote-skill") });
    const { logger } = recordingLogger();
    const result = await syncRegistries({
      registries: [{ id: "team", url, ref: "main" }],
      cacheDir,
      timeoutMs: 60_000,
      logger,
    });
    expect(result).toEqual([{ id: "team", dir: join(cacheDir, "team") }]);
    expect(existsSync(join(cacheDir, "team", "remote-skill", "SKILL.md"))).toBe(true);
  });

  it("updates an existing clone to the newest commit on the ref", async () => {
    const url = await makeBareRepo(root, { first: skillMd("first") });
    const { logger } = recordingLogger();
    const spec: RegistrySpec = { id: "team", url, ref: "main" };
    await syncRegistries({ registries: [spec], cacheDir, timeoutMs: 60_000, logger });

    // Publish a new commit to the bare repository through a separate working copy.
    const work = join(root, "work-update");
    git(root, ["clone", "-q", url, work]);
    await writeSkill(work, "second", skillMd("second"));
    git(work, ["add", "."]);
    git(work, ["commit", "-q", "-m", "second"]);
    git(work, ["push", "-q", "origin", "main"]);

    await syncRegistries({ registries: [spec], cacheDir, timeoutMs: 60_000, logger });
    expect(existsSync(join(cacheDir, "team", "second", "SKILL.md"))).toBe(true);
  });

  it("discards local changes in an existing clone when syncing", async () => {
    const url = await makeBareRepo(root, { only: skillMd("only") });
    const { logger } = recordingLogger();
    const spec: RegistrySpec = { id: "team", url, ref: "main" };
    await syncRegistries({ registries: [spec], cacheDir, timeoutMs: 60_000, logger });
    const tracked = join(cacheDir, "team", "only", "SKILL.md");
    writeFileSync(tracked, "local edit");
    await syncRegistries({ registries: [spec], cacheDir, timeoutMs: 60_000, logger });
    expect(readFileSync(tracked, "utf8")).toContain("name: only");
  });

  it("fails with a StartupError naming the registry when the repository is missing", async () => {
    const { logger } = recordingLogger();
    const url = pathToFileURL(join(root, "does-not-exist.git")).href;
    const err = await syncRegistries({
      registries: [{ id: "gone", url, ref: "main" }],
      cacheDir,
      timeoutMs: 60_000,
      logger,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect(err).toMatchObject({ port: "skills", setting: "skills.registries[gone]" });
  });

  it("masks credentials in the URL when a clone fails", async () => {
    const { logger } = recordingLogger();
    const url = "https://user:s3cretToken@127.0.0.1:1/never/repo.git";
    const err = (await syncRegistries({
      registries: [{ id: "secret", url, ref: "main" }],
      cacheDir,
      timeoutMs: 20_000,
      logger,
    }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(StartupError);
    expect(err.message).not.toContain("s3cretToken");
    expect(err.message).not.toContain("user:");
    expect(err.message).toContain("***");
  });
});

describe("syncRegistries with an injected exec", () => {
  it("runs git clone with an argument array, no shell, and no terminal prompt", async () => {
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const exec: ExecFn = async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
    };
    const { logger } = recordingLogger();
    await syncRegistries({
      registries: [{ id: "team", url: "https://example.com/org/skills.git", ref: "v1.2.0" }],
      cacheDir,
      gitBinary: "/usr/bin/git",
      timeoutMs: 5_000,
      logger,
      exec,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("/usr/bin/git");
    expect(calls[0]?.args).toEqual([
      "clone",
      "--depth",
      "1",
      "--branch",
      "v1.2.0",
      "--",
      "https://example.com/org/skills.git",
      join(cacheDir, "team"),
    ]);
    expect(calls[0]?.env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("masks credentials that the injected exec echoes in its error", async () => {
    const exec: ExecFn = async () => {
      throw new Error("fatal: could not read https://tok:abc123@example.com/x.git");
    };
    const { logger } = recordingLogger();
    const err = (await syncRegistries({
      registries: [{ id: "t", url: "https://tok:abc123@example.com/x.git", ref: "main" }],
      cacheDir,
      timeoutMs: 5_000,
      logger,
      exec,
    }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(StartupError);
    expect(err.message).not.toContain("abc123");
  });

  it.each([
    ["an id with a path separator", { id: "../evil", url: "https://example.com/a.git" }],
    ["an id with spaces", { id: "bad id", url: "https://example.com/a.git" }],
    ["a plain http url", { id: "ok", url: "http://example.com/a.git" }],
    [
      "a ref that looks like a flag",
      { id: "ok", url: "https://example.com/a.git", ref: "--upload-pack=x" },
    ],
    ["a local path instead of a URL", { id: "ok", url: "/tmp/repo" }],
  ])("rejects %s before running git", async (_label, input) => {
    let ran = false;
    const exec: ExecFn = async () => {
      ran = true;
    };
    const { logger } = recordingLogger();
    const err = await syncRegistries({
      registries: [{ ref: "main", ...input }],
      cacheDir,
      timeoutMs: 5_000,
      logger,
      exec,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect(ran).toBe(false);
  });

  it("accepts ssh, scp-style and file urls", async () => {
    const urls = [
      "ssh://git@example.com/org/skills.git",
      "git@example.com:org/skills.git",
      "file:///srv/skills.git",
    ];
    const exec: ExecFn = async () => undefined;
    const { logger } = recordingLogger();
    const result = await syncRegistries({
      registries: urls.map((url, i) => ({ id: `r${i}`, url, ref: "main" })),
      cacheDir,
      timeoutMs: 5_000,
      logger,
      exec,
    });
    expect(result.map((r) => r.id)).toEqual(["r0", "r1", "r2"]);
  });

  it("returns no registries and runs nothing when none are configured", async () => {
    const { logger } = recordingLogger();
    const result = await syncRegistries({
      registries: [],
      cacheDir,
      timeoutMs: 5_000,
      logger,
      exec: async () => {
        throw new Error("must not run");
      },
    });
    expect(result).toEqual([]);
  });
});
