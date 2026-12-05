/** Spike-only vitest config: runs test/spike without touching the project's vitest.config.ts. */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "spike",
    include: ["test/spike/**/*.spike.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
