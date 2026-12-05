import { describe, expect, it, vi } from "vitest";
import { ApiEmbedder } from "../../../src/adapters/embeddings/api.js";
import { LocalEmbedder } from "../../../src/adapters/embeddings/fastembed.js";
import { createEmbedder, describeEmbeddings } from "../../../src/adapters/embeddings/index.js";
import { type Config, ConfigSchema } from "../../../src/config/schema.js";
import type { LlmProvider } from "../../../src/core/ports.js";

/** Builds a validated configuration with the given embeddings section. */
function configWith(embeddings?: Record<string, unknown>): Config {
  return ConfigSchema.parse({
    auth: { disabled: true },
    ...(embeddings === undefined ? {} : { embeddings }),
  });
}

const API = {
  api: {
    baseUrl: "https://emb.example.com/v1",
    model: "text-embedding-test",
    apiKey: "sk-secret-value",
    dimension: 512,
  },
};

/** Fake provider factory that records the endpoints it was built for. */
function recordingFactory() {
  const endpoints: unknown[] = [];
  const makeProvider = vi.fn((endpoint: unknown) => {
    endpoints.push(endpoint);
    return { id: "fake", model: "m" } as unknown as LlmProvider;
  });
  return { makeProvider, endpoints };
}

describe("createEmbedder", () => {
  it("chooses the local embedder when no embeddings api is configured", () => {
    const { makeProvider } = recordingFactory();
    const embedder = createEmbedder(configWith(), { makeProvider });
    expect(embedder).toBeInstanceOf(LocalEmbedder);
    expect(makeProvider).not.toHaveBeenCalled();
  });

  it("chooses the local embedder when the embeddings section is empty", () => {
    const { makeProvider } = recordingFactory();
    const embedder = createEmbedder(configWith({}), { makeProvider });
    expect(embedder).toBeInstanceOf(LocalEmbedder);
  });

  it("chooses the API embedder and builds the provider from the configured endpoint", async () => {
    const { makeProvider, endpoints } = recordingFactory();
    const embedder = createEmbedder(configWith(API), { makeProvider });
    expect(embedder).toBeInstanceOf(ApiEmbedder);
    expect(embedder.modelId).toBe("text-embedding-test");
    expect(endpoints).toEqual([
      {
        baseUrl: "https://emb.example.com/v1",
        model: "text-embedding-test",
        apiKey: "sk-secret-value",
      },
    ]);
    await expect(embedder.dimension()).resolves.toBe(512);
  });
});

describe("describeEmbeddings", () => {
  it("describes the local model when no API is configured", () => {
    expect(describeEmbeddings(configWith())).toEqual({
      desired: "local:fastembed/bge-small-en-v1.5",
      active: "local:fastembed/bge-small-en-v1.5",
    });
  });

  it("describes the API model and endpoint without the API key", () => {
    const described = describeEmbeddings(configWith(API));
    expect(described.desired).toBe("api:text-embedding-test@https://emb.example.com/v1");
    expect(described.active).toBe(described.desired);
    expect(JSON.stringify(described)).not.toContain("sk-secret-value");
  });

  it("masks credentials inside the endpoint URL", () => {
    // The schema rejects credentials in baseUrl, so build the object directly to test the
    // defensive masking in describeEmbeddings.
    const config = configWith(API);
    const leaky = {
      ...config,
      embeddings: { api: { ...API.api, baseUrl: "https://user:pw123@emb.example.com/v1" } },
    } as unknown as Config;
    const described = describeEmbeddings(leaky);
    expect(described.desired).not.toContain("pw123");
    expect(described.desired).toContain("emb.example.com");
  });
});
