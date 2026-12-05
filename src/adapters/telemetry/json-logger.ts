import { maskUrlsInText } from "../../core/mask.js";
import type { LogFields, Logger, LogLevel } from "../../core/ports.js";

/** Options for {@link createJsonLogger}. */
export interface JsonLoggerOptions {
  /** Minimum level to emit. */
  level: LogLevel;
  /** Receives each JSON line without a trailing newline. Defaults to writing to stdout with one. */
  write?: (line: string) => void;
  /** Fields added to every record. */
  base?: LogFields;
  /** Returns the timestamp for each record. Defaults to the current time. */
  now?: () => Date;
}

/** Shared by a logger and all its children, so `setLevel` reaches every one of them. */
interface SharedState {
  level: LogLevel;
  write: (line: string) => void;
  now: () => Date;
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const RESERVED_KEYS = ["ts", "level", "msg"] as const;
const SECRET_KEY = /authorization|api[-_]?key|token|password|secret/i;
const REDACTED = "***";

/**
 * Creates a logger that writes one JSON object per line.
 *
 * Each record is `{ ts, level, msg, ...base, ...fields }`; `ts`, `level` and `msg`
 * cannot be overwritten by fields. Errors serialize as `{ name, message, stack }`.
 * Keys matching a secret pattern are written as `***` at any depth. Circular
 * references, BigInt values and throwing getters are replaced rather than raising.
 * A failing `write` is reported on stderr and never thrown into the caller.
 *
 * @param opts Level, writer, base fields and clock.
 * @returns A logger whose children share its level.
 * @throws RangeError when `level` is not a known level.
 */
export function createJsonLogger(opts: JsonLoggerOptions): Logger {
  assertLevel(opts.level);
  const shared: SharedState = {
    level: opts.level,
    write: opts.write ?? writeToStdout,
    now: opts.now ?? (() => new Date()),
  };
  return buildLogger(shared, { ...(opts.base ?? {}) });
}

/**
 * Builds a logger bound to shared state and a fixed set of base fields.
 * @param shared Level, writer and clock shared with the root logger.
 * @param base Fields added to every record from this logger.
 * @returns The logger.
 */
function buildLogger(shared: SharedState, base: LogFields): Logger {
  const emit = (level: LogLevel, msg: string, fields?: LogFields): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[shared.level]) {
      return;
    }
    const line = formatRecord(shared.now, level, msg, base, fields ?? {});
    try {
      shared.write(line);
    } catch (err) {
      process.stderr.write(`json-logger: write failed: ${describe(err)}\n`);
    }
  };
  return {
    debug: (msg, f) => emit("debug", msg, f),
    info: (msg, f) => emit("info", msg, f),
    warn: (msg, f) => emit("warn", msg, f),
    error: (msg, f) => emit("error", msg, f),
    child: (f) => buildLogger(shared, { ...base, ...f }),
    setLevel: (l) => {
      assertLevel(l);
      shared.level = l;
    },
  };
}

/**
 * Serializes one record. Never throws: on an unexpected failure it emits a minimal
 * record that says what went wrong.
 * @param now Clock for the timestamp.
 * @param level Record level.
 * @param msg Record message.
 * @param base Logger base fields.
 * @param fields Per-call fields.
 * @returns The JSON line without a newline.
 */
function formatRecord(
  now: () => Date,
  level: LogLevel,
  msg: string,
  base: LogFields,
  fields: LogFields,
): string {
  try {
    const merged: LogFields = { ...base, ...fields };
    for (const key of RESERVED_KEYS) {
      delete merged[key];
    }
    const record = { ts: now().toISOString(), level, msg, ...merged };
    return JSON.stringify(sanitizeValue(record, new Set<object>()));
  } catch (err) {
    return JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      logError: `could not serialize record: ${describe(err)}`,
    });
  }
}

/**
 * Converts a value into JSON-safe form: redacts secret keys, expands errors, replaces
 * cycles and BigInt, and contains throwing property access per property.
 * @param value Value to convert.
 * @param path Objects currently being converted, used to detect cycles.
 * @returns A value that `JSON.stringify` can encode.
 */
function sanitizeValue(value: unknown, path: Set<object>): unknown {
  try {
    return convert(value, path);
  } catch (err) {
    return `[Unserializable: ${describe(err)}]`;
  }
}

/**
 * Performs the conversion behind {@link sanitizeValue} for one value.
 * @param value Value to convert.
 * @param path Objects currently being converted.
 * @returns The converted value.
 */
function convert(value: unknown, path: Set<object>): unknown {
  switch (typeof value) {
    case "string":
      return maskText(value);
    case "bigint":
      return value.toString();
    case "function":
      return `[Function ${value.name || "anonymous"}]`;
    case "symbol":
      return value.toString();
    case "number":
      return Number.isFinite(value) ? value : String(value);
    case "object":
      return value === null ? null : convertObject(value, path);
    default:
      return value;
  }
}

/**
 * Converts a non-null object: errors, dates, arrays and plain objects.
 * @param value Object to convert.
 * @param path Objects currently being converted.
 * @returns The converted value.
 */
function convertObject(value: object, path: Set<object>): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: maskText(value.message),
      stack: value.stack === undefined ? undefined : maskText(value.stack),
    };
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (path.has(value)) {
    return "[Circular]";
  }
  path.add(value);
  try {
    return Array.isArray(value)
      ? value.map((item) => sanitizeValue(item, path))
      : convertRecord(value as Record<string, unknown>, path);
  } finally {
    path.delete(value);
  }
}

/**
 * Masks credentialed URLs inside a string. Only strings that contain `://` reach the masker.
 * @param text string to check
 * @returns the string with embedded URLs masked
 */
function maskText(text: string): string {
  return text.includes("://") ? maskUrlsInText(text) : text;
}

/**
 * Converts an object's own enumerable properties, redacting secret keys.
 * @param value Object to convert.
 * @param path Objects currently being converted.
 * @returns A new plain object.
 */
function convertRecord(value: Record<string, unknown>, path: Set<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : sanitizeProperty(value, key, path);
  }
  return out;
}

/**
 * Reads and converts one property. A throwing getter becomes a marker for that property only.
 * @param owner Object holding the property.
 * @param key Property name.
 * @param path Objects currently being converted.
 * @returns The converted property value.
 */
function sanitizeProperty(owner: Record<string, unknown>, key: string, path: Set<object>): unknown {
  let raw: unknown;
  try {
    raw = owner[key];
  } catch (err) {
    return `[Unserializable: ${describe(err)}]`;
  }
  return sanitizeValue(raw, path);
}

/**
 * Writes a line to stdout followed by a newline.
 * @param line JSON line to write.
 */
function writeToStdout(line: string): void {
  process.stdout.write(`${line}\n`);
}

/**
 * Throws when the level is not one of the known levels.
 * @param level Level to check.
 * @throws RangeError for an unknown level.
 */
function assertLevel(level: string): asserts level is LogLevel {
  if (!Object.hasOwn(LEVEL_RANK, level)) {
    throw new RangeError(`unknown log level "${level}"`);
  }
}

/**
 * Renders an unknown thrown value as text.
 * @param err Thrown value.
 * @returns Its message, or its string form.
 */
function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
