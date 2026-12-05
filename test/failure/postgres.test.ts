/**
 * Postgres outage under a running service process: while a run is in flight the database container
 * is paused. `/ready` answers 503 naming the failing state, `/health` stays 200, no SQLite file is
 * created, and the service recovers and finishes the run once the container is unpaused.
 */
import { readdirSync } from "node:fs";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import { docker, PG_IMAGE } from "../helpers/postgres-container.js";
import {
  apiCall,
  configYaml,
  countRequests,
  eventually,
  getRun,
} from "../helpers/service-client.js";
import { type ServiceProcess, startService, stopAllServices } from "../helpers/service-process.js";

/** Bearer token used by the service. */
const TOKEN = "postgres-suite-token";
/** Model reply delay, long enough to pause the database while the run is in flight. */
const MODEL_LATENCY_MS = 4_000;
/** Time allowed for the monitor to notice an outage and for the service to recover. */
const OUTAGE_TIMEOUT_MS = 90_000;

let container: StartedPostgreSqlContainer;
let fake: FakeOpenAi;
let svc: ServiceProcess | undefined;

beforeAll(async () => {
  container = await new PostgreSqlContainer(PG_IMAGE).start();
  fake = await startFakeOpenAi();
}, 180_000);

afterEach(async () => {
  await svc?.stop("SIGKILL", 1000).catch(() => undefined);
  svc = undefined;
});

afterAll(async () => {
  await stopAllServices();
  await fake.close();
  await container?.stop();
});

/**
 * Reads `/ready` without authentication.
 *
 * @param service the running service
 * @returns the status code and the parsed body
 */
async function readiness(service: ServiceProcess): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${service.url}/ready`);
  return { status: res.status, body: await res.json() };
}

describe("postgres outage in the process", () => {
  it("pauses the pgvector container: /ready 503 naming state, /health 200, no *.db file, recovers after unpause", async () => {
    const service = await startService(
      { AUTH_TOKEN: TOKEN, DATABASE_URL: container.getConnectionUri() },
      configYaml(fake.url),
    );
    svc = service;
    await service.waitReady();
    expect((await readiness(service)).status).toBe(200);

    fake.setLatency(MODEL_LATENCY_MS);
    const started = await apiCall(service, "POST", "/v1/runs", {
      input: "say hello",
      run_id: "pg-outage-1",
    });
    expect(started.status).toBe(202);
    await eventually(
      () => countRequests(fake.requests, "/chat/completions") >= 1,
      "the model call to start",
    );

    await docker("pause", container.getId());
    try {
      await eventually(
        async () => (await readiness(service)).status === 503,
        "/ready to report 503",
        OUTAGE_TIMEOUT_MS,
      );
      const down = await readiness(service);
      expect(JSON.stringify(down.body)).toMatch(/state/);
      expect((await fetch(`${service.url}/health`)).status).toBe(200);
      expect(readdirSync(service.dataDir).filter((f) => f.endsWith(".db"))).toEqual([]);
    } finally {
      await docker("unpause", container.getId());
    }

    await eventually(
      async () => (await readiness(service)).status === 200,
      "/ready to report 200 after unpause",
      OUTAGE_TIMEOUT_MS,
    );
    await eventually(
      async () => (await getRun(service, "pg-outage-1")).status === "completed",
      "the in-flight run to complete",
      OUTAGE_TIMEOUT_MS,
    );
    expect(readdirSync(service.dataDir).filter((f) => f.endsWith(".db"))).toEqual([]);
  }, 240_000);
});
