import { defineConfig } from "drizzle-kit";
// Generates SQL migrations into the Worker's migrations dir; wrangler applies them to D1.
export default defineConfig({ dialect: "sqlite", schema: "./src/schema/index.ts", out: "../../apps/app/migrations" });
