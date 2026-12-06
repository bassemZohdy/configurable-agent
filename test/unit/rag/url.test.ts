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

  describe("secret masking", () => {
    const SECRET_URL = "https://deploy:hunter2@docs.example.com/guide?sig=SECRET&lang=en";

    /** Every rendering of an error that could reach logs or the database. */
    function renderings(err: unknown): string[] {
      const error = err as Error;
      return [error.message, String(err), String(error.cause ?? "")];
    }

    it("renders the masked URL as the document uri and fetches the real one", async () => {
      const { fetch, calls } = fakeFetch(new Response("body"));
      const docs: string[] = [];
      for await (const doc of new UrlSource({ id: "web", url: SECRET_URL, fetch }).list()) {
        docs.push(doc.uri);
      }
      expect(docs).toHaveLength(1);
      expect(docs[0]).toContain("docs.example.com/guide");
      expect(docs[0]).not.toMatch(/SECRET|hunter2|deploy/);
      await loadFirst(new UrlSource({ id: "web", url: SECRET_URL, fetch }));
      expect(calls).toEqual([SECRET_URL]);
    });

    it("keeps secrets out of network error messages and causes", async () => {
      const fetch: FetchLike = () =>
        Promise.reject(new TypeError(`fetch failed for ${SECRET_URL}`));
      const err = await loadFirst(new UrlSource({ id: "web", url: SECRET_URL, fetch })).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      for (const text of renderings(err)) {
        expect(text).not.toMatch(/SECRET|hunter2/);
      }
      expect((err as Error).message).toContain("docs.example.com/guide");
    });

    it("keeps secrets out of the timeout error", async () => {
      const { fetch } = fakeFetch(
        (signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const source = new UrlSource({ id: "web", url: SECRET_URL, fetch, timeoutMs: 10 });
      const err = await loadFirst(source).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TimeoutError);
      for (const text of renderings(err)) {
        expect(text).not.toMatch(/SECRET|hunter2/);
      }
    });

    it("keeps secrets out of HTTP status errors", async () => {
      const { fetch } = fakeFetch(new Response("gone", { status: 500 }));
      const err = await loadFirst(new UrlSource({ id: "web", url: SECRET_URL, fetch })).catch(
        (e: unknown) => e,
      );
      for (const text of renderings(err)) {
        expect(text).not.toMatch(/SECRET|hunter2/);
      }
    });
  });

  describe("redirects", () => {
    const START = "https://docs.example.com/guide";

    /** Fake fetch that returns the scripted responses in order and records each call. */
    function scriptedFetch(responses: Response[]): {
      fetch: FetchLike;
      calls: string[];
      inits: (RequestInit | undefined)[];
    } {
      const calls: string[] = [];
      const inits: (RequestInit | undefined)[] = [];
      const fetch: FetchLike = (input, init) => {
        calls.push(String(input));
        inits.push(init);
        const next = responses[calls.length - 1];
        if (next === undefined) {
          return Promise.reject(new Error("unexpected extra request"));
        }
        return Promise.resolve(next);
      };
      return { fetch, calls, inits };
    }

    function redirect(location: string | null, status = 301): Response {
      const headers: Record<string, string> = {};
      if (location !== null) {
        headers.location = location;
      }
      return new Response(null, { status, headers });
    }

    const text = (body: string, extra: Record<string, string> = {}): Response =>
      new Response(body, { headers: { "content-type": "text/plain", ...extra } });

    it("requests with manual redirect handling", async () => {
      const { fetch, inits } = scriptedFetch([text("ok")]);
      await loadFirst(new UrlSource({ id: "web", url: START, fetch }));
      expect(inits[0]).toMatchObject({ redirect: "manual" });
    });

    it("follows a same-host redirect and reads the final response", async () => {
      const { fetch, calls } = scriptedFetch([redirect("/new-guide"), text("final body")]);
      expect(await loadFirst(new UrlSource({ id: "web", url: START, fetch }))).toBe("final body");
      expect(calls).toEqual([START, "https://docs.example.com/new-guide"]);
    });

    it("follows an http to https upgrade on the same host", async () => {
      const { fetch, calls } = scriptedFetch([
        redirect("https://docs.example.com/guide"),
        text("upgraded"),
      ]);
      const source = new UrlSource({ id: "web", url: "http://docs.example.com/guide", fetch });
      expect(await loadFirst(source)).toBe("upgraded");
      expect(calls[1]).toBe("https://docs.example.com/guide");
    });

    it("refuses a cross-host redirect without echoing the target", async () => {
      const { fetch, calls } = scriptedFetch([
        redirect("https://evil.example.net/steal?token=TARGETSECRET"),
      ]);
      const err = await loadFirst(new UrlSource({ id: "web", url: START, fetch })).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/cross-host redirect refused/);
      expect((err as Error).message).toContain(START);
      expect(String(err)).not.toMatch(/evil\.example\.net|TARGETSECRET/);
      expect(calls).toEqual([START]);
    });

    it("refuses a redirect to the cloud metadata address", async () => {
      const { fetch, calls } = scriptedFetch([
        redirect("http://169.254.169.254/latest/meta-data/"),
      ]);
      await expect(loadFirst(new UrlSource({ id: "web", url: START, fetch }))).rejects.toThrow(
        /cross-host redirect refused/,
      );
      expect(calls).toHaveLength(1);
    });

    it("refuses a redirect to a non-http protocol", async () => {
      const { fetch } = scriptedFetch([redirect("file:///etc/passwd")]);
      await expect(loadFirst(new UrlSource({ id: "web", url: START, fetch }))).rejects.toThrow(
        /unsupported protocol/,
      );
    });

    it("refuses a redirect without a Location header", async () => {
      const { fetch } = scriptedFetch([redirect(null, 302)]);
      await expect(loadFirst(new UrlSource({ id: "web", url: START, fetch }))).rejects.toThrow(
        /redirect without a Location header/,
      );
    });

    it("refuses a redirect loop", async () => {
      const { fetch } = scriptedFetch([redirect("/a"), redirect("/guide")]);
      await expect(loadFirst(new UrlSource({ id: "web", url: START, fetch }))).rejects.toThrow(
        /redirect loop detected/,
      );
    });

    it("detects a loop back to the configured URL written without a path", async () => {
      const { fetch, calls } = scriptedFetch([redirect("/"), redirect("/")]);
      const source = new UrlSource({
        id: "web",
        url: "https://docs.example.com",
        fetch,
        maxRedirects: 1,
      });
      await expect(loadFirst(source)).rejects.toThrow(/redirect loop detected/);
      expect(calls).toHaveLength(1);
    });

    it("detects a loop that differs only by a fragment", async () => {
      const { fetch } = scriptedFetch([redirect("/guide#top"), redirect("/guide")]);
      const source = new UrlSource({ id: "web", url: START, fetch, maxRedirects: 1 });
      await expect(loadFirst(source)).rejects.toThrow(/redirect loop detected/);
    });

    it("stops after the default of three redirects", async () => {
      const { fetch, calls } = scriptedFetch([
        redirect("/1"),
        redirect("/2"),
        redirect("/3"),
        redirect("/4"),
      ]);
      await expect(loadFirst(new UrlSource({ id: "web", url: START, fetch }))).rejects.toThrow(
        /too many redirects \(limit 3\)/,
      );
      expect(calls).toHaveLength(4);
    });

    it("honours a configured maxRedirects", async () => {
      const { fetch, calls } = scriptedFetch([redirect("/1"), text("late")]);
      await expect(
        loadFirst(new UrlSource({ id: "web", url: START, fetch, maxRedirects: 0 })),
      ).rejects.toThrow(/too many redirects \(limit 0\)/);
      expect(calls).toHaveLength(1);
    });

    it("applies the content type check to the final response", async () => {
      const { fetch } = scriptedFetch([
        redirect("/img"),
        text("png", { "content-type": "image/png" }),
      ]);
      await expect(loadFirst(new UrlSource({ id: "web", url: START, fetch }))).rejects.toThrow(
        /unsupported content type "image\/png"/,
      );
    });

    it("applies the body cap to the final response", async () => {
      const { fetch } = scriptedFetch([redirect("/big"), text("x".repeat(50))]);
      await expect(
        loadFirst(new UrlSource({ id: "web", url: START, fetch, maxBytes: 10 })),
      ).rejects.toThrow(/exceeds 10 bytes/);
    });

    it("rejects a non-positive maxRedirects", () => {
      expect(() => new UrlSource({ id: "web", url: START, maxRedirects: -1 })).toThrow(RangeError);
    });
  });
});
