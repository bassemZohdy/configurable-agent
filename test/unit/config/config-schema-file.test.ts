import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configJsonSchema } from "../../../src/config/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const committedPath = resolve(here, "../../../config/examples/config.schema.json");

describe("committed config.schema.json", () => {
  it("matches configJsonSchema() so the published file never drifts from the code", () => {
    const committed: unknown = JSON.parse(readFileSync(committedPath, "utf8"));
    const generated: unknown = JSON.parse(JSON.stringify(configJsonSchema()));
    expect(
      committed,
      "config/examples/config.schema.json is out of date; run `npm run schema:generate`",
    ).toEqual(generated);
  });

  it("describes the file format as a draft 2020-12 object schema", () => {
    const committed = JSON.parse(readFileSync(committedPath, "utf8")) as Record<string, unknown>;
    expect(committed.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(committed.type).toBe("object");
  });
});
