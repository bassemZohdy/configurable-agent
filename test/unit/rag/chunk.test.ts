import { describe, expect, it } from "vitest";
import { chunkText } from "../../../src/adapters/rag/chunk.js";

describe("chunkText", () => {
  it("returns no chunks for empty or whitespace-only text", () => {
    expect(chunkText("", { size: 10, overlap: 0 })).toEqual([]);
    expect(chunkText(" \n\t  ", { size: 10, overlap: 0 })).toEqual([]);
  });

  it("returns one trimmed chunk when the text is shorter than size", () => {
    expect(chunkText("  short text\n", { size: 100, overlap: 10 })).toEqual(["short text"]);
  });

  it("prefers paragraph breaks", () => {
    expect(chunkText("AAAA\n\nBBBB\n\nCCCC", { size: 6, overlap: 0 })).toEqual([
      "AAAA",
      "BBBB",
      "CCCC",
    ]);
  });

  it("splits on spaces when there are no larger separators", () => {
    expect(chunkText("one two three four five", { size: 9, overlap: 0 })).toEqual([
      "one two",
      "three",
      "four five",
    ]);
  });

  it("hard-cuts text that has no separators", () => {
    expect(chunkText("x".repeat(25), { size: 10, overlap: 0 })).toEqual([
      "x".repeat(10),
      "x".repeat(10),
      "x".repeat(5),
    ]);
  });

  it("carries the configured number of characters between consecutive chunks", () => {
    expect(chunkText("abcdefghijklmnopqrstuvwxyz", { size: 10, overlap: 4 })).toEqual([
      "abcdef",
      "cdefghijkl",
      "ijklmnopqr",
      "opqrstuvwx",
      "uvwxyz",
    ]);
  });

  it("keeps every chunk within size and never returns empty chunks", () => {
    const text = Array.from(
      { length: 200 },
      (_, i) => `Sentence number ${i} has some words. `,
    ).join("\n\n");
    const chunks = chunkText(text, { size: 120, overlap: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120);
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk).toBe(chunk.trim());
    }
  });

  it("is deterministic", () => {
    const text = "alpha beta gamma. delta epsilon\n\nzeta eta theta iota kappa lambda";
    const options = { size: 15, overlap: 3 };
    expect(chunkText(text, options)).toEqual(chunkText(text, options));
  });

  it("does not split surrogate pairs when hard-cutting", () => {
    const text = "\u{1F600}".repeat(3);
    const chunks = chunkText(text, { size: 3, overlap: 0 });
    expect(chunks).toEqual(["\u{1F600}", "\u{1F600}", "\u{1F600}"]);
    expect(chunks.join("")).toBe(text);
  });

  it("handles unicode text with spaces", () => {
    expect(chunkText("héllo wörld ünïcode", { size: 11, overlap: 0 })).toEqual([
      "héllo",
      "wörld",
      "ünïcode",
    ]);
  });

  it.each([
    ["size zero", { size: 0, overlap: 0 }],
    ["negative overlap", { size: 10, overlap: -1 }],
    ["overlap equal to size", { size: 10, overlap: 10 }],
    ["overlap above size", { size: 10, overlap: 11 }],
    ["fractional size", { size: 10.5, overlap: 0 }],
  ])("rejects invalid options (%s)", (_name, options) => {
    expect(() => chunkText("text", options)).toThrow(RangeError);
  });
});
