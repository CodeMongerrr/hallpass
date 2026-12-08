import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";

// One Worker serves the API, webhooks, queues, cron and the React SPA (static assets).
export default defineConfig({ plugins: [react(), tailwindcss(), cloudflare()] });
