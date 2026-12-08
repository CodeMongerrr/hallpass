import { Hono } from "hono";

// Single Worker: API, Telegram webhook, queue consumers, cron, Durable Objects, Workflows.
// Owners: api/ = Backend, channels/ + jobs/ + live/ = Distributed Systems, AI calls via @hallpass/ai.
const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => c.json({ ok: true }));

export default {
  fetch: app.fetch,
  async queue(_batch: MessageBatch, _env: Env) {},
  async scheduled(_ctrl: ScheduledController, _env: Env) {},
} satisfies ExportedHandler<Env>;

export { SchoolLive } from "./live/school-live";
export { ParseDocument } from "./jobs/parse-document";
