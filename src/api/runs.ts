/**
 * Routes for durable runs: start, read, pause, resume and cancel. Handlers call the run service
 * from `core/runs.ts` and map its typed errors to HTTP statuses. This module has no framework
 * imports, so the API layer stays independent of the agent framework.
 */
import { z } from "zod";
import {
  RunDrainingError,
  RunError,
  RunInputError,
  RunLimitError,
  RunNotFoundError,
  type RunService,
  RunStateError,
  type RunView,
} from "../core/runs.js";
import { HttpError, type HttpResult, type HttpServer, type RequestContext } from "./server.js";

/** Dependencies of the run routes. */
export interface RunRouteDeps {
  /** The run service that executes the requests. */
  runs: RunService;
}

/** Seconds a client should wait after a 503 from a draining service. */
const DRAIN_RETRY_AFTER_SECONDS = "5";

const RunIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "must be 1 to 128 characters of A-Z, a-z, 0-9, _ or -");
const MessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
});
const StartSchema = z.object({
  input: z.union([z.string().min(1), z.array(MessageSchema).min(1)]),
  run_id: RunIdSchema.optional(),
});
const ResumeSchema = z.object({ input: z.string().optional() });

/**
 * Registers the run routes under `/v1/runs`.
 * @param server Server to register the routes on.
 * @param deps Run service.
 * @throws Error when a route is already registered on the server.
 */
export function registerRunRoutes(server: HttpServer, deps: RunRouteDeps): void {
  const { runs } = deps;
  server.route(
    "POST",
    "/v1/runs",
    guard(async (ctx) => startRun(ctx, runs)),
  );
  server.route(
    "GET",
    "/v1/runs/:id",
    guard(async (ctx) => {
      const view = await runs.get(ctx.params.id ?? "");
      if (view === undefined) throw new RunNotFoundError(`no run with id "${ctx.params.id ?? ""}"`);
      return { status: 200, body: toBody(view) };
    }),
  );
  server.route(
    "POST",
    "/v1/runs/:id/pause",
    guard(async (ctx) => {
      const view = await runs.pause(ctx.params.id ?? "");
      return { status: 202, body: toBody(view) };
    }),
  );
  server.route(
    "POST",
    "/v1/runs/:id/resume",
    guard(async (ctx) => {
      const body = parseBody(ResumeSchema, ctx.body ?? {});
      const view = await runs.resume(ctx.params.id ?? "", { answer: body.input });
      return { status: 202, body: toBody(view) };
    }),
  );
  server.route(
    "POST",
    "/v1/runs/:id/cancel",
    guard(async (ctx) => {
      const view = await runs.cancel(ctx.params.id ?? "");
      return { status: 200, body: toBody(view) };
    }),
  );
}

/**
 * Starts a run from the request body. Answers 202 for a new run and 200 for an existing id.
 * @param ctx Request context.
 * @param runs Run service.
 * @returns The response.
 */
async function startRun(ctx: RequestContext, runs: RunService): Promise<HttpResult> {
  if (ctx.body === undefined) throw new HttpError(400, "request body is required", "bad_request");
  const body = parseBody(StartSchema, ctx.body);
  const messages =
    typeof body.input === "string" ? [{ role: "user" as const, content: body.input }] : body.input;
  const { run, created } = await runs.start({ messages, runId: body.run_id });
  return { status: created ? 202 : 200, body: toBody(run) };
}

/**
 * Validates a request body against a schema.
 * @param schema Schema the body must match.
 * @param body Parsed JSON body.
 * @returns The validated value.
 * @throws HttpError 400 when the body does not match.
 */
function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    throw new HttpError(400, `invalid request: ${detail}`, "bad_request");
  }
  return parsed.data;
}

/**
 * Wraps a handler so that run errors become HTTP errors with the right status.
 * @param handler The route handler.
 * @returns A handler that translates run errors and rethrows everything else.
 */
function guard(
  handler: (ctx: RequestContext) => Promise<HttpResult>,
): (ctx: RequestContext) => Promise<HttpResult> {
  return async (ctx) => {
    try {
      return await handler(ctx);
    } catch (err) {
      throw toHttpError(err);
    }
  };
}

/**
 * Maps a run error to the HTTP error it stands for. Other errors are returned unchanged so the
 * server answers them as internal errors.
 * @param err Thrown value.
 * @returns The HTTP error, or the original value.
 */
function toHttpError(err: unknown): unknown {
  if (!(err instanceof RunError)) return err;
  if (err instanceof RunNotFoundError) return new HttpError(404, err.message, "not_found");
  if (err instanceof RunStateError) return new HttpError(409, err.message, "conflict");
  if (err instanceof RunInputError) return new HttpError(400, err.message, "bad_request");
  if (err instanceof RunLimitError) {
    return new HttpError(429, err.message, "rate_limited", {
      "retry-after": String(err.retryAfterSeconds),
    });
  }
  if (err instanceof RunDrainingError) {
    return new HttpError(503, err.message, "service_unavailable", {
      "retry-after": DRAIN_RETRY_AFTER_SECONDS,
    });
  }
  return err;
}

/**
 * Converts a run view to the JSON shape of the API: snake_case field names, absent fields omitted.
 * @param view Run view.
 * @returns The JSON body.
 */
function toBody(view: RunView): Record<string, unknown> {
  return {
    id: view.id,
    status: view.status,
    output: view.output,
    error: view.error,
    question: view.question,
    waiting_reason: view.waitingReason,
    created_at: view.createdAt,
    updated_at: view.updatedAt,
    profile: view.profile,
  };
}
