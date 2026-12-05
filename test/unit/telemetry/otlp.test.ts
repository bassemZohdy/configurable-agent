import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ExportResult } from "@opentelemetry/core";
import type { LogRecordExporter, ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkOtlpReachable,
  OtlpLogSink,
  withOtlpSink,
} from "../../../src/adapters/telemetry/otlp.js";
import type { Logger, LogLevel } from "../../../src/core/ports.js";
import { StartupError } from "../../../src/core/resilience.js";
import { StatusRegistry } from "../../../src/core/status.js";

/** A logger that records calls so tests can assert on what reached stdout. */
function baseLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (): Logger => ({
    debug: (msg) => lines.push(`debug ${msg}`),
    info: (msg) => lines.push(`info ${msg}`),
    warn: (msg) => lines.push(`warn ${msg}`),
    error: (msg) => lines.push(`error ${msg}`),
    child: () => make(),
    setLevel: () => undefined,
  });
  return { logger: make(), lines };
}

/** An exporter that records batches and answers with a scripted result. */
function fakeExporter(result: () => ExportResult): LogRecordExporter & { batches: number } {
  const exporter = {
    batches: 0,
    export(_logs: ReadableLogRecord[], cb: (r: ExportResult) => void) {
      exporter.batches += 1;
      cb(result());
    },
    shutdown: async () => undefined,
    forceFlush: async () => undefined,
  };
  return exporter;
}

describe("withOtlpSink level changes", () => {
  it("setLevel changes what the sink exports, including for existing children", async () => {
    const status = new StatusRegistry();
    status.set("telemetry", { desired: "otlp", active: "otlp", state: "ok", reasons: [] });
    const exported: string[] = [];
    const exporter = fakeExporter(() => ({ code: 0 }));
    const originalExport = exporter.export.bind(exporter);
    exporter.export = (logs, cb) => {
      for (const log of logs) exported.push(String(log.body));
      originalExport(logs, cb);
    };
    const sink = new OtlpLogSink({
      endpoint: "http://collector.test:4318",
      serviceName: "svc",
      level: "warn",
      status,
      exporter,
      flushTimeoutMs: 1000,
    });
    const { logger } = baseLogger();
    const wrapped = withOtlpSink(logger, sink, "warn");
    const child = wrapped.child({ component: "x" });

    child.info("before");
    wrapped.setLevel("debug");
    child.info("after");
    wrapped.setLevel("error");
    child.warn("quiet again");
    await sink.flush();

    expect(exported).toEqual(["after"]);
    await sink.shutdown();
  });
});

describe("checkOtlpReachable", () => {
  let server: Server;
  let url: string;

  beforeEach(async () => {
    server = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("accepts any HTTP status as reachable", async () => {
    await expect(checkOtlpReachable(url)).resolves.toBeUndefined();
  });

  it("throws StartupError naming the setting when the connection is refused", async () => {
    const closed = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const port = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(port));
      });
    });
    const error = await checkOtlpReachable(`http://127.0.0.1:${closed}`).catch((e) => e);
    expect(error).toBeInstanceOf(StartupError);
    expect(error.port).toBe("telemetry");
    expect(error.setting).toBe("OTEL_EXPORTER_OTLP_ENDPOINT");
  });

  it("throws StartupError when the request times out", async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
    const port = (hang.address() as AddressInfo).port;
    try {
      const error = await checkOtlpReachable(`http://127.0.0.1:${port}`, { timeoutMs: 100 }).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(StartupError);
      expect(error.message).toMatch(/OTEL_EXPORTER_OTLP_ENDPOINT/);
    } finally {
      hang.closeAllConnections();
      await new Promise<void>((resolve) => hang.close(() => resolve()));
    }
  });
});

describe("OtlpLogSink", () => {
  it("degrades once per reason on export failure and recovers on success", async () => {
    const status = new StatusRegistry();
    status.set("telemetry", { desired: "otlp", active: "otlp", state: "ok", reasons: [] });
    let fail = true;
    const exporter = fakeExporter(() =>
      fail ? { code: 1, error: new Error("collector down") } : { code: 0 },
    );
    const sink = new OtlpLogSink({
      endpoint: "http://collector.test:4318",
      serviceName: "svc",
      level: "debug",
      status,
      exporter,
      flushTimeoutMs: 1000,
    });
    for (let i = 0; i < 3; i++) {
      sink.emit("info", "hello", {});
      await sink.flush();
    }
    expect(status.get("telemetry")?.state).toBe("degraded");
    expect(status.get("telemetry")?.reasons).toEqual(["otlp export failed: collector down"]);
    fail = false;
    sink.emit("info", "again", {});
    await sink.flush();
    expect(status.get("telemetry")?.state).toBe("ok");
    await sink.shutdown();
  });

  it("masks credentials in an export failure before it reaches the status", async () => {
    const status = new StatusRegistry();
    status.set("telemetry", { desired: "otlp", active: "otlp", state: "ok", reasons: [] });
    const exporter = fakeExporter(() => ({
      code: 1,
      error: new Error("POST https://collector:hunter2pw@otel.test:4318/v1/logs refused"),
    }));
    const sink = new OtlpLogSink({
      endpoint: "http://collector.test:4318",
      serviceName: "svc",
      level: "debug",
      status,
      exporter,
      flushTimeoutMs: 1000,
    });
    sink.emit("info", "hello", {});
    await sink.flush();
    const reasons = status.get("telemetry")?.reasons ?? [];
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).not.toContain("hunter2pw");
    await sink.shutdown();
  });

  it("drops records below its level", async () => {
    const status = new StatusRegistry();
    status.set("telemetry", { desired: "otlp", active: "otlp", state: "ok", reasons: [] });
    const exporter = fakeExporter(() => ({ code: 0 }));
    const sink = new OtlpLogSink({
      endpoint: "http://collector.test:4318",
      serviceName: "svc",
      level: "warn",
      status,
      exporter,
      flushTimeoutMs: 1000,
    });
    sink.emit("info", "quiet", {});
    await sink.flush();
    expect(exporter.batches).toBe(0);
    await sink.shutdown();
  });

  it("shutdown returns within its timeout even when the exporter hangs", async () => {
    vi.useRealTimers();
    const status = new StatusRegistry();
    status.set("telemetry", { desired: "otlp", active: "otlp", state: "ok", reasons: [] });
    const hanging: LogRecordExporter = {
      export: () => undefined,
      shutdown: () => new Promise<void>(() => undefined),
      forceFlush: () => new Promise<void>(() => undefined),
    };
    const sink = new OtlpLogSink({
      endpoint: "http://collector.test:4318",
      serviceName: "svc",
      level: "debug",
      status,
      exporter: hanging,
      flushTimeoutMs: 50,
    });
    const started = Date.now();
    await sink.shutdown();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("withOtlpSink", () => {
  it("writes every record to stdout logger and to the sink", () => {
    const { logger, lines } = baseLogger();
    const emitted: Array<{ level: LogLevel; msg: string }> = [];
    const sink = {
      emit: (level: LogLevel, msg: string) => emitted.push({ level, msg }),
    } as unknown as OtlpLogSink;
    const wrapped = withOtlpSink(logger, sink, "info");
    wrapped.info("started", { a: 1 });
    wrapped.child({ component: "x" }).warn("careful");
    expect(lines).toEqual(["info started", "warn careful"]);
    expect(emitted).toEqual([
      { level: "info", msg: "started" },
      { level: "warn", msg: "careful" },
    ]);
  });
});
