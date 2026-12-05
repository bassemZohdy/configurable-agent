import type { CapabilityStatus, StatusRegistry } from "../core/status.js";
import type { HttpServer } from "./server.js";

/** Dependencies for {@link registerHealthRoutes}. */
export interface HealthDeps {
  /** Capability statuses used for readiness. */
  status: StatusRegistry;
  /** Returns true while the process is draining. */
  isDraining: () => boolean;
  /** Builds the body of `GET /capabilities`. */
  capabilities: () => unknown;
}

/** Capabilities that must be usable for the service to be ready. */
const REQUIRED_CAPABILITIES = ["state", "llm"] as const;

/** Note attached to the capabilities document when the profile is reduced. */
const REDUCED_PROFILE_NOTE = "small local model: multi-step tool plans are disabled";

/** Inputs for {@link buildCapabilitiesDocument}. */
export interface CapabilitiesInput {
  /** Source of capability statuses. */
  status: StatusRegistry;
  /** Skills that loaded and were skipped. */
  skills: {
    loaded: Array<{ name: string; description: string; source: string }>;
    skipped: Array<{ dir: string; source: string; reasons: string[] }>;
  };
  /** Feature profile in effect. */
  profile: "full" | "reduced";
  /** Whether a restart is needed to apply pending configuration. */
  restartRequired: boolean;
  /** Build flavour, such as `api` or `local`. */
  flavor: string;
  /** Service version. */
  version: string;
  /** Extra top-level fields; keys that the document already sets are ignored. */
  extra?: Record<string, unknown>;
}

/**
 * Registers the liveness, readiness and capabilities routes.
 *
 * `/health` and `/ready` are public. `/capabilities` requires auth.
 *
 * @param server Server to register the routes on.
 * @param deps Status registry, drain probe and capabilities builder.
 */
export function registerHealthRoutes(server: HttpServer, deps: HealthDeps): void {
  server.route("GET", "/health", async () => ({ status: 200, body: { status: "ok" } }), {
    public: true,
  });
  server.route(
    "GET",
    "/ready",
    async () => {
      const reasons = readinessReasons(deps);
      if (reasons.length === 0) {
        return { status: 200, body: { ready: true } };
      }
      return { status: 503, body: { ready: false, reasons } };
    },
    { public: true },
  );
  server.route("GET", "/capabilities", async () => ({ status: 200, body: deps.capabilities() }));
}

/**
 * Explains why the service is not ready. Empty when it is ready.
 * @param deps Status registry and drain probe.
 * @returns One entry per failing check, each naming the capability and its reasons.
 */
function readinessReasons(deps: HealthDeps): string[] {
  const reasons: string[] = [];
  if (deps.isDraining()) {
    reasons.push("draining: shutting down");
  }
  for (const name of REQUIRED_CAPABILITIES) {
    const status = deps.status.get(name);
    if (status === undefined) {
      reasons.push(`${name}: not reported`);
    } else if (status.state === "unavailable") {
      reasons.push(...unavailableReasons(name, status));
    }
  }
  return reasons;
}

/**
 * Lists the reasons a capability is unavailable, or a generic entry when it gave none.
 * @param name Capability name.
 * @param status Its status.
 * @returns One `name: reason` entry per reason.
 */
function unavailableReasons(name: string, status: CapabilityStatus): string[] {
  if (status.reasons.length === 0) {
    return [`${name}: unavailable`];
  }
  return status.reasons.map((reason) => `${name}: ${reason}`);
}

/** Body of `GET /capabilities`. Extra top-level fields are allowed. */
export interface CapabilitiesDocument {
  /** Service version. */
  version: string;
  /** Build flavour. */
  flavor: string;
  /** Feature profile in effect. */
  profile: "full" | "reduced";
  /** Present only for the reduced profile. */
  profileNote?: string;
  /** Whether a restart is needed to apply pending configuration. */
  restartRequired: boolean;
  /** Capability statuses keyed by name, sorted by name. */
  capabilities: Record<string, CapabilityStatus>;
  /** Loaded and skipped skills. */
  skills: CapabilitiesInput["skills"];
  /** Extra fields supplied by the caller. */
  [key: string]: unknown;
}

/**
 * Builds the body of `GET /capabilities` with a stable key order.
 * @param input Statuses, skills, profile and version information.
 * @returns A plain object ready to serialise.
 */
export function buildCapabilitiesDocument(input: CapabilitiesInput): CapabilitiesDocument {
  const reserved = {
    version: input.version,
    flavor: input.flavor,
    profile: input.profile,
    ...(input.profile === "reduced" ? { profileNote: REDUCED_PROFILE_NOTE } : {}),
    restartRequired: input.restartRequired,
    capabilities: capabilityEntries(input.status),
    skills: {
      loaded: input.skills.loaded.map(({ name, description, source }) => ({
        name,
        description,
        source,
      })),
      skipped: input.skills.skipped.map(({ dir, source, reasons }) => ({ dir, source, reasons })),
    },
  };
  const extra = Object.fromEntries(
    Object.entries(input.extra ?? {}).filter(([key]) => !(key in reserved)),
  );
  return { ...reserved, ...extra };
}

/**
 * Returns every capability status, sorted by name.
 * @param status Registry to read.
 * @returns Statuses keyed by name, in sorted key order.
 */
function capabilityEntries(status: StatusRegistry): Record<string, CapabilityStatus> {
  const snapshot = status.snapshot();
  const out: Record<string, CapabilityStatus> = {};
  for (const name of Object.keys(snapshot).sort()) {
    const entry = snapshot[name];
    if (entry !== undefined) {
      out[name] = entry;
    }
  }
  return out;
}
