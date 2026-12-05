import type { LogFields, Logger, LogLevel } from "../../../src/core/ports.js";

/** One captured log record. */
export interface LogRecord {
  level: LogLevel;
  msg: string;
  fields: LogFields;
}

/** A logger that stores every record in memory, for assertions. */
export interface CapturingLogger extends Logger {
  /** Records emitted through this logger and its children. */
  readonly records: LogRecord[];
  /** Concatenated JSON of every record, for leak checks. */
  dump(): string;
}

/**
 * Creates an in-memory logger. Children share the record list.
 * @returns A logger that captures records instead of writing them.
 */
export function createCapturingLogger(): CapturingLogger {
  const records: LogRecord[] = [];
  const make = (base: LogFields): CapturingLogger => {
    const emit = (level: LogLevel) => (msg: string, fields?: LogFields) => {
      records.push({ level, msg, fields: { ...base, ...fields } });
    };
    return {
      records,
      debug: emit("debug"),
      info: emit("info"),
      warn: emit("warn"),
      error: emit("error"),
      child: (f: LogFields) => make({ ...base, ...f }),
      setLevel: () => undefined,
      dump: () => JSON.stringify(records),
    };
  };
  return make({});
}
