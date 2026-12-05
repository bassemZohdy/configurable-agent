import { maskUrl, maskUrlsInText } from "../../core/mask.js";
import type { RagDocument, RagSource } from "../../core/ports.js";
import { StartupError, TimeoutError } from "../../core/resilience.js";
import { stripHtml } from "./html.js";

/** Signature of the fetch function, so tests can inject a fake. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Timeout used when the source does not configure one: 15 seconds. */
const DEFAULT_TIMEOUT_MS = 15_000;

/** Body cap used when the source does not configure one: 5 MiB. */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/** Media types, besides `text/*`, whose bodies are returned as text. */
const TEXTUAL_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/markdown",
  "application/yaml",
  "application/x-yaml",
]);

/** Media types whose bodies are HTML and go through {@link stripHtml}. */
const HTML_TYPES: ReadonlySet<string> = new Set(["text/html", "application/xhtml+xml"]);

/** Redirect statuses that carry a `Location` header the source may follow. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Redirects followed when the source does not configure a limit. */
const DEFAULT_MAX_REDIRECTS = 3;

/** Options for {@link UrlSource}. */
export interface UrlSourceOptions {
  /** Source id from `rag.sources[].id`. */
  id: string;
  /** URL from `rag.sources[].url`. */
  url: string;
  /** Fetch implementation. Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Time limit for the request and body read, in milliseconds. Defaults to 15 seconds. */
  timeoutMs?: number;
  /** Largest accepted response body, in bytes. Defaults to 5 MiB. */
  maxBytes?: number;
  /**
   * Redirects followed before the request fails. Each target must stay on the configured
   * host. Defaults to 3.
   */
  maxRedirects?: number;
}

/**
 * RAG source with one document per configured URL. Each `load()` fetches the URL again, so
 * runtime failures are retried by the ingest job rather than at startup.
 */
export class UrlSource implements RagSource {
  readonly id: string;
  readonly type = "url";
  /** Configured URL, used only for the fetch. Never rendered; see {@link label}. */
  private readonly url: string;
  /** Configured URL with secrets masked. The only form that appears in output. */
  private readonly label: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;

  /**
   * @param opts Source options.
   * @throws RangeError when `timeoutMs`, `maxBytes` or `maxRedirects` is not valid.
   */
  constructor(opts: UrlSourceOptions) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError(`timeoutMs must be a positive integer, got ${timeoutMs}`);
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
    }
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
      throw new RangeError(`maxRedirects must be a non-negative integer, got ${maxRedirects}`);
    }
    this.id = opts.id;
    this.url = opts.url;
    this.label = maskUrl(opts.url);
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.maxRedirects = maxRedirects;
  }

  /**
   * Validates the URL syntax and protocol only. Reachability is checked at load time.
   * @throws StartupError with setting `rag.sources[<id>].url` when the URL is invalid or
   *   does not use http or https.
   */
  async check(): Promise<void> {
    const setting = `rag.sources[${this.id}].url`;
    let parsed: URL;
    try {
      parsed = new URL(this.url);
    } catch {
      // The parser's message can echo the input, so it is not passed on.
      throw new StartupError("rag-sources", setting, new Error("not a valid URL"));
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new StartupError(
        "rag-sources",
        setting,
        new Error(`unsupported protocol ${parsed.protocol}`),
      );
    }
  }

  /** Yields the single document for the configured URL, identified by its masked form. */
  async *list(): AsyncIterable<RagDocument> {
    yield { uri: this.label, load: () => this.fetchText() };
  }

  /**
   * Fetches the URL and returns its body as text. HTML is converted to plain text.
   * Errors name only the masked URL; the underlying message is masked before it is kept.
   * @throws TimeoutError when the request exceeds `timeoutMs`.
   * @throws Error for a network error, a refused redirect, a non-2xx status, a non-textual
   *   content type or a body larger than `maxBytes`.
   */
  private async fetchText(): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new TimeoutError(`rag url ${this.label}`, this.timeoutMs));
    }, this.timeoutMs);
    try {
      return await this.request(controller.signal);
    } catch (err) {
      const reason: unknown = controller.signal.reason;
      if (controller.signal.aborted && reason instanceof TimeoutError) {
        throw reason;
      }
      const message = maskUrlsInText(describe(err));
      throw new Error(`rag url ${this.label}: ${message}`, { cause: new Error(message) });
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(signal: AbortSignal): Promise<string> {
    const response = await this.followRedirects(signal);
    if (!response.ok) {
      discard(response.body);
      throw new Error(`HTTP ${response.status}`);
    }
    const type = mediaType(response.headers.get("content-type"));
    if (type === undefined || !isTextual(type)) {
      discard(response.body);
      throw new Error(`unsupported content type "${type ?? "none"}"`);
    }
    checkDeclaredLength(response.headers.get("content-length"), this.maxBytes);
    const body = await readCapped(response, this.maxBytes);
    return HTML_TYPES.has(type) ? stripHtml(body) : body;
  }

  /**
   * Fetches the URL, following redirects by hand so each target is checked. A target must
   * use http or https and share the configured hostname; the port, path and scheme may change.
   * @param signal Abort signal for the whole chain.
   * @returns The first non-redirect response. Its body is still unread.
   * @throws Error when a target is refused, the hop limit is exceeded, a loop is found or a
   *   redirect has no `Location` header.
   */
  private async followRedirects(signal: AbortSignal): Promise<Response> {
    const configuredHost = new URL(this.url).hostname;
    const visited = new Set<string>([visitKey(this.url)]);
    let current = this.url;
    for (let hop = 0; ; hop++) {
      const response = await this.fetchFn(current, { signal, redirect: "manual" });
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      discard(response.body);
      if (hop >= this.maxRedirects) {
        throw new Error(`too many redirects (limit ${this.maxRedirects})`);
      }
      current = nextHop(response, current, configuredHost);
      const key = visitKey(current);
      if (visited.has(key)) {
        throw new Error("redirect loop detected");
      }
      visited.add(key);
    }
  }
}

/**
 * Key under which a URL is remembered for loop detection: the normalised form without the
 * fragment, which is never sent to the server, so `https://h` and `https://h/#x` are one page.
 * @param url Absolute URL.
 * @returns The comparison key.
 */
function visitKey(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}

/**
 * Resolves a redirect's `Location` against the current URL and checks it may be followed.
 * The error text never includes the target, because it may carry secrets.
 * @param response Redirect response.
 * @param base URL that produced the redirect.
 * @param configuredHost Hostname of the configured URL.
 * @returns The absolute target URL.
 * @throws Error when `Location` is missing or malformed, the scheme is not http or https, or
 *   the hostname differs from `configuredHost`.
 */
function nextHop(response: Response, base: string, configuredHost: string): string {
  const location = response.headers.get("location");
  if (location === null) {
    throw new Error("redirect without a Location header");
  }
  let target: URL;
  try {
    target = new URL(location, base);
  } catch {
    throw new Error("redirect Location is not a valid URL");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("redirect to unsupported protocol refused");
  }
  if (target.hostname !== configuredHost) {
    throw new Error("cross-host redirect refused");
  }
  return target.href;
}

/**
 * Extracts the lowercase media type from a Content-Type header.
 * @param header Header value, or null when absent.
 * @returns The media type without parameters, or undefined when there is none.
 */
function mediaType(header: string | null): string | undefined {
  const type = header?.split(";")[0]?.trim().toLowerCase();
  return type === undefined || type === "" ? undefined : type;
}

function isTextual(type: string): boolean {
  return (
    type.startsWith("text/") ||
    TEXTUAL_TYPES.has(type) ||
    type.endsWith("+json") ||
    type.endsWith("+xml")
  );
}

/**
 * Rejects early when the server declares a body larger than the cap.
 * @param header Content-Length value, or null when absent.
 * @param maxBytes Cap in bytes.
 * @throws Error when the declared length exceeds `maxBytes`.
 */
function checkDeclaredLength(header: string | null, maxBytes: number): void {
  const declared = header === null ? Number.NaN : Number(header);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`response exceeds ${maxBytes} bytes`);
  }
}

/**
 * Reads a response body as UTF-8 text, stopping once it exceeds the cap.
 * @param response Response whose body has not been read.
 * @param maxBytes Cap in bytes.
 * @returns The decoded body; empty when the response has no body.
 * @throws Error when the body exceeds `maxBytes`.
 */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      discard(reader);
      throw new Error(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

/**
 * Releases a body without waiting for it. Awaiting `cancel()` can block forever on a stream
 * that is tee'd, so the cancellation result is deliberately not awaited.
 * @param stream Body stream or reader to cancel; null is ignored.
 */
function discard(stream: { cancel(): Promise<void> } | null): void {
  stream?.cancel().catch(() => undefined);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
