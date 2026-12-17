import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Builds dist/ once, for the tests that run the CLI as a child process (test/e2e).
    globalSetup: ["test/e2e/global-setup.ts"],
    // test/fixtures is data (a target repo with its own suite and known bugs), never run here.
    exclude: [...configDefaults.exclude, "test/fixtures/**"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      reporter: ["text", "lcov"],
      thresholds: {
        lines: 85,
        statements: 85,
        functions: 85,
        branches: 80,
      },
    },
  },
});
