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
}

/**
 * RAG source with one document per configured URL. Each `load()` fetches the URL again, so
 * runtime failures are retried by the ingest job rather than at startup.
 */
export class UrlSource implements RagSource {
  readonly id: string;
  readonly type = "url";
  private readonly url: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  /**
   * @param opts Source options.
   * @throws RangeError when `timeoutMs` or `maxBytes` is not a positive integer.
   */
  constructor(opts: UrlSourceOptions) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError(`timeoutMs must be a positive integer, got ${timeoutMs}`);
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
    }
    this.id = opts.id;
    this.url = opts.url;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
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
    } catch (err) {
      throw new StartupError("rag-sources", setting, err);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new StartupError(
        "rag-sources",
        setting,
        new Error(`unsupported protocol ${parsed.protocol}`),
      );
    }
  }

  /** Yields the single document for the configured URL. */
  async *list(): AsyncIterable<RagDocument> {
    yield { uri: this.url, load: () => this.fetchText() };
  }

  /**
   * Fetches the URL and returns its body as text. HTML is converted to plain text.
   * @throws TimeoutError when the request exceeds `timeoutMs`.
   * @throws Error for a network error, a non-2xx status, a non-textual content type or a
   *   body larger than `maxBytes`.
   */
  private async fetchText(): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new TimeoutError(`rag url ${this.url}`, this.timeoutMs));
    }, this.timeoutMs);
    try {
      return await this.request(controller.signal);
    } catch (err) {
      const reason: unknown = controller.signal.reason;
      if (controller.signal.aborted && reason instanceof TimeoutError) {
        throw reason;
      }
      throw new Error(`rag url ${this.url}: ${describe(err)}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(signal: AbortSignal): Promise<string> {
    const response = await this.fetchFn(this.url, { signal });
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
