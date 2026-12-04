import { isDeepStrictEqual } from "node:util";
import { maskUrlsInText } from "./mask.js";

/** Capabilities whose health is tracked by the registry. */
export type CapabilityName =
  | "llm"
  | "embeddings"
  | "state"
  | "vectors"
  | "rag-sources"
  | "skills"
  | "tools"
  | "telemetry";

/** Health of a capability. */
export type CapabilityState = "ok" | "degraded" | "unavailable";

/** Snapshot of one capability: what was configured, what is active, and why it is not fully healthy. */
export interface CapabilityStatus {
  /** Configured provider or backend. */
  desired: string;
  /** Provider or backend currently serving requests. */
  active: string;
  /** Current health. */
  state: CapabilityState;
  /** Human-readable reasons for a non-ok state. Never contains duplicates. */
  reasons: string[];
  /** Extra data for operators, such as paths or counts. */
  details?: Record<string, unknown>;
}

/** Fields a caller may change without touching the state or reasons. */
export type StatusPatch = Partial<Omit<CapabilityStatus, "state" | "reasons">>;

/** Callback invoked after a capability status changes. */
export type StatusListener = (name: CapabilityName, status: CapabilityStatus) => void;

/**
 * In-memory registry of capability statuses.
 *
 * Mutators other than {@link StatusRegistry.set} throw when the capability was never
 * set, so a typo in a capability name fails loudly. Listeners run synchronously and
 * receive copies. A listener that throws propagates its error to the caller that
 * made the change.
 */
export class StatusRegistry {
  private readonly statuses = new Map<CapabilityName, CapabilityStatus>();
  private readonly listeners = new Set<StatusListener>();

  /**
   * Stores a status for a capability, replacing any previous value.
   * @param name Capability to set.
   * @param status Full status; the registry keeps a deep copy.
   */
  set(name: CapabilityName, status: CapabilityStatus): void {
    this.commit(name, clone(status));
  }

  /**
   * Merges a patch into an existing status.
   * @param name Capability to update.
   * @param partial Fields to overwrite.
   * @throws Error when the capability was never set.
   */
  update(name: CapabilityName, partial: Partial<CapabilityStatus>): void {
    this.mutate(name, (current) => ({ ...current, ...partial }));
  }

  /**
   * Marks a capability as degraded and records the reason once.
   * @param name Capability to degrade.
   * @param reason Why the capability is degraded.
   * @param patch Optional fields to update at the same time.
   * @throws Error when the capability was never set.
   */
  degrade(name: CapabilityName, reason: string, patch?: StatusPatch): void {
    this.mutate(name, (current) => ({
      ...current,
      ...patch,
      state: "degraded",
      reasons: addReason(current.reasons, maskUrlsInText(reason)),
    }));
  }

  /**
   * Marks a capability as unavailable and records the reason once.
   * @param name Capability that failed.
   * @param reason Why the capability is unavailable.
   * @throws Error when the capability was never set.
   */
  fail(name: CapabilityName, reason: string): void {
    this.mutate(name, (current) => ({
      ...current,
      state: "unavailable",
      reasons: addReason(current.reasons, maskUrlsInText(reason)),
    }));
  }

  /**
   * Marks a capability as ok and clears its reasons.
   * @param name Capability that recovered.
   * @param patch Optional fields to update at the same time.
   * @throws Error when the capability was never set.
   */
  recover(name: CapabilityName, patch?: StatusPatch): void {
    this.mutate(name, (current) => ({ ...current, ...patch, state: "ok", reasons: [] }));
  }

  /**
   * Returns a deep copy of one status.
   * @param name Capability to read.
   * @returns The status, or undefined when the capability was never set.
   */
  get(name: CapabilityName): CapabilityStatus | undefined {
    const current = this.statuses.get(name);
    return current === undefined ? undefined : clone(current);
  }

  /**
   * Returns deep copies of every status, keyed by capability name.
   * @returns A new object; mutating it does not affect the registry.
   */
  snapshot(): Record<string, CapabilityStatus> {
    const out: Record<string, CapabilityStatus> = {};
    for (const [name, status] of this.statuses) {
      out[name] = clone(status);
    }
    return out;
  }

  /**
   * Subscribes to status changes. Fires only when a stored value actually changes.
   * @param listener Called with the capability name and a copy of its new status.
   * @returns A function that removes the subscription.
   */
  onChange(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private mutate(
    name: CapabilityName,
    next: (current: CapabilityStatus) => CapabilityStatus,
  ): void {
    const current = this.statuses.get(name);
    if (current === undefined) {
      throw new Error(`capability status "${name}" was never set`);
    }
    this.commit(name, next(current));
  }

  private commit(name: CapabilityName, next: CapabilityStatus): void {
    const safe = maskStatus(next);
    const previous = this.statuses.get(name);
    this.statuses.set(name, safe);
    if (previous !== undefined && isDeepStrictEqual(previous, safe)) {
      return;
    }
    for (const listener of this.listeners) {
      listener(name, clone(safe));
    }
  }
}

/**
 * Returns a copy of `reasons` with `reason` appended unless it is already present.
 * @param reasons Existing reasons.
 * @param reason Reason to add.
 * @returns A new array.
 */
function addReason(reasons: string[], reason: string): string[] {
  return reasons.includes(reason) ? [...reasons] : [...reasons, reason];
}

/**
 * Deep-copies a status so callers cannot mutate registry state.
 * @param status Status to copy.
 * @returns An independent copy.
 */
function clone(status: CapabilityStatus): CapabilityStatus {
  return structuredClone(status);
}

/**
 * Masks credentials in every free-text field of a status: `desired`, `active`, each reason
 * (deduplicated after masking) and every string inside `details`.
 * @param status Status to mask; not modified.
 * @returns A new status.
 */
function maskStatus(status: CapabilityStatus): CapabilityStatus {
  const masked: CapabilityStatus = {
    ...status,
    desired: maskUrlsInText(status.desired),
    active: maskUrlsInText(status.active),
    reasons: [...new Set(status.reasons.map((reason) => maskUrlsInText(reason)))],
  };
  if (status.details !== undefined) {
    masked.details = maskDeep(status.details, new Map()) as Record<string, unknown>;
  }
  return masked;
}

/**
 * Copies a value, masking every string inside it. Shared objects are copied once.
 * @param value Value to copy; plain data only, as stored in a status.
 * @param seen Copies already made, so cycles and shared references stay intact.
 * @returns The masked copy.
 */
function maskDeep(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value === "string") {
    return maskUrlsInText(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const existing = seen.get(value);
  if (existing !== undefined) {
    return existing;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) {
      out.push(maskDeep(item, seen));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [key, child] of Object.entries(value)) {
    out[key] = maskDeep(child, seen);
  }
  return out;
}
