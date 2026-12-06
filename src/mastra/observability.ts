/**
 * Mastra traces exported over OTLP/HTTP. The exporter does not read the `OTEL_EXPORTER_OTLP_*`
 * variables, so the endpoint is passed explicitly: traces go to `<endpoint>/v1/traces` in
 * http/protobuf. Logs stay with the service's own OTLP log sink.
 *
 * Spans leave the process without prompts, tool payloads or credentials: {@link ContentRedactor}
 * drops model and tool input and output and masks credentialed URLs, and `SensitiveDataFilter`
 * redacts values under sensitive field names.
 */
import type { AnySpan, SpanOutputProcessor } from "@mastra/core/observability";
import { Observability, SensitiveDataFilter } from "@mastra/observability";
import { OtelExporter } from "@mastra/otel-exporter";
import { maskUrlsInText } from "../core/mask.js";

/** Name of the one Mastra observability instance. */
const INSTANCE = "otel";

/** Field names whose values are redacted, in addition to the filter's defaults. */
const SENSITIVE_FIELDS = [
  "password",
  "token",
  "secret",
  "key",
  "apikey",
  "api_key",
  "authorization",
  "bearer",
  "cookie",
];

/**
 * Removes payloads from each span before export and masks credentialed URLs in its string
 * attributes and metadata. Payloads are never exported, so there is no option to capture them.
 */
export class ContentRedactor implements SpanOutputProcessor {
  /** Processor name shown in Mastra diagnostics. */
  readonly name = "content-redactor";

  /**
   * Nothing is buffered, so there is nothing to release.
   *
   * @returns resolves at once
   */
  async shutdown(): Promise<void> {
    return undefined;
  }

  /**
   * Drops `input`, `output` and the agent `instructions` and `prompt` attributes from the span, masks URLs in its attribute, metadata and error
   * message strings, and drops error details and stack. The span is changed in place.
   *
   * @param span the span about to be exported
   * @returns the same span instance
   */
  process(span: AnySpan): AnySpan {
    const record = span as unknown as Record<string, unknown>;
    delete record.input;
    delete record.output;
    const attributes = record.attributes;
    if (isRecord(attributes)) {
      // The agent's instructions and prompt are text, like the payloads above, and are not exported.
      delete attributes.instructions;
      delete attributes.prompt;
    }
    for (const field of ["attributes", "metadata"]) {
      const value = record[field];
      if (isRecord(value)) {
        record[field] = maskStrings(value);
      }
    }
    const error = record.errorInfo;
    if (isRecord(error)) {
      const { details: _details, stack: _stack, ...rest } = error;
      record.errorInfo = maskStrings(rest);
    }
    return span;
  }
}

/**
 * Tells whether a value is a plain object.
 *
 * @param value any value
 * @returns true for a non-null object that is not an array
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns a copy of an object with every string value passed through {@link maskUrlsInText}.
 * Nested objects are handled the same way; other values are kept.
 *
 * @param value attributes or metadata
 * @returns the masked copy
 */
function maskStrings(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      out[key] = maskUrlsInText(item);
    } else if (isRecord(item)) {
      out[key] = maskStrings(item);
    } else {
      out[key] = item;
    }
  }
  return out;
}

/**
 * Builds the Mastra observability entry point that exports traces to an OTLP collector.
 *
 * @param opts the collector base URL and the service name reported on each span
 * @returns the observability object to pass to `new Mastra({ observability })`
 * @throws Error when the endpoint is empty
 */
export function buildTraceObservability(opts: {
  endpoint: string;
  serviceName: string;
}): Observability {
  const base = opts.endpoint.replace(/\/+$/, "");
  if (base.length === 0) {
    throw new Error("trace export needs a collector endpoint");
  }
  return new Observability({
    configs: {
      [INSTANCE]: {
        serviceName: opts.serviceName,
        // Given explicitly, so the built-in filter is not applied on its own: it is added here.
        spanOutputProcessors: [
          new ContentRedactor(),
          new SensitiveDataFilter({ sensitiveFields: SENSITIVE_FIELDS }),
        ],
        exporters: [
          new OtelExporter({
            provider: {
              custom: {
                protocol: "http/protobuf",
                endpoints: { traces: `${base}/v1/traces` },
              },
            },
            signals: { traces: true, logs: false },
          }),
        ],
      },
    },
  });
}
