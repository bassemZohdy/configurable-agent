// Writes config/examples/config.schema.json from configJsonSchema() in the built output.
// Run through `npm run schema:generate`, which builds first.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const schemaModule = pathToFileURL(resolve(root, "dist/config/schema.js")).href;
const outputPath = resolve(root, "config/examples/config.schema.json");

const { configJsonSchema } = await import(schemaModule);
writeFileSync(outputPath, `${JSON.stringify(configJsonSchema(), null, 2)}\n`);
console.log(`wrote ${outputPath}`);
