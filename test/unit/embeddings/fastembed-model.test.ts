import { describe, expect, it } from "vitest";
import { LOCAL_DIMENSION, LocalEmbedder } from "../../../src/adapters/embeddings/fastembed.js";

/**
 * Loads the real BGE-small-en-v1.5 model. It downloads about 35 MB on first use into the
 * fastembed cache, so it runs only when FASTEMBED_TEST=1 is set.
 */
describe.skipIf(process.env.FASTEMBED_TEST !== "1")("LocalEmbedder with the real model", () => {
  it("loads the model and produces 384-dimensional vectors", async () => {
    const embedder = new LocalEmbedder();
    await expect(embedder.dimension()).resolves.toBe(LOCAL_DIMENSION);
    const [vector] = await embedder.embed(["the quick brown fox"]);
    expect(vector).toHaveLength(LOCAL_DIMENSION);
    const [again] = await embedder.embed(["the quick brown fox"]);
    expect(again?.[0]).toBeCloseTo(vector?.[0] ?? Number.NaN, 6);
  }, 600_000);
});
