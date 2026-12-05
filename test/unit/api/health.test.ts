import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCapabilitiesDocument, registerHealthRoutes } from "../../../src/api/health.js";
import { createHttpServer, type HttpServer } from "../../../src/api/server.js";
import { type CapabilityStatus, StatusRegistry } from "../../../src/core/status.js";
import { createCapturingLogger } from "./helpers.js";

const TOKEN = "health-test-token";
const ok = (desired: string): CapabilityStatus => ({
  desired,
  active: desired,
  state: "ok",
  reasons: [],
});

let server: HttpServer;
let base: string;
let status: StatusRegistry;
let draining: boolean;

beforeEach(async () => {
  status = new StatusRegistry();
  status.set("state", ok("postgres"));
  status.set("llm", ok("openai"));
  draining = false;
  server = createHttpServer({
    logger: createCapturingLogger(),
    auth: { disabled: false, token: TOKEN },
    limits: { maxRequestBytes: 1024, requestTimeoutMs: 2000 },
    isDraining: () => draining,
  });
  registerHealthRoutes(server, {
    status,
    isDraining: () => draining,
    capabilities: () =>
      buildCapabilitiesDocument({
        status,
        skills: { loaded: [], skipped: [] },
        profile: "full",
        restartRequired: false,
        flavor: "test",
        version: "0.0.0",
      }),
  });
  const { port } = await server.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await server.close();
});

describe("GET /health", () => {
  it("returns 200 ok without a token", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("stays 200 while draining", async () => {
    draining = true;
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
  });

  it("stays 200 when a capability is unavailable", async () => {
    status.fail("llm", "down");
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
  });
});

describe("GET /ready", () => {
  it("returns 200 when every required capability is ok", async () => {
    const res = await fetch(`${base}/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ready: true });
  });

  it("stays ready when a capability is only degraded", async () => {
    status.degrade("llm", "slow responses");
    const res = await fetch(`${base}/ready`);
    expect(res.status).toBe(200);
  });

  it("returns 503 naming the unavailable llm capability and its reasons", async () => {
    status.fail("llm", "connection refused");
    const res = await fetch(`${base}/ready`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ready: boolean; reasons: string[] };
    expect(body.ready).toBe(false);
    expect(body.reasons).toEqual(["llm: connection refused"]);
  });

  it("names every failing capability", async () => {
    status.fail("state", "database unreachable");
    status.fail("llm", "no route");
    const body = (await (await fetch(`${base}/ready`)).json()) as { reasons: string[] };
    expect(body.reasons).toEqual(["state: database unreachable", "llm: no route"]);
  });

  it("returns 503 when a required capability was never reported", async () => {
    const bare = new StatusRegistry();
    bare.set("llm", ok("openai"));
    await server.close();
    server = createHttpServer({
      logger: createCapturingLogger(),
      auth: { disabled: true },
      limits: { maxRequestBytes: 1024, requestTimeoutMs: 2000 },
    });
    registerHealthRoutes(server, {
      status: bare,
      isDraining: () => false,
      capabilities: () => ({}),
    });
    const { port } = await server.listen(0, "127.0.0.1");
    const res = await fetch(`http://127.0.0.1:${port}/ready`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ready: false, reasons: ["state: not reported"] });
  });

  it("returns 503 with a draining reason while draining", async () => {
    draining = true;
    const res = await fetch(`${base}/ready`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ready: false, reasons: ["draining: shutting down"] });
  });
});

describe("GET /capabilities", () => {
  it("requires a token", async () => {
    const res = await fetch(`${base}/capabilities`);
    expect(res.status).toBe(401);
  });

  it("returns the document built by the injected function", async () => {
    status.degrade("llm", "slow");
    const res = await fetch(`${base}/capabilities`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { capabilities: Record<string, { state: string }> };
    expect(body.capabilities.llm?.state).toBe("degraded");
  });
});

describe("buildCapabilitiesDocument", () => {
  it("omits profileNote for the full profile and adds it for the reduced one", () => {
    const input = {
      status,
      skills: { loaded: [], skipped: [] },
      restartRequired: false,
      flavor: "local",
      version: "1.2.3",
    };
    const full = buildCapabilitiesDocument({ ...input, profile: "full" });
    const reduced = buildCapabilitiesDocument({ ...input, profile: "reduced" });
    expect(full).not.toHaveProperty("profileNote");
    expect(reduced).toMatchObject({
      profile: "reduced",
      profileNote: "small local model: multi-step tool plans are disabled",
    });
  });

  it("sorts capability names and omits details when absent", () => {
    status.set("tools", { ...ok("local"), details: { count: 2 } });
    const doc = buildCapabilitiesDocument({
      status,
      skills: { loaded: [], skipped: [] },
      profile: "full",
      restartRequired: true,
      flavor: "local",
      version: "1.2.3",
    });
    expect(Object.keys(doc.capabilities)).toEqual(["llm", "state", "tools"]);
    expect(doc.capabilities.llm).toEqual({
      desired: "openai",
      active: "openai",
      state: "ok",
      reasons: [],
    });
    expect(doc.capabilities.tools).toMatchObject({ details: { count: 2 } });
    expect(doc.restartRequired).toBe(true);
  });

  it("keeps the top-level key order stable", () => {
    const doc = buildCapabilitiesDocument({
      status,
      skills: { loaded: [], skipped: [] },
      profile: "reduced",
      restartRequired: false,
      flavor: "f",
      version: "v",
    });
    expect(Object.keys(doc)).toEqual([
      "version",
      "flavor",
      "profile",
      "profileNote",
      "restartRequired",
      "capabilities",
      "skills",
    ]);
  });

  it("projects skills to the documented fields and merges extra fields without overriding", () => {
    const doc = buildCapabilitiesDocument({
      status,
      skills: {
        loaded: [{ name: "a", description: "d", source: "s", dir: "/secret/path" } as never],
        skipped: [{ dir: "/x", source: "s", reasons: ["bad"] }],
      },
      profile: "full",
      restartRequired: false,
      flavor: "f",
      version: "v",
      extra: { mode: "x", version: "overridden" },
    });
    expect(doc.skills).toEqual({
      loaded: [{ name: "a", description: "d", source: "s" }],
      skipped: [{ dir: "/x", source: "s", reasons: ["bad"] }],
    });
    expect(doc).toMatchObject({ mode: "x", version: "v" });
  });
});
