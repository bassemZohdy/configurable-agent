import { describe, expect, it } from "vitest";
import { globToRegExp } from "../../../src/adapters/rag/glob.js";

describe("globToRegExp", () => {
  it("matches brace alternatives under any directory with **", () => {
    const re = globToRegExp("**/*.{md,txt}");
    expect(re.test("a.md")).toBe(true);
    expect(re.test("x/y/z.txt")).toBe(true);
    expect(re.test("a.png")).toBe(false);
    expect(re.test("a.md.bak")).toBe(false);
    expect(re.test("md")).toBe(false);
  });

  it("keeps * inside one path segment", () => {
    const re = globToRegExp("docs/*.md");
    expect(re.test("docs/a.md")).toBe(true);
    expect(re.test("docs/x/a.md")).toBe(false);
  });

  it("matches ? as exactly one character within a segment", () => {
    const re = globToRegExp("**/?.md");
    expect(re.test("a/b.md")).toBe(true);
    expect(re.test("ab.md")).toBe(false);
  });

  it("treats regex metacharacters literally", () => {
    expect(globToRegExp("a+b.md").test("a+b.md")).toBe(true);
    expect(globToRegExp("a+b.md").test("aab.md")).toBe(false);
  });

  it("rejects an unbalanced brace", () => {
    expect(() => globToRegExp("**/*.{md,txt")).toThrow(RangeError);
  });
});
