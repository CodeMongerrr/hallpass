import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["packages/**/*.test.ts", "evals/**/*.test.ts", "apps/app/worker/**/*.test.ts", "apps/app/src/**/*.test.ts", "tests/**/*.test.ts"] } });
