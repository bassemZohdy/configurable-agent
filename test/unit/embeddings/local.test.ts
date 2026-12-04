import { describe, expect, it } from "vitest";
import { EmbeddingResponseError } from "../../../src/adapters/embeddings/batching.js";
import {
  LOCAL_DIMENSION,
  LOCAL_MODEL_ID,
  LocalEmbedder,
} from "../../../src/adapters/embeddings/fastembed.js";

/** Builds a vector of `dim` numbers derived from a seed, so order can be checked. */
function vec(seed: number, dim: number = LOCAL_DIMENSION): number[] {
  return Array.from({ length: dim }, (_, i) => (seed + i) / 1000);
}

/** Fake embed function that records every call and returns one vector per text. */
function fakeEmbed(dim: number = LOCAL_DIMENSION) {
  const calls: string[][] = [];
  const embed = async (texts: string[]): Promise<number[][]> => {
    calls.push([...texts]);
    return texts.map((text) => vec(text.length, dim));
  };
  return { calls, embed };
}

describe("LocalEmbedder identity", () => {
  it("exposes the local id and the fastembed model id", () => {
    const embedder = new LocalEmbedder({ embed: fakeEmbed().embed });
    expect(embedder.id).toBe("local");
    expect(embedder.modelId).toBe("fastembed/bge-small-en-v1.5");
    expect(LOCAL_MODEL_ID).toBe("fastembed/bge-small-en-v1.5");
  });
});

describe("LocalEmbedder.embed", () => {
  it("returns an empty list without loading the model for empty input", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed });
    await expect(embedder.embed([])).resolves.toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });

  it("splits inputs into batches of the configured size and keeps input order", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed, batchSize: 2 });
    const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
    const out = await embedder.embed(texts);
    expect(fake.calls.map((batch) => batch.length)).toEqual([2, 2, 1]);
    expect(out).toEqual(texts.map((text) => vec(text.length)));
  });

  it("defaults to batches of 32 inputs", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed });
    await embedder.embed(Array.from({ length: 70 }, (_, i) => `t${i}`));
    expect(fake.calls.map((batch) => batch.length)).toEqual([32, 32, 6]);
  });

  it("rejects a batch that returns the wrong number of vectors", async () => {
    const embedder = new LocalEmbedder({
      embed: async () => [vec(1)],
    });
    await expect(embedder.embed(["x", "y"])).rejects.toBeInstanceOf(EmbeddingResponseError);
  });

  it("rejects vectors of the wrong length", async () => {
    const embedder = new LocalEmbedder({ embed: async (texts) => texts.map(() => vec(1, 8)) });
    await expect(embedder.embed(["x"])).rejects.toThrow(/expected 384/);
  });

  it("rejects non-finite values", async () => {
    const bad = vec(1);
    bad[3] = Number.NaN;
    const embedder = new LocalEmbedder({ embed: async () => [bad] });
    await expect(embedder.embed(["x"])).rejects.toThrow(/non-finite/);
  });

  it("propagates model-loading failures", async () => {
    const embedder = new LocalEmbedder({
      embed: async () => {
        throw new Error("download failed");
      },
    });
    await expect(embedder.embed(["x"])).rejects.toThrow("download failed");
  });

  it("rejects a batch size that is not a positive integer at construction", () => {
    expect(() => new LocalEmbedder({ embed: fakeEmbed().embed, batchSize: 0 })).toThrow(RangeError);
  });
});

describe("LocalEmbedder.dimension", () => {
  it("returns 384 after one verifying embed", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed });
    await expect(embedder.dimension()).resolves.toBe(384);
    expect(fake.calls).toHaveLength(1);
  });

  it("does not embed again on later calls", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed });
    await embedder.dimension();
    await embedder.dimension();
    expect(fake.calls).toHaveLength(1);
  });

  it("shares one verification between concurrent callers", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed });
    const [a, b] = await Promise.all([embedder.dimension(), embedder.dimension()]);
    expect([a, b]).toEqual([384, 384]);
    expect(fake.calls).toHaveLength(1);
  });

  it("rejects when the model produces a different dimension", async () => {
    const embedder = new LocalEmbedder({ embed: fakeEmbed(768).embed });
    await expect(embedder.dimension()).rejects.toThrow(/expected 384/);
  });

  it("retries verification after a failed attempt", async () => {
    let fail = true;
    const embedder = new LocalEmbedder({
      embed: async (texts) => {
        if (fail) {
          fail = false;
          throw new Error("transient");
        }
        return texts.map(() => vec(1));
      },
    });
    await expect(embedder.dimension()).rejects.toThrow("transient");
    await expect(embedder.dimension()).resolves.toBe(384);
  });
});

describe("LocalEmbedder.health", () => {
  it("resolves when a short string embeds to the expected dimension", async () => {
    const fake = fakeEmbed();
    const embedder = new LocalEmbedder({ embed: fake.embed });
    await expect(embedder.health()).resolves.toBeUndefined();
    expect(fake.calls).toHaveLength(1);
  });

  it("rejects when the embed call fails", async () => {
    const embedder = new LocalEmbedder({
      embed: async () => {
        throw new Error("no model");
      },
    });
    await expect(embedder.health()).rejects.toThrow("no model");
  });
});
