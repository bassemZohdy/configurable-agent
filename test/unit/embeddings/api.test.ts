import { describe, expect, it, vi } from "vitest";
import { ApiEmbedder } from "../../../src/adapters/embeddings/api.js";
import { EmbeddingResponseError } from "../../../src/adapters/embeddings/batching.js";
import type { LlmProvider } from "../../../src/core/ports.js";

/** Builds a vector of `dim` numbers derived from a seed. */
function vec(seed: number, dim: number): number[] {
  return Array.from({ length: dim }, (_, i) => (seed + i) / 100);
}

/**
 * Builds a fake LlmProvider whose `embed` returns vectors of `dim` numbers and
 * records each call. Only `embed` and `health` are exercised by ApiEmbedder.
 */
function fakeProvider(dim = 16) {
  const embed = vi.fn(async (texts: string[]) => texts.map((t) => vec(t.length, dim)));
  const health = vi.fn(async () => undefined);
  const provider = { id: "fake", model: "m", embed, health } as unknown as LlmProvider;
  return { provider, embed, health };
}

describe("ApiEmbedder identity", () => {
  it("uses the api id and the configured model id", () => {
    const { provider } = fakeProvider();
    const embedder = new ApiEmbedder({ provider, modelId: "text-embedding-3-small" });
    expect(embedder.id).toBe("api");
    expect(embedder.modelId).toBe("text-embedding-3-small");
  });

  it("rejects an empty model id", () => {
    const { provider } = fakeProvider();
    expect(() => new ApiEmbedder({ provider, modelId: "" })).toThrow(/modelId/);
  });
});

describe("ApiEmbedder.embed", () => {
  it("returns an empty list without calling the API for empty input", async () => {
    const { provider, embed } = fakeProvider();
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.embed([])).resolves.toEqual([]);
    expect(embed).not.toHaveBeenCalled();
  });

  it("sends at most 64 inputs per request and preserves order", async () => {
    const { provider, embed } = fakeProvider();
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    const texts = Array.from({ length: 150 }, (_, i) => `text-${i}`);
    const out = await embedder.embed(texts);
    expect(embed.mock.calls.map(([batch]) => batch.length)).toEqual([64, 64, 22]);
    expect(out).toHaveLength(150);
    expect(out[0]).toEqual(vec("text-0".length, 16));
    expect(out[149]).toEqual(vec("text-149".length, 16));
  });

  it("rejects when the API returns fewer vectors than inputs", async () => {
    const provider = { embed: async () => [vec(1, 4)] } as unknown as LlmProvider;
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.embed(["a", "b"])).rejects.toBeInstanceOf(EmbeddingResponseError);
  });

  it("rejects ragged vectors within one response", async () => {
    const provider = {
      embed: async () => [vec(1, 4), vec(2, 5)],
    } as unknown as LlmProvider;
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.embed(["a", "b"])).rejects.toThrow(/has length 5, expected 4/);
  });

  it("rejects a dimension that changes between batches", async () => {
    let call = 0;
    const provider = {
      embed: async (texts: string[]) => {
        call += 1;
        return texts.map(() => vec(1, call === 1 ? 4 : 8));
      },
    } as unknown as LlmProvider;
    const embedder = new ApiEmbedder({ provider, modelId: "m", batchSize: 1 });
    await expect(embedder.embed(["a", "b"])).rejects.toThrow(/expected 4/);
  });

  it("rejects vectors that differ from the configured dimension", async () => {
    const { provider } = fakeProvider(16);
    const embedder = new ApiEmbedder({ provider, modelId: "m", dimension: 8 });
    await expect(embedder.embed(["a"])).rejects.toThrow(/expected 8/);
  });

  it("propagates provider errors", async () => {
    const provider = {
      embed: async () => {
        throw new Error("503 from upstream");
      },
    } as unknown as LlmProvider;
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.embed(["a"])).rejects.toThrow("503 from upstream");
  });
});

describe("ApiEmbedder.dimension", () => {
  it("returns the configured dimension without calling the API", async () => {
    const { provider, embed } = fakeProvider();
    const embedder = new ApiEmbedder({ provider, modelId: "m", dimension: 1536 });
    await expect(embedder.dimension()).resolves.toBe(1536);
    expect(embed).not.toHaveBeenCalled();
  });

  it("measures an unconfigured dimension once and caches it", async () => {
    const { provider, embed } = fakeProvider(24);
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.dimension()).resolves.toBe(24);
    await expect(embedder.dimension()).resolves.toBe(24);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("shares one measurement between concurrent callers", async () => {
    const { provider, embed } = fakeProvider(24);
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await Promise.all([embedder.dimension(), embedder.dimension()]);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("retries the measurement after a failure", async () => {
    let fail = true;
    const provider = {
      embed: async (texts: string[]) => {
        if (fail) {
          fail = false;
          throw new Error("timeout");
        }
        return texts.map(() => vec(1, 12));
      },
    } as unknown as LlmProvider;
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.dimension()).rejects.toThrow("timeout");
    await expect(embedder.dimension()).resolves.toBe(12);
  });
});

describe("ApiEmbedder.health", () => {
  it("delegates to the provider health check", async () => {
    const { provider, health } = fakeProvider();
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await embedder.health();
    expect(health).toHaveBeenCalledTimes(1);
  });

  it("propagates provider health failures", async () => {
    const provider = {
      embed: async () => [],
      health: async () => {
        throw new Error("unreachable");
      },
    } as unknown as LlmProvider;
    const embedder = new ApiEmbedder({ provider, modelId: "m" });
    await expect(embedder.health()).rejects.toThrow("unreachable");
  });
});
