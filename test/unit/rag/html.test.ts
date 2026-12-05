import { describe, expect, it } from "vitest";
import { stripHtml } from "../../../src/adapters/rag/html.js";

describe("stripHtml", () => {
  it("removes tags, decodes common entities and collapses whitespace", () => {
    const html =
      "<html><body><p>Hello &amp; <b>world</b></p>\n\n<p>&lt;tag&gt; &quot;q&quot; &#39;s&#39;</p></body></html>";
    expect(stripHtml(html)).toBe("Hello & world <tag> \"q\" 's'");
  });

  it("drops script and style content entirely", () => {
    const html = "<style>p { color: red }</style><p>keep</p><script>alert('x')</script>";
    expect(stripHtml(html)).toBe("keep");
  });

  it("drops a script that is never closed", () => {
    expect(stripHtml("<p>keep</p><script>var a = 1;")).toBe("keep");
  });

  it("drops HTML comments", () => {
    expect(stripHtml("a<!-- hidden -->b")).toBe("a b");
  });

  it("decodes numeric entities in decimal and hex", () => {
    expect(stripHtml("&#65;&#x42;&#X43;")).toBe("ABC");
  });

  it("leaves unknown or invalid entities unchanged", () => {
    expect(stripHtml("&unknown; &#xD800; &constructor;")).toBe("&unknown; &#xD800; &constructor;");
  });

  it("does not decode entities twice", () => {
    expect(stripHtml("&amp;lt;")).toBe("&lt;");
  });

  it("returns an empty string for markup without text", () => {
    expect(stripHtml("<div>  </div>")).toBe("");
  });

  it("matches script and style names case-insensitively, with a spaced closing tag", () => {
    expect(stripHtml("a<SCRIPT type=x>b()</Script >c<Style>d{}</STYLE>e")).toBe("a c e");
  });

  it("drops an unclosed comment to the end of the input", () => {
    expect(stripHtml("keep<!-- never closed <p>text</p>")).toBe("keep");
  });

  it("treats a < with no closing > as text", () => {
    expect(stripHtml("1 < 2 and <b")).toBe("1 < 2 and <b");
  });

  it("does not treat <scripts> as a script element", () => {
    expect(stripHtml("<scripts>visible</scripts>")).toBe("visible");
  });

  it("processes a 2 MB adversarial input in linear time (5 s budget per input)", () => {
    const size = 2 * 1024 * 1024;
    const inputs = [
      "<!--".repeat(size / 4),
      "<script".repeat(size / 7),
      "<style".repeat(size / 6),
      "<".repeat(size),
      "<a ".repeat(size / 3),
      "<!-- x --> ".repeat(size / 11),
    ];
    for (const input of inputs) {
      const started = performance.now();
      stripHtml(input);
      // A quadratic scan would take minutes here; the budget only tolerates a loaded machine.
      expect(performance.now() - started).toBeLessThan(5000);
    }
  });
});
