import { defineConfig } from "vitest/config";

// Two suites (docs/TESTING.md). `pnpm check` runs core: in-memory, seconds, no network, no secrets.
// `pnpm check:deep` and `pnpm test` run both: deep adds the real local D1 (Miniflare), sign-ins and HTTP matrices.
// Live model calls are never here: `HALLPASS_LIVE_EVAL=1 pnpm eval --real` is its own budgeted stage.
const deep = ["apps/app/worker/**/*.test.ts"];
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "core",
          include: ["packages/**/*.test.ts", "evals/**/*.test.ts", "apps/app/src/**/*.test.{ts,tsx}", "tests/**/*.test.{ts,tsx}"],
          exclude: ["**/node_modules/**", ...deep],
        },
      },
      // Deep tests boot Miniflare; on a busy host the 5 s default reads as a generic timeout, not a failed rule.
      { test: { name: "deep", include: deep, exclude: ["**/node_modules/**"], testTimeout: 30_000, hookTimeout: 60_000 } },
    ],
  },
});
