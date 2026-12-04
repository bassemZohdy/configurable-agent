import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Logger } from "../core/ports.js";

/** What a handler returns; it is sent as JSON with `status`. */
export interface HttpResult {
  /** HTTP status code. */
  status: number;
  /** JSON-serialisable body; omitted for an empty response. */
  body?: unknown;
  /** Extra response headers. */
  headers?: Record<string, string>;
}

/** Everything a route handler receives for one request. */
export interface RequestContext {
  /** Untouched request. */
  req: IncomingMessage;
  /** Untouched response; a handler that writes to it must return void. */
  res: ServerResponse;
  /** Values of `:param` path segments, percent-decoded. */
  params: Record<string, string>;
  /** Parsed query string. */
  query: URLSearchParams;
  /** Parsed JSON body, or undefined when the request has no body or the route is raw. */
  body: unknown;
  /** Aborted when the client disconnects, the request times out, or the server forces a drain. */
  signal: AbortSignal;
  /** Identifier echoed as `x-request-id`. */
  requestId: string;
  /** Logger bound with the request id. */
  log: Logger;
}

/** A route handler. Return an {@link HttpResult}, or void after writing the response yourself. */
// biome-ignore lint/suspicious/noConfusingVoidType: void means the handler wrote the response itself
export type RouteHandler = (ctx: RequestContext) => Promise<HttpResult | void>;

/** Per-route behaviour flags. */
export interface RouteOptions {
  /** Skip bearer authentication. */
  public?: boolean;
  /** Pass the raw `req`/`res`: no body parsing, no timeout. Used for SSE and MCP. */
  raw?: boolean;
}

/** Options for {@link createHttpServer}. */
export interface HttpServerOptions {
  /** Logger for access and error logs. */
  logger: Logger;
  /** Authentication settings; the token itself is never logged. */
  auth: { disabled: boolean; token?: string };
  /** Request limits. */
  limits: { maxRequestBytes: number; requestTimeoutMs: number };
  /** Returns true while the process is shutting down. */
  isDraining?: () => boolean;
}

/** A running HTTP server with route registration and graceful drain. */
export interface HttpServer {
  /**
   * Registers a route. Duplicate method and path pairs are rejected.
   * @param method HTTP method, such as `GET`.
   * @param path Path with optional `:param` segments.
   * @param handler Request handler.
   * @param routeOpts Public and raw flags.
   * @throws Error when the path is malformed or already registered for the method.
   */
  route(method: string, path: string, handler: RouteHandler, routeOpts?: RouteOptions): void;
  /**
   * Starts listening.
   * @param port Port to bind; 0 picks an ephemeral port.
   * @param host Interface to bind; defaults to 0.0.0.0.
   * @returns The bound port.
   */
  listen(port: number, host?: string): Promise<{ port: number }>;
  /** Number of requests whose response has not finished yet. */
  inFlight(): number;
  /**
   * Stops accepting connections, waits up to `graceMs` for in-flight requests,
   * then aborts the rest and destroys their sockets.
   * @param graceMs Milliseconds to wait for in-flight requests.
   * @returns How many requests were forced to stop.
   */
  drain(graceMs: number): Promise<{ forced: number }>;
  /** Shuts the server down immediately; for tests. */
  close(): Promise<void>;
}

/**
 * An error with an HTTP status that handlers can throw. Its message is sent to the client.
 */
export class HttpError extends Error {
  /** HTTP status code to send. */
  readonly status: number;
  /** Machine-readable error code, such as `not_found`. */
  readonly code: string;
  /** Extra response headers, such as `Retry-After`. */
  readonly headers: Record<string, string>;

  /**
   * @param status HTTP status code to send.
   * @param message Client-facing message.
   * @param code Machine-readable code; defaults from the status.
   * @param headers Extra response headers.
   */
  constructor(status: number, message: string, code?: string, headers?: Record<string, string>) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code ?? DEFAULT_CODES[status] ?? `http_${status}`;
    this.headers = headers ?? {};
  }
}

const DEFAULT_CODES: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  404: "not_found",
  405: "method_not_allowed",
  413: "payload_too_large",
  415: "unsupported_media_type",
  500: "internal_error",
  503: "service_unavailable",
  504: "gateway_timeout",
};

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const BEARER_PATTERN = /^Bearer\s+(\S+)\s*$/i;
const JSON_MEDIA_TYPE = "application/json";
const DRAIN_RETRY_AFTER_SECONDS = "5";

/**
 * Writes a JSON response. Does nothing when the response has already ended.
 * @param res Response to write.
 * @param status HTTP status code.
 * @param body Value to serialise; undefined sends an empty body.
 * @param headers Extra response headers.
 * @throws TypeError when the body cannot be serialised as JSON.
 */
export function sendJson(
  res: ServerResponse,
  status: number,
  body?: unknown,
  headers?: Record<string, string>,
): void {
  if (res.writableEnded) {
    return;
  }
  const extra = headers ?? {};
  if (body === undefined) {
    res.writeHead(status, extra);
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...extra,
  });
  res.end(payload);
}

/** Handle returned by {@link startSse}. */
export interface SseStream {
  /** Writes one `data:` frame. Objects are JSON-encoded; strings are sent as-is. */
  send(data: unknown | string): void;
  /** Writes the `[DONE]` terminator and ends the response. */
  done(): void;
  /** True once the client has disconnected or the response has ended. */
  readonly closed: boolean;
}

/**
 * Starts a Server-Sent Events response and returns a writer for it.
 * @param res Response to stream into; it must not have been written yet.
 * @returns A stream handle.
 */
export function startSse(res: ServerResponse): SseStream {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  let disconnected = false;
  res.once("close", () => {
    disconnected = true;
  });
  const isClosed = (): boolean => disconnected || res.writableEnded;
  const write = (payload: string): void => {
    if (isClosed()) {
      return;
    }
    const frame = payload
      .split("\n")
      .map((line) => `data: ${line}`)
      .join("\n");
    res.write(`${frame}\n\n`);
  };
  return {
    send(data) {
      write(typeof data === "string" ? data : JSON.stringify(data));
    },
    done() {
      if (isClosed()) {
        return;
      }
      res.write("data: [DONE]\n\n");
      res.end();
    },
    get closed() {
      return isClosed();
    },
  };
}

/**
 * Creates an HTTP server with bearer auth, JSON body parsing, timeouts, request
 * ids, access logs and graceful drain. Built on `node:http` only.
 *
 * @param opts Logger, auth, limits and an optional draining probe.
 * @returns A server that has not started listening yet.
 * @throws Error when auth is enabled without a token, or a limit is not a positive integer.
 */
export function createHttpServer(opts: HttpServerOptions): HttpServer {
  return new ApiServer(opts);
}

interface Route {
  method: string;
  pattern: string[];
  handler: RouteHandler;
  isPublic: boolean;
  raw: boolean;
}

interface Match {
  route: Route;
  params: Record<string, string>;
}

/** Implementation behind {@link createHttpServer}. */
class ApiServer implements HttpServer {
  private readonly routes: Route[] = [];
  private readonly server: Server;
  private readonly logger: Logger;
  private readonly isDrainingProbe: () => boolean;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly authDigest: Buffer | undefined;
  private readonly active = new Map<ServerResponse, AbortController>();
  private readonly idleWaiters = new Set<() => void>();
  private draining = false;

  constructor(opts: HttpServerOptions) {
    assertPositiveInteger(opts.limits.maxRequestBytes, "limits.maxRequestBytes");
    assertPositiveInteger(opts.limits.requestTimeoutMs, "limits.requestTimeoutMs");
    if (!opts.auth.disabled && (opts.auth.token === undefined || opts.auth.token === "")) {
      throw new Error("auth is enabled but no token was configured");
    }
    this.logger = opts.logger;
    this.isDrainingProbe = opts.isDraining ?? (() => false);
    this.maxBytes = opts.limits.maxRequestBytes;
    this.timeoutMs = opts.limits.requestTimeoutMs;
    this.authDigest = opts.auth.disabled ? undefined : sha256(opts.auth.token ?? "");
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        this.logger.error("unhandled request failure", { error: describeError(err) });
      });
    });
  }

  route(method: string, path: string, handler: RouteHandler, routeOpts?: RouteOptions): void {
    if (!path.startsWith("/")) {
      throw new Error(`route path must start with "/": ${path}`);
    }
    const verb = method.toUpperCase();
    const pattern = path.split("/");
    const duplicate = this.routes.some((r) => r.method === verb && samePattern(r.pattern, pattern));
    if (duplicate) {
      throw new Error(`route already registered: ${verb} ${path}`);
    }
    this.routes.push({
      method: verb,
      pattern,
      handler,
      isPublic: routeOpts?.public ?? false,
      raw: routeOpts?.raw ?? false,
    });
  }

  listen(port: number, host = "0.0.0.0"): Promise<{ port: number }> {
    assertPort(port);
    return new Promise((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      this.server.once("error", onError);
      this.server.listen(port, host, () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        if (addr === null || typeof addr === "string") {
          reject(new Error("server listening on an unexpected address"));
          return;
        }
        resolve({ port: addr.port });
      });
    });
  }

  inFlight(): number {
    return this.active.size;
  }

  async drain(graceMs: number): Promise<{ forced: number }> {
    if (!Number.isFinite(graceMs) || graceMs < 0) {
      throw new RangeError(`graceMs must be a non-negative number, got ${graceMs}`);
    }
    this.draining = true;
    const stopped = new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    this.server.closeIdleConnections();
    await this.waitIdle(graceMs);
    const forced = this.active.size;
    for (const controller of this.active.values()) {
      controller.abort(new Error("server is shutting down"));
    }
    this.server.closeAllConnections();
    await stopped;
    return { forced };
  }

  async close(): Promise<void> {
    await this.drain(0);
  }

  /** Handles one request end to end. Never rejects; failures become responses or logs. */
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = pickRequestId(req.headers["x-request-id"]);
    const log = this.logger.child({ requestId });
    const controller = new AbortController();
    res.setHeader("x-request-id", requestId);
    this.track(req, res, controller, requestId);
    let timer: NodeJS.Timeout | undefined;
    try {
      const url = parseUrl(req.url);
      const match = this.match(req.method ?? "GET", url.pathname);
      this.checkAccess(match.route, req, log);
      if (!match.route.raw) {
        timer = this.armTimeout(res, controller);
      }
      const body = match.route.raw ? undefined : await this.readBody(req, controller.signal);
      const result = await match.route.handler({
        req,
        res,
        params: match.params,
        query: url.searchParams,
        body,
        signal: controller.signal,
        requestId,
        log,
      });
      if (result) {
        sendJson(res, result.status, result.body, result.headers);
      }
    } catch (err) {
      this.fail(res, err, log);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Registers the request in the in-flight set and logs it once it closes. */
  private track(
    req: IncomingMessage,
    res: ServerResponse,
    controller: AbortController,
    requestId: string,
  ): void {
    const started = performance.now();
    this.active.set(res, controller);
    res.once("close", () => {
      if (!res.writableFinished) {
        controller.abort(new Error("client disconnected"));
      }
      this.active.delete(res);
      if (this.active.size === 0) {
        this.notifyIdle();
      }
      this.logger.info("request", {
        requestId,
        method: req.method ?? "GET",
        path: safePathname(req.url),
        status: res.statusCode,
        durationMs: Math.round(performance.now() - started),
      });
    });
  }

  /** Finds the route for a method and path, or throws 404 or 405. */
  private match(method: string, pathname: string): Match {
    const actual = pathname.split("/");
    const allowed: string[] = [];
    for (const route of this.routes) {
      const params = matchPattern(route.pattern, actual);
      if (params === undefined) {
        continue;
      }
      if (route.method === method) {
        return { route, params };
      }
      allowed.push(route.method);
    }
    if (allowed.length > 0) {
      const allow = [...new Set(allowed)].sort().join(", ");
      throw new HttpError(405, "method not allowed for this path", undefined, { allow });
    }
    throw new HttpError(404, "no route matches this path");
  }

  /** Rejects non-public requests while draining or without a valid bearer token. */
  private checkAccess(route: Route, req: IncomingMessage, log: Logger): void {
    if (route.isPublic) {
      return;
    }
    if (this.draining || this.isDrainingProbe()) {
      throw new HttpError(503, "server is shutting down", "service_unavailable", {
        "retry-after": DRAIN_RETRY_AFTER_SECONDS,
        connection: "close",
      });
    }
    if (this.authDigest === undefined) {
      return;
    }
    const header = req.headers.authorization;
    const match = typeof header === "string" ? BEARER_PATTERN.exec(header) : null;
    const challenge = { "www-authenticate": "Bearer" };
    if (match?.[1] === undefined) {
      log.warn("auth rejected", { reason: "missing bearer token" });
      throw new HttpError(401, "missing or invalid bearer token", "unauthorized", challenge);
    }
    const provided = sha256(match[1]);
    if (!timingSafeEqual(provided, this.authDigest)) {
      log.warn("auth rejected", { reason: "token mismatch" });
      throw new HttpError(401, "missing or invalid bearer token", "unauthorized", challenge);
    }
  }

  /** Starts the request timeout that answers 504 and aborts the signal. */
  private armTimeout(res: ServerResponse, controller: AbortController): NodeJS.Timeout {
    return setTimeout(() => {
      controller.abort(new HttpError(504, "request timed out", "gateway_timeout"));
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 504, errorBody(504, "request timed out", "gateway_timeout"));
    }, this.timeoutMs);
  }

  /**
   * Reads and parses a JSON body. Returns undefined when there is no body.
   * @throws HttpError 415 for a non-JSON type, 413 when too large, 400 when invalid.
   */
  private async readBody(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
    if (!hasBody(req)) {
      return undefined;
    }
    if (mediaType(req) !== JSON_MEDIA_TYPE) {
      throw new HttpError(415, "Content-Type must be application/json", "unsupported_media_type");
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > this.maxBytes) {
      throw tooLarge(this.maxBytes);
    }
    const text = await collectBody(req, this.maxBytes, signal);
    if (text.length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(400, "request body is not valid JSON", "invalid_json");
    }
  }

  /** Turns a thrown value into a response, logging unexpected errors in full. */
  private fail(res: ServerResponse, err: unknown, log: Logger): void {
    if (res.writableEnded) {
      return;
    }
    if (err instanceof HttpError) {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, err.status, errorBody(err.status, err.message, err.code), err.headers);
      return;
    }
    log.error("handler failed", { error: describeError(err) });
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, 500, errorBody(500, "internal server error", "internal_error"));
  }

  /** Resolves when no requests are in flight, or after `ms` milliseconds. */
  private waitIdle(ms: number): Promise<void> {
    if (this.active.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.idleWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.idleWaiters.add(done);
    });
  }

  /** Wakes every waiter that is blocked on an idle server. */
  private notifyIdle(): void {
    for (const waiter of [...this.idleWaiters]) {
      waiter();
    }
  }
}

/**
 * Collects a request body, rejecting when it exceeds `maxBytes` or the signal aborts.
 * @returns The body decoded as UTF-8.
 */
export function collectBody(
  req: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        cleanup();
        reject(tooLarge(maxBytes));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onAbort = (): void => {
      cleanup();
      reject(new Error("request aborted while reading body"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Builds the OpenAI-shaped error body. */
function errorBody(status: number, message: string, code: string): Record<string, unknown> {
  return {
    error: {
      message,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      code,
    },
  };
}

/** Creates the 413 error for a body over the limit. */
function tooLarge(maxBytes: number): HttpError {
  return new HttpError(413, `request body exceeds ${maxBytes} bytes`, "payload_too_large", {
    connection: "close",
  });
}

/** Whether the request declares a body. */
function hasBody(req: IncomingMessage): boolean {
  const length = req.headers["content-length"];
  if (length !== undefined && Number(length) > 0) {
    return true;
  }
  return req.headers["transfer-encoding"] !== undefined;
}

/** The lower-cased media type of the request, without parameters. */
function mediaType(req: IncomingMessage): string | undefined {
  const raw = req.headers["content-type"];
  if (typeof raw !== "string") {
    return undefined;
  }
  return raw.split(";")[0]?.trim().toLowerCase();
}

/** Reuses a sane incoming request id, or generates a UUID. */
function pickRequestId(header: string | string[] | undefined): string {
  return typeof header === "string" && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
}

/** Parses the request URL against a dummy origin. */
function parseUrl(raw: string | undefined): URL {
  try {
    return new URL(raw ?? "/", "http://localhost");
  } catch {
    throw new HttpError(400, "malformed request URL", "bad_request");
  }
}

/** The pathname for logs, or a placeholder when the URL is malformed. */
function safePathname(raw: string | undefined): string {
  try {
    return new URL(raw ?? "/", "http://localhost").pathname;
  } catch {
    return "(malformed)";
  }
}

/**
 * Matches a route pattern against path segments.
 * @returns The decoded params, or undefined when the pattern does not match.
 * @throws HttpError 400 when a param segment is not valid percent-encoding.
 */
function matchPattern(pattern: string[], actual: string[]): Record<string, string> | undefined {
  if (pattern.length !== actual.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const want = pattern[i];
    const got = actual[i];
    if (want === undefined || got === undefined) {
      return undefined;
    }
    if (want.startsWith(":")) {
      if (got === "") {
        return undefined;
      }
      params[want.slice(1)] = decodeSegment(got);
    } else if (want !== got) {
      return undefined;
    }
  }
  return params;
}

/** Percent-decodes one path segment. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "malformed percent-encoding in path", "bad_request");
  }
}

/** Whether two path patterns are identical, segment for segment. */
function samePattern(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

/** SHA-256 digest, so tokens of any length compare as equal-length buffers. */
function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Turns an unknown thrown value into a loggable message and stack. */
function describeError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return err.stack === undefined
      ? { message: err.message }
      : { message: err.message, stack: err.stack };
  }
  return { message: String(err) };
}

/** Throws when a value is not a positive integer. */
function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
}

/** Throws when a value is not a TCP port. */
function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`port must be an integer between 0 and 65535, got ${port}`);
  }
}
