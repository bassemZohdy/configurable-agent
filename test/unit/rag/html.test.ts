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
});
