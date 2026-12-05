/**
 * OTLP log export and the startup reachability check. Logs keep going to stdout; when an
 * endpoint is configured each record is also exported over OTLP/HTTP (protobuf). Export
 * failures degrade the `telemetry` capability and never reach the caller.
 */
import type { ExportResult } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import { maskUrlsInText } from "../../core/mask.js";
import type { LogFields, Logger, LogLevel } from "../../core/ports.js";
import { StartupError } from "../../core/resilience.js";
import type { StatusRegistry } from "../../core/status.js";

/** Name of the setting reported when the endpoint is unreachable. */
const SETTING = "OTEL_EXPORTER_OTLP_ENDPOINT";
/** Path of the OTLP logs signal, appended to the configured endpoint. */
const LOGS_PATH = "/v1/logs";
/** Time limit for the startup reachability request. Not a schema setting; any status counts as reachable. */
export const OTLP_CHECK_TIMEOUT_MS = 2000;
/** Time limit for one export request. Not a schema setting; the batch processor retries on the next tick. */
const EXPORT_TIMEOUT_MS = 5000;
/** Delay between batch exports. Not a schema setting; flushing on shutdown covers the tail. */
const SCHEDULE_DELAY_MS = 1000;
/** Time limit for flushing on shutdown when the caller does not give one. */
export const OTLP_FLUSH_TIMEOUT_MS = 3000;
/** OpenTelemetry severity numbers for each agent level. */
const SEVERITY: Record<LogLevel, { number: number; text: string }> = {
  debug: { number: 5, text: "DEBUG" },
  info: { number: 9, text: "INFO" },
  warn: { number: 13, text: "WARN" },
  error: { number: 17, text: "ERROR" },
};
/** Rank of each level, used to drop records below the configured level. */
const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
/** Capability reported by this module. */
const CAPABILITY = "telemetry";

/** Options for {@link checkOtlpReachable}. */
export interface ReachabilityOptions {
  /** Time limit for the request, in milliseconds. */
  timeoutMs?: number;
  /** Fetch implementation, for tests. */
  fetch?: typeof fetch;
}

/**
 * Checks that the OTLP endpoint answers over HTTP. Any HTTP status counts as reachable; a
 * refused connection, a DNS failure or a timeout does not.
 *
 * @param endpoint base URL of the OTLP collector (the `OTEL_EXPORTER_OTLP_ENDPOINT` value)
 * @param opts timeout and fetch override
 * @returns resolves when the endpoint answered with any status
 * @throws StartupError with port `telemetry` and setting `OTEL_EXPORTER_OTLP_ENDPOINT`
 */
export async function checkOtlpReachable(
  endpoint: string,
  opts: ReachabilityOptions = {},
): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  try {
    const response = await doFetch(endpoint, {
      method: "GET",
      signal: AbortSignal.timeout(opts.timeoutMs ?? OTLP_CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel();
  } catch (cause) {
    throw new StartupError("telemetry", SETTING, cause);
  }
}

/** Options for {@link OtlpLogSink}. */
export interface OtlpLogSinkOptions {
  /** Collector base URL; the logs path is appended. */
  endpoint: string;
  /** Value of the `service.name` resource attribute. */
  serviceName: string;
  /** Minimum level exported. */
  level: LogLevel;
  /** Registry that receives the `telemetry` capability. */
  status: StatusRegistry;
  /** Replaces the OTLP exporter, for tests. */
  exporter?: LogRecordExporter;
  /** Time limit for flushing on shutdown, in milliseconds. */
  flushTimeoutMs?: number;
}

/**
 * Exports log records over OTLP/HTTP. Records are batched by the SDK. The sink reports
 * export failures as a degraded `telemetry` capability (reason recorded once) and clears it
 * on the next successful export.
 */
export class OtlpLogSink {
  private readonly provider: LoggerProvider;
  private readonly otelLogger: ReturnType<LoggerProvider["getLogger"]>;
  private level: LogLevel;
  private readonly status: StatusRegistry;
  private readonly flushTimeoutMs: number;

  /**
   * @param opts endpoint, level, status registry and optional exporter
   */
  constructor(opts: OtlpLogSinkOptions) {
    this.level = opts.level;
    this.status = opts.status;
    this.flushTimeoutMs = opts.flushTimeoutMs ?? OTLP_FLUSH_TIMEOUT_MS;
    const exporter = new ReportingExporter(
      opts.exporter ??
        new OTLPLogExporter({
          url: `${opts.endpoint.replace(/\/+$/, "")}${LOGS_PATH}`,
          timeoutMillis: EXPORT_TIMEOUT_MS,
        }),
      (ok, reason) => this.report(ok, reason),
    );
    this.provider = new LoggerProvider({
      resource: resourceFromAttributes({ "service.name": opts.serviceName }),
      processors: [
        new BatchLogRecordProcessor({
          exporter,
          scheduledDelayMillis: SCHEDULE_DELAY_MS,
          exportTimeoutMillis: EXPORT_TIMEOUT_MS,
        }),
      ],
    });
    this.otelLogger = this.provider.getLogger("configurable-agent");
  }

  /**
   * Changes the minimum level exported. Applies to records emitted after the call.
   *
   * @param level the new minimum level
   */
  setLevel(level: LogLevel): void {
    this.level = level;
  }

  /**
   * Queues one record for export. Records below the sink level are dropped. Never throws.
   *
   * @param level severity of the record
   * @param msg message
   * @param fields structured fields, exported as attributes
   */
  emit(level: LogLevel, msg: string, fields: LogFields = {}): void {
    if (RANK[level] < RANK[this.level]) {
      return;
    }
    try {
      this.otelLogger.emit({
        timestamp: Date.now(),
        severityNumber: SEVERITY[level].number,
        severityText: SEVERITY[level].text,
        body: msg,
        attributes: toAttributes(fields),
      });
    } catch (error) {
      this.report(false, error);
    }
  }

  /**
   * Exports everything queued so far, giving up after the flush timeout.
   *
   * @returns resolves when the flush finished or the timeout passed
   */
  async flush(): Promise<void> {
    await withDeadline(this.provider.forceFlush(), this.flushTimeoutMs).catch(() => undefined);
  }

  /**
   * Flushes, then shuts the provider down. Gives up after the flush timeout.
   *
   * @returns resolves once shutdown finished or the timeout passed
   */
  async shutdown(): Promise<void> {
    await withDeadline(this.provider.shutdown(), this.flushTimeoutMs).catch(() => undefined);
  }

  /**
   * Records the outcome of one export in the `telemetry` capability.
   *
   * @param ok whether the export succeeded
   * @param reason the failure, when not ok
   */
  private report(ok: boolean, reason: unknown): void {
    if (ok) {
      this.status.recover(CAPABILITY);
      return;
    }
    const text = reason instanceof Error ? reason.message : String(reason);
    this.status.degrade(CAPABILITY, `otlp export failed: ${maskUrlsInText(text)}`);
  }
}

/** Wraps an exporter and reports each batch result to a callback. */
class ReportingExporter implements LogRecordExporter {
  /**
   * @param inner the exporter that does the work
   * @param onResult receives success or the error of each batch
   */
  constructor(
    private readonly inner: LogRecordExporter,
    private readonly onResult: (ok: boolean, reason: unknown) => void,
  ) {}

  /**
   * Exports one batch and reports its outcome.
   *
   * @param logs records to export
   * @param resultCallback completion callback of the SDK
   */
  export(logs: ReadableLogRecord[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(logs, (result) => {
      this.onResult(result.code === 0, result.error);
      resultCallback(result);
    });
  }

  /** @returns resolves once the inner exporter shut down */
  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  /** @returns resolves once the inner exporter flushed */
  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }
}

/**
 * Wraps a logger so each record is also queued on the OTLP sink. Children inherit the sink.
 *
 * @param base the stdout logger
 * @param sink the OTLP sink
 * @param level the sink level, used to drop records before they reach the sink
 * @returns a logger with the same interface
 */
export function withOtlpSink(base: Logger, sink: OtlpLogSink, level: LogLevel): Logger {
  const forward = (lvl: LogLevel) => (msg: string, fields?: LogFields) => {
    (base as Logger)[lvl](msg, fields);
    sink.emit(lvl, msg, fields ?? {});
  };
  return {
    debug: forward("debug"),
    info: forward("info"),
    warn: forward("warn"),
    error: forward("error"),
    child: (fields) => withOtlpSink(base.child(fields), sink, level),
    setLevel: (next) => {
      base.setLevel(next);
      sink.setLevel(next);
    },
  };
}

/**
 * Converts record fields into OTLP attributes. Nested values become JSON text.
 *
 * @param fields the structured fields of one record
 * @returns flat attribute map
 */
function toAttributes(fields: LogFields): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    out[key] =
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? value
        : safeJson(value);
  }
  return out;
}

/**
 * Serialises a value to JSON, falling back to its string form.
 *
 * @param value any value
 * @returns JSON text, or the string form when serialisation fails
 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Rejects when `promise` does not settle within `ms`. The timer is cleared either way.
 *
 * @param promise the work to wait for
 * @param ms the time limit in milliseconds
 * @returns the promise result, or a rejection on timeout
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
