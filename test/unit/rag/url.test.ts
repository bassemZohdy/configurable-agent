import { describe, expect, it } from "vitest";
import { type FetchLike, UrlSource } from "../../../src/adapters/rag/url.js";
import { StartupError, TimeoutError } from "../../../src/core/resilience.js";

const URL_VALUE = "https://docs.example.com/guide";

function fakeFetch(response: Response | ((signal: AbortSignal) => Promise<Response>)): {
  fetch: FetchLike;
  calls: string[];
} {
  const calls: string[] = [];
  const fetch: FetchLike = (input, init) => {
    calls.push(String(input));
    if (typeof response === "function") {
      return response(init?.signal ?? new AbortController().signal);
    }
    return Promise.resolve(response.clone());
  };
  return { fetch, calls };
}

async function loadFirst(source: UrlSource): Promise<string> {
  for await (const doc of source.list()) {
    return doc.load();
  }
  throw new Error("no document yielded");
}

describe("UrlSource", () => {
  describe("check", () => {
    it.each([
      ["https", "https://example.com/a"],
      ["http", "http://example.com/a"],
    ])("accepts %s URLs", async (_name, url) => {
      await expect(new UrlSource({ id: "web", url }).check()).resolves.toBeUndefined();
    });

    it("rejects a non-http protocol with a StartupError", async () => {
      const err = await new UrlSource({ id: "web", url: "ftp://example.com/a" })
        .check()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StartupError);
      expect(err).toMatchObject({ port: "rag-sources", setting: "rag.sources[web].url" });
    });

    it("rejects a value that is not a URL with a StartupError", async () => {
      await expect(new UrlSource({ id: "web", url: "not a url" }).check()).rejects.toBeInstanceOf(
        StartupError,
      );
    });
  });

  describe("list", () => {
    it("yields exactly one document named by the configured URL", async () => {
      const { fetch } = fakeFetch(new Response("body"));
      const docs = [];
      for await (const doc of new UrlSource({ id: "web", url: URL_VALUE, fetch }).list()) {
        docs.push(doc.uri);
      }
      expect(docs).toEqual([URL_VALUE]);
    });
  });

  describe("load", () => {
    it("fetches the URL with a signal and returns plain text bodies", async () => {
      const { fetch, calls } = fakeFetch(
        new Response("plain text", { headers: { "content-type": "text/plain" } }),
      );
      const text = await loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }));
      expect(text).toBe("plain text");
      expect(calls).toEqual([URL_VALUE]);
    });

    it("returns JSON bodies unchanged", async () => {
      const { fetch } = fakeFetch(
        new Response('{"a":1}', { headers: { "content-type": "application/json; charset=utf-8" } }),
      );
      expect(await loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }))).toBe('{"a":1}');
    });

    it("strips HTML when the content type is text/html", async () => {
      const page =
        "<html><head><style>p{}</style><script>x()</script></head><body><p>Hello &amp; <b>world</b></p></body></html>";
      const { fetch } = fakeFetch(
        new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }),
      );
      expect(await loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }))).toBe(
        "Hello & world",
      );
    });

    it("rejects a non-2xx response", async () => {
      const { fetch } = fakeFetch(
        new Response("gone", { status: 404, headers: { "content-type": "text/plain" } }),
      );
      await expect(loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }))).rejects.toThrow(
        /HTTP 404/,
      );
    });

    it("rejects a non-textual content type", async () => {
      const { fetch } = fakeFetch(
        new Response("binary", { headers: { "content-type": "image/png" } }),
      );
      await expect(loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }))).rejects.toThrow(
        /unsupported content type "image\/png"/,
      );
    });

    it("rejects a response without a content type", async () => {
      const { fetch } = fakeFetch(new Response(null, { status: 200 }));
      await expect(loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }))).rejects.toThrow(
        /unsupported content type "none"/,
      );
    });

    it("rejects with a TimeoutError when the fetch does not finish in time", async () => {
      const { fetch } = fakeFetch(
        (signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const source = new UrlSource({ id: "web", url: URL_VALUE, fetch, timeoutMs: 10 });
      await expect(loadFirst(source)).rejects.toBeInstanceOf(TimeoutError);
    });

    it("rejects when the declared content length exceeds the cap", async () => {
      const { fetch } = fakeFetch(
        new Response("ok", {
          headers: { "content-type": "text/plain", "content-length": "999" },
        }),
      );
      await expect(
        loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch, maxBytes: 10 })),
      ).rejects.toThrow(/exceeds 10 bytes/);
    });

    it("rejects when the streamed body exceeds the cap without a content length", async () => {
      const { fetch } = fakeFetch(
        new Response("x".repeat(50), { headers: { "content-type": "text/plain" } }),
      );
      await expect(
        loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch, maxBytes: 10 })),
      ).rejects.toThrow(/exceeds 10 bytes/);
    });

    it("wraps network errors with the URL", async () => {
      const fetch: FetchLike = () => Promise.reject(new Error("ECONNREFUSED"));
      await expect(loadFirst(new UrlSource({ id: "web", url: URL_VALUE, fetch }))).rejects.toThrow(
        `rag url ${URL_VALUE}: ECONNREFUSED`,
      );
    });
  });
});
