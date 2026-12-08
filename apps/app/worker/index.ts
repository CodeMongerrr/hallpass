import { Hono } from "hono";
import { safeEqual } from "@hallpass/channels";
import { deps } from "./channels/deps";
import { telegramWebhook, type InboundMsg } from "./channels/gateway";
import { processInbound } from "./channels/inbound";
import { deliver, type OutboxMsg } from "./channels/outbox";
import { reconcile } from "./jobs/reconcile";
import { expireCheckins, morningBriefing, reminderSweep } from "./jobs/reminders";
import "./api/wire"; // Backend plugs its handlers and session into channels/deps

// Single Worker: API, Telegram webhook, queue consumers, cron, Durable Objects, Workflows.
// Owners: api/ = Backend, channels/ + jobs/ + live/ = Distributed Systems, AI calls via @hallpass/ai.
const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => c.json({ ok: true }));

app.post("/webhooks/telegram", (c) => telegramWebhook(c.req.raw, c.env));

// Live dashboard socket. The school comes from the session, never from the URL.
app.get("/live", async (c) => {
  if (c.req.header("Upgrade") !== "websocket") return c.text("expected websocket", 426);
  const s = await deps.session(c.req.raw, c.env);
  if (!s) return c.text("unauthorized", 401);
  const headers = new Headers(c.req.raw.headers);
  headers.set("X-Hallpass-User", s.userId);
  return c.env.SCHOOL_LIVE.get(c.env.SCHOOL_LIVE.idFromName(s.schoolId)).fetch(new Request(c.req.raw, { headers }));
});

// Demo and ops trigger: POST /ops/run?job=sweep|briefing|checkins|all
// An admin session runs it for their own school; the OPS_TOKEN bearer (scripts) may name any school.
app.post("/ops/run", async (c) => {
  let schoolId: string | undefined;
  const bearer = c.req.header("Authorization")?.replace(/^Bearer /, "");
  if (bearer && c.env.OPS_TOKEN && (await safeEqual(bearer, c.env.OPS_TOKEN))) schoolId = c.req.query("school") || undefined;
  else {
    const s = await deps.session(c.req.raw, c.env);
    if (!s) return c.json({ error: "unauthorized" }, 401);
    if (s.role !== "admin") return c.json({ error: "forbidden", reason: "role_lacks_action" }, 403);
    schoolId = s.schoolId;
  }
  const job = c.req.query("job") ?? "all";
  const now = Date.now();
  const out: Record<string, unknown> = {};
  if (job === "sweep" || job === "all") out.sweep = await reminderSweep(c.env, now, schoolId);
  if (job === "briefing" || job === "all") out.briefing = await morningBriefing(c.env, now, true, schoolId);
  if (job === "checkins" || job === "all") out.checkins = await expireCheckins(c.env, now);
  return c.json(out);
});

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch, env: Env) {
    if (batch.queue === "hallpass-outbox") {
      for (const m of (batch as MessageBatch<OutboxMsg>).messages) await deliver(env, m);
      return;
    }
    if (batch.queue === "hallpass-inbound") {
      for (const m of (batch as MessageBatch<InboundMsg>).messages) {
        try { await processInbound(env, m.body.inboundId); m.ack(); } // done, skipped or dead (permanent): all final
        catch (err) {
          console.error(JSON.stringify({ at: "inbound", inboundId: m.body.inboundId, attempt: m.attempts, error: String((err as Error)?.message ?? err).slice(0, 200) }));
          m.retry({ delaySeconds: Math.min(300, 5 * 2 ** m.attempts) });
        }
      }
    }
  },
  async scheduled(ctrl: ScheduledController, env: Env, ctx: ExecutionContext) {
    const now = ctrl.scheduledTime;
    const jobs = ctrl.cron === "* * * * *" ? [reconcile(env, now)] : [reminderSweep(env, now), morningBriefing(env, now), expireCheckins(env, now)];
    ctx.waitUntil(Promise.allSettled(jobs).then((r) => {
      for (const x of r) if (x.status === "rejected") console.error(JSON.stringify({ at: "cron", error: String(x.reason).slice(0, 200) }));
    }));
  },
} satisfies ExportedHandler<Env>;

export { SchoolLive } from "./live/school-live";
export { ParseDocument } from "./jobs/parse-document";
