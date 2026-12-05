import { describe, expect, it } from "vitest";
import { FolderSource } from "../../../src/adapters/rag/folder.js";
import { checkRagSources, createRagSources } from "../../../src/adapters/rag/sources.js";
import { UrlSource } from "../../../src/adapters/rag/url.js";
import { StartupError } from "../../../src/core/resilience.js";
import { makeTempDir, RecordingLogger } from "./helpers.js";

describe("createRagSources", () => {
  it("creates one source per configured entry, keeping ids and order", async () => {
    const dir = await makeTempDir("rag-sources-");
    const sources = createRagSources(
      [
        { id: "docs", type: "folder", path: dir },
        { id: "web", type: "url", url: "https://example.com/a" },
      ],
      { logger: new RecordingLogger() },
    );
    expect(sources).toHaveLength(2);
    expect(sources[0]).toBeInstanceOf(FolderSource);
    expect(sources[0]).toMatchObject({ id: "docs", type: "folder" });
    expect(sources[1]).toBeInstanceOf(UrlSource);
    expect(sources[1]).toMatchObject({ id: "web", type: "url" });
  });
});

describe("checkRagSources", () => {
  it("resolves when every source passes its check", async () => {
    const dir = await makeTempDir("rag-sources-");
    const sources = createRagSources([{ id: "docs", type: "folder", path: dir }], {
      logger: new RecordingLogger(),
    });
    await expect(checkRagSources(sources)).resolves.toBeUndefined();
  });

  it("rejects with the first StartupError from a misconfigured source", async () => {
    const sources = createRagSources(
      [
        { id: "docs", type: "folder", path: "/definitely/not/here/rag" },
        { id: "web", type: "url", url: "ftp://example.com" },
      ],
      { logger: new RecordingLogger() },
    );
    const err = await checkRagSources(sources).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect(err).toMatchObject({ setting: "rag.sources[docs].path" });
  });
});
