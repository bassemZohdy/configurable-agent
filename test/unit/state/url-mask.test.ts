import { describe, expect, it } from "vitest";
import { maskUrl } from "../../../src/config/redact.js";

describe("maskUrl for state connection strings", () => {
  it("masks user and password and keeps scheme and host", () => {
    expect(maskUrl("postgres://app:s3cret@db.internal:5432/agent")).toBe(
      "postgres://***@db.internal:5432/agent",
    );
  });

  it("leaves a URL without credentials unchanged", () => {
    expect(maskUrl("postgres://db.internal/agent")).toBe("postgres://db.internal/agent");
  });
});
