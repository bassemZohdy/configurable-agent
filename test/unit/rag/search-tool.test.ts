import { describe, expect, it } from "vitest";
import { createRagSearchTool, type SearchIndex } from "../../../src/adapters/rag/search-tool.js";
import { StatusRegistry } from "../../../src/core/status.js";

/** A status registry with the vectors capability already reported as ok. */
function statusWithVectors(): StatusRegistry {
  const status = new StatusRegistry();
  status.set("vectors", { desired: "libsql", active: "libsql", state: "ok", reasons: [] });
  return status;
}

/** A scripted index: each query result is taken from the queue, errors are thrown. */
function fakeIndex(
  results: Array<Error | Array<{ id: string; score: number; metadata: Record<string, unknown> }>>,
) {
  const calls: Array<{ text: string; topK: number }> = [];
  const index: SearchIndex = {
    async query(text, topK) {
      calls.push({ text, topK });
      const next = results.shift();
      if (next === undefined) throw new Error("no scripted result");
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { index, calls };
}

describe("rag_search tool", () => {
  it("has the expected name, flags and schema", () => {
    const tool = createRagSearchTool({
      index: () => undefined,
      topK: () => 5,
      status: statusWithVectors(),
    });
    expect(tool.name).toBe("rag_search");
    expect(tool.sideEffects).toBe(false);
    expect(tool.inputSchema).toMatchObject({ required: ["query"] });
  });

  it("returns text, uri and score for each match, using topK from config by default", async () => {
    const { index, calls } = fakeIndex([
      [{ id: "a", score: 0.9, metadata: { text: "alpha", uri: "file:///a.md" } }],
    ]);
    const tool = createRagSearchTool({
      index: () => index,
      topK: () => 3,
      status: statusWithVectors(),
    });
    const result = await tool.execute({ query: "what is alpha" }, {});
    expect(result).toEqual([{ text: "alpha", uri: "file:///a.md", score: 0.9 }]);
    expect(calls).toEqual([{ text: "what is alpha", topK: 3 }]);
  });

  it("uses top_k from the arguments when given", async () => {
    const { index, calls } = fakeIndex([[]]);
    const tool = createRagSearchTool({
      index: () => index,
      topK: () => 3,
      status: statusWithVectors(),
    });
    await tool.execute({ query: "q", top_k: 7 }, {});
    expect(calls[0]?.topK).toBe(7);
  });

  it("returns an error result and degrades vectors on an embedding mismatch, without throwing", async () => {
    const status = statusWithVectors();
    const { index } = fakeIndex([
      new Error('index "rag_default" was built with model old (dim 3)'),
    ]);
    const tool = createRagSearchTool({ index: () => index, topK: () => 5, status });
    const result = await tool.execute({ query: "q" }, {});
    expect(result).toEqual({
      error: expect.stringMatching(/^knowledge base unavailable: .*built with model old/),
    });
    expect(status.get("vectors")?.state).toBe("degraded");
  });

  it("recovers vectors to ok on the next successful query", async () => {
    const status = statusWithVectors();
    const { index } = fakeIndex([
      new Error("connection reset"),
      [{ id: "b", score: 0.5, metadata: { text: "beta", uri: "u" } }],
    ]);
    const tool = createRagSearchTool({ index: () => index, topK: () => 5, status });
    await tool.execute({ query: "q" }, {});
    expect(status.get("vectors")?.state).toBe("degraded");
    const result = await tool.execute({ query: "q" }, {});
    expect(result).toEqual([{ text: "beta", uri: "u", score: 0.5 }]);
    expect(status.get("vectors")?.state).toBe("ok");
  });

  it("masks credentials in the reason returned to the model", async () => {
    const { index } = fakeIndex([new Error("cannot reach postgres://user:secret@db:5432/x")]);
    const tool = createRagSearchTool({
      index: () => index,
      topK: () => 5,
      status: statusWithVectors(),
    });
    const result = await tool.execute({ query: "q" }, {});
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("reports unavailable when no index exists (embeddings not available)", async () => {
    const tool = createRagSearchTool({
      index: () => undefined,
      topK: () => 5,
      status: statusWithVectors(),
    });
    expect(await tool.execute({ query: "q" }, {})).toEqual({
      error: "knowledge base unavailable: embeddings are not available",
    });
  });

  it("rejects invalid arguments with an error result", async () => {
    const { index, calls } = fakeIndex([]);
    const tool = createRagSearchTool({
      index: () => index,
      topK: () => 5,
      status: statusWithVectors(),
    });
    expect(await tool.execute({}, {})).toEqual({
      error: expect.stringMatching(/^invalid arguments/),
    });
    expect(await tool.execute({ query: "q", top_k: 0 }, {})).toEqual({
      error: expect.stringMatching(/^invalid arguments/),
    });
    expect(calls).toHaveLength(0);
  });
});
