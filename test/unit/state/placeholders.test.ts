import { describe, expect, it } from "vitest";
import { toPostgresPlaceholders } from "../../../src/adapters/state/placeholders.js";

describe("toPostgresPlaceholders", () => {
  it("numbers ? placeholders in order", () => {
    expect(toPostgresPlaceholders("SELECT * FROM t WHERE a = ? AND b = ?")).toBe(
      "SELECT * FROM t WHERE a = $1 AND b = $2",
    );
  });

  it("returns SQL without placeholders unchanged", () => {
    expect(toPostgresPlaceholders("SELECT 1")).toBe("SELECT 1");
  });

  it("leaves ? inside single-quoted string literals alone", () => {
    expect(toPostgresPlaceholders("SELECT 'why?' AS q WHERE id = ?")).toBe(
      "SELECT 'why?' AS q WHERE id = $1",
    );
  });

  it("handles doubled quotes inside a string literal", () => {
    expect(toPostgresPlaceholders("SELECT 'it''s ?' WHERE id = ?")).toBe(
      "SELECT 'it''s ?' WHERE id = $1",
    );
  });

  it("leaves ? inside double-quoted identifiers alone", () => {
    expect(toPostgresPlaceholders('SELECT "a?b" FROM t WHERE x = ?')).toBe(
      'SELECT "a?b" FROM t WHERE x = $1',
    );
  });

  it("returns an empty string unchanged", () => {
    expect(toPostgresPlaceholders("")).toBe("");
  });
});
