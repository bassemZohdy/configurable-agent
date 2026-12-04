import { describe, expect, it, vi } from "vitest";
import { type CapabilityStatus, StatusRegistry } from "../../../src/core/status.js";

const base = (): CapabilityStatus => ({
  desired: "postgres",
  active: "postgres",
  state: "ok",
  reasons: [],
});

describe("StatusRegistry", () => {
  describe("set and get", () => {
    it("stores a status and returns it from get", () => {
      const reg = new StatusRegistry();
      reg.set("state", base());
      expect(reg.get("state")).toEqual(base());
    });

    it("returns undefined for a name that was never set", () => {
      expect(new StatusRegistry().get("llm")).toBeUndefined();
    });

    it("stores a copy so later mutation of the input does not leak in", () => {
      const reg = new StatusRegistry();
      const input = base();
      reg.set("state", input);
      input.reasons.push("mutated");
      expect(reg.get("state")?.reasons).toEqual([]);
    });

    it("returns a copy so mutating the result does not change the registry", () => {
      const reg = new StatusRegistry();
      reg.set("state", base());
      const got = reg.get("state");
      got?.reasons.push("mutated");
      expect(reg.get("state")?.reasons).toEqual([]);
    });
  });

  describe("update", () => {
    it("merges a partial patch into an existing status", () => {
      const reg = new StatusRegistry();
      reg.set("state", base());
      reg.update("state", { active: "libsql" });
      expect(reg.get("state")).toEqual({ ...base(), active: "libsql" });
    });

    it("throws when the name was never set", () => {
      const reg = new StatusRegistry();
      expect(() => reg.update("llm", { active: "x" })).toThrow(/llm/);
    });
  });

  describe("degrade", () => {
    it("sets state to degraded and records the reason", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.degrade("llm", "primary timeout");
      expect(reg.get("llm")).toMatchObject({ state: "degraded", reasons: ["primary timeout"] });
    });

    it("does not duplicate a reason that is already present", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.degrade("llm", "primary timeout");
      reg.degrade("llm", "primary timeout");
      expect(reg.get("llm")?.reasons).toEqual(["primary timeout"]);
    });

    it("applies the optional patch", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.degrade("llm", "fallback in use", { active: "backup" });
      expect(reg.get("llm")).toMatchObject({ active: "backup", state: "degraded" });
    });

    it("throws when the name was never set", () => {
      expect(() => new StatusRegistry().degrade("llm", "x")).toThrow(/llm/);
    });
  });

  describe("fail", () => {
    it("sets state to unavailable and records the reason", () => {
      const reg = new StatusRegistry();
      reg.set("vectors", base());
      reg.fail("vectors", "connection refused");
      expect(reg.get("vectors")).toMatchObject({
        state: "unavailable",
        reasons: ["connection refused"],
      });
    });

    it("throws when the name was never set", () => {
      expect(() => new StatusRegistry().fail("vectors", "x")).toThrow(/vectors/);
    });
  });

  describe("recover", () => {
    it("sets state to ok and clears all reasons", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.fail("llm", "down");
      reg.degrade("llm", "slow");
      reg.recover("llm");
      expect(reg.get("llm")).toMatchObject({ state: "ok", reasons: [] });
    });

    it("applies the optional patch", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.fail("llm", "down");
      reg.recover("llm", { active: "primary" });
      expect(reg.get("llm")).toMatchObject({ state: "ok", active: "primary", reasons: [] });
    });

    it("throws when the name was never set", () => {
      expect(() => new StatusRegistry().recover("llm")).toThrow(/llm/);
    });
  });

  describe("snapshot", () => {
    it("returns a deep copy of every status", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.set("state", { ...base(), details: { path: "/data" } });
      const snap = reg.snapshot();
      expect(Object.keys(snap).sort()).toEqual(["llm", "state"]);
      expect(snap.state?.details).toEqual({ path: "/data" });
      snap.llm?.reasons.push("mutated");
      expect(reg.get("llm")?.reasons).toEqual([]);
    });

    it("returns an empty object for an empty registry", () => {
      expect(new StatusRegistry().snapshot()).toEqual({});
    });
  });

  describe("onChange", () => {
    it("fires with the name and status when a value changes", () => {
      const reg = new StatusRegistry();
      const listener = vi.fn();
      reg.onChange(listener);
      reg.set("llm", base());
      expect(listener).toHaveBeenCalledTimes(1);
      const [name, status] = listener.mock.calls[0] ?? [];
      expect(name).toBe("llm");
      expect(status).toEqual(base());
    });

    it("does not fire when a degrade repeats an existing reason", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.degrade("llm", "slow");
      const listener = vi.fn();
      reg.onChange(listener);
      reg.degrade("llm", "slow");
      expect(listener).not.toHaveBeenCalled();
    });

    it("does not fire when set or update leaves the value unchanged", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      const listener = vi.fn();
      reg.onChange(listener);
      reg.set("llm", base());
      reg.update("llm", { active: "postgres" });
      expect(listener).not.toHaveBeenCalled();
    });

    it("fires for recover when a status actually changes", () => {
      const reg = new StatusRegistry();
      reg.set("llm", base());
      reg.fail("llm", "down");
      const listener = vi.fn();
      reg.onChange(listener);
      reg.recover("llm");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0]?.[1]).toMatchObject({ state: "ok" });
    });

    it("stops firing after unsubscribe", () => {
      const reg = new StatusRegistry();
      const listener = vi.fn();
      const unsubscribe = reg.onChange(listener);
      unsubscribe();
      reg.set("llm", base());
      expect(listener).not.toHaveBeenCalled();
    });

    it("passes a copy to listeners", () => {
      const reg = new StatusRegistry();
      reg.onChange((_name, status) => status.reasons.push("mutated"));
      reg.set("llm", base());
      expect(reg.get("llm")?.reasons).toEqual([]);
    });
  });
});
