import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FolderSource } from "../../../src/adapters/rag/folder.js";
import type { RagDocument } from "../../../src/core/ports.js";
import { StartupError } from "../../../src/core/resilience.js";
import { makeTempDir, RecordingLogger } from "./helpers.js";

async function writeTree(root: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

async function listAll(source: FolderSource): Promise<RagDocument[]> {
  const docs: RagDocument[] = [];
  for await (const doc of source.list()) {
    docs.push(doc);
  }
  return docs;
}

const uriOf = (root: string, rel: string): string => `file://${resolve(root, rel)}`;

describe("FolderSource", () => {
  let root: string;
  let outside: string;
  let logger: RecordingLogger;

  beforeEach(async () => {
    root = await makeTempDir("rag-folder-");
    outside = await makeTempDir("rag-outside-");
    logger = new RecordingLogger();
  });

  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const source = (opts: Partial<ConstructorParameters<typeof FolderSource>[0]> = {}) =>
    new FolderSource({ id: "docs", path: root, logger, ...opts });

  describe("check", () => {
    it("resolves for an existing readable directory", async () => {
      await expect(source().check()).resolves.toBeUndefined();
    });

    it("throws a StartupError naming the path setting when the path is missing", async () => {
      const missing = join(root, "nope");
      const err = await source({ path: missing })
        .check()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StartupError);
      expect(err).toMatchObject({ port: "rag-sources", setting: "rag.sources[docs].path" });
    });

    it("throws a StartupError when the path is a file", async () => {
      await writeTree(root, { "file.md": "x" });
      await expect(source({ path: join(root, "file.md") }).check()).rejects.toBeInstanceOf(
        StartupError,
      );
    });
  });

  describe("list", () => {
    it("walks recursively with the default glob, skipping other extensions", async () => {
      await writeTree(root, {
        "a.md": "a",
        "b.txt": "b",
        "c.png": "c",
        "sub/d.md": "d",
        "sub/deeper/e.txt": "e",
      });
      const docs = await listAll(source());
      expect(docs.map((d) => d.uri)).toEqual([
        uriOf(root, "a.md"),
        uriOf(root, "b.txt"),
        uriOf(root, "sub/d.md"),
        uriOf(root, "sub/deeper/e.txt"),
      ]);
    });

    it("yields documents in full-path order", async () => {
      await writeTree(root, { "a/x.md": "x", "a-b.md": "y" });
      const docs = await listAll(source());
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "a-b.md"), uriOf(root, "a/x.md")]);
    });

    it("applies a configured glob", async () => {
      await writeTree(root, { "top.md": "t", "sub/nested.md": "n" });
      const docs = await listAll(source({ glob: "*.md" }));
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "top.md")]);
    });

    it("skips hidden files and hidden directories", async () => {
      await writeTree(root, {
        "visible.md": "v",
        ".hidden.md": "h",
        ".secret/f.md": "s",
      });
      const docs = await listAll(source());
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "visible.md")]);
    });

    it("skips files larger than maxFileBytes and logs the skip", async () => {
      await writeTree(root, { "small.md": "12345", "big.md": "1234567890ABCDEF" });
      const docs = await listAll(source({ maxFileBytes: 10 }));
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "small.md")]);
      const warnings = logger.entries.filter((e) => e.level === "warn");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.fields).toMatchObject({ uri: uriOf(root, "big.md"), maxFileBytes: 10 });
    });

    it("uses a 5 MiB cap by default", async () => {
      await writeTree(root, {
        "ok.md": Buffer.alloc(5 * 1024 * 1024, "a"),
        "too-big.md": Buffer.alloc(5 * 1024 * 1024 + 1, "a"),
      });
      const docs = await listAll(source());
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "ok.md")]);
    });

    it("never follows a symlink that points outside the root", async () => {
      await writeTree(outside, { "secret.md": "secret" });
      await writeTree(root, { "a.md": "a" });
      await symlink(join(outside, "secret.md"), join(root, "escape.md"));
      await symlink(outside, join(root, "linked-dir"));
      const docs = await listAll(source());
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "a.md")]);
      expect(logger.entries.some((e) => e.level === "warn")).toBe(true);
    });

    it("lists a symlink to a file inside the root under the link path", async () => {
      await writeTree(root, { "a.md": "alpha" });
      await symlink(join(root, "a.md"), join(root, "alias.md"));
      const docs = await listAll(source());
      expect(docs.map((d) => d.uri)).toEqual([uriOf(root, "a.md"), uriOf(root, "alias.md")]);
    });

    it("rejects when the root does not exist", async () => {
      const missing = source({ path: join(root, "missing") });
      await expect(listAll(missing)).rejects.toThrow();
    });
  });

  describe("load", () => {
    it("reads the file as UTF-8 text", async () => {
      await writeTree(root, { "u.md": "héllo wörld" });
      const [doc] = await listAll(source());
      expect(await doc?.load()).toBe("héllo wörld");
      expect(await readFile(join(root, "u.md"), "utf8")).toBe("héllo wörld");
    });
  });
});
