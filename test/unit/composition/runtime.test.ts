import { describe, expect, it } from "vitest";
import { errorText } from "../../../src/composition/runtime.js";

describe("errorText", () => {
  it("returns the message of an Error with URL credentials masked", () => {
    const text = errorText(new Error("connect ECONNREFUSED https://app:s3cretpw@db.test:5432/x"));
    expect(text).toContain("ECONNREFUSED");
    expect(text).not.toContain("s3cretpw");
  });

  it("returns the string form of a non-Error value", () => {
    expect(errorText("plain text")).toBe("plain text");
  });
});
