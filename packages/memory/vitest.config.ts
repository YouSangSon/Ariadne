import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "dist/**"],
    environment: "node",
    // Many tests start real processes, which take over 15 seconds on a busy computer. This only has to end a hang.
    testTimeout: 60_000,
    env: {
      LOG_LEVEL: "silent",
    },
  },
});
