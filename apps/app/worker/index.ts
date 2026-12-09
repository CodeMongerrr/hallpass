import { Hono } from "hono";
import { AppError, AuthError, ForbiddenError, RateLimited, ValidationError, isRetryable, toProblem } from "@hallpass/core";
import { api } from "./api";
import { safeEqual } from "@hallpass/channels";
import { deps } from "./channels/deps";
import { discordWebhook, telegramWebhook, whatsappHandshake, whatsappWebhook, type InboundMsg } from "./channels/gateway";
import { setupGuild, syncRoles } from "./channels/discord-guild";
import { processInbound, retryable } from "./channels/inbound";
import { loadActor } from "./api/repo";
import { db as makeDb } from "@hallpass/db";
import { dropLiveUser, type LiveScope } from "./live/school-live";
import { deliver, type OutboxMsg } from "./channels/outbox";
import { listDead, retryDead } from "./jobs/dlq";
import { channelStatus, channelTest } from "./channels/status";
import { health } from "./jobs/health";
import { expireCheckins, reminderSweep } from "./jobs/reminders";
import { briefings } from "./jobs/briefing";
import { MINUTE, QUARTER, runTick } from "./jobs/tick";
import "./api/wire"; // Backend plugs its handlers and session into channels/deps
import { demoReset } from "./api/demo";

// Single Worker: API, Telegram webhook, queue consumers, cron, Durable Objects, Workflows.
// Owners: api/ = Backend, channels/ + jobs/ + live/ = Distributed Systems, AI calls via @hallpass/ai.
type Vars = { correlationId: string };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// Order (PLAN 7a): correlation id, security headers, rate limit, auth, validation, handler, onError.
// /api/* runs Backend's own chain inside its router; these cover the routes this file owns.
// The clock heals itself: the first request an isolate serves makes sure the Ticker has an alarm (cheap, once).
let tickerChecked = false;
const ticker = (env: Env) => env.TICKER.get(env.TICKER.idFromName("ticker"));
app.use("*", async (c, next) => {
  if (!tickerChecked && c.env.TICKER) {
    tickerChecked = true;
    const p = ticker(c.env).ensure().catch((err) => { tickerChecked = false; console.error(JSON.stringify({ at: "ticker.ensure", error: String(err).slice(0, 200) })); });
    try { c.executionCtx.waitUntil(p); } catch { /* no execution context (tests): the promise still runs */ }
  }
  c.set("correlationId", crypto.randomUUID());
  await next();
  if (c.res.status === 101) return; // a WebSocket upgrade response cannot be rebuilt with new headers
  c.header("x-correlation-id", c.get("correlationId"));
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "same-origin");
});
app.onError((e, c) => {
  if (!(e instanceof AppError)) console.error(JSON.stringify({ correlationId: c.get("correlationId"), action: c.req.path, outcome: "error", error: (e as Error)?.name }));
  const p = toProblem(e, c.get("correlationId"));
  return c.body(JSON.stringify(p.body), p.status as 500, { "content-type": "application/problem+json" });
});

app.get("/api/health", (c) => c.json({ ok: true }));
// Signing out also closes that person's live sockets, so a signed-out browser stops receiving at once. Done even
// if sign-out itself fails: at worst a still-signed-in browser reconnects and gets its scope again.
app.post("/api/auth/sign-out", async (c, next) => {
  const s = await deps.session(c.req.raw, c.env).catch(() => null);
  await next();
  if (s) await dropLiveUser(c.env, s.schoolId, s.userId).catch(() => undefined);
});
app.route("/api", api);

app.post("/webhooks/telegram", (c) => telegramWebhook(c.req.raw, c.env));
app.post("/webhooks/discord", (c) => discordWebhook(c.req.raw, c.env));
app.get("/webhooks/whatsapp", (c) => whatsappHandshake(c.req.raw, c.env));
app.post("/webhooks/whatsapp", (c) => whatsappWebhook(c.req.raw, c.env));

// Live dashboard socket. The school comes from the session, never from the URL.
app.get("/live", async (c) => {
  if (c.req.header("Upgrade") !== "websocket") return c.text("expected websocket", 426);
  const s = await deps.session(c.req.raw, c.env);
  if (!s) throw new AuthError("no_session");
  // The viewer's scope travels to the Durable Object, which filters every broadcast by it. Built here from the
  // session and the database; any client-sent copy of these headers is overwritten.
  // Backend's loadActor: the one that knows coordinators' grades, so a coordinator sees their classes.
  const a = await loadActor(makeDb(c.env.DB), s.userId);
  if (!a || a.schoolId !== s.schoolId) throw new AuthError("no_session");
  const scope: LiveScope = { userId: s.userId, schoolId: s.schoolId, role: s.role, classIds: a.classIds ?? [],
    studentIds: s.role === "student" ? (a.studentId ? [a.studentId] : []) : (a.childIds ?? []) };
  const headers = new Headers(c.req.raw.headers);
  headers.set("X-Hallpass-Scope", JSON.stringify(scope));
  return c.env.SCHOOL_LIVE.get(c.env.SCHOOL_LIVE.idFromName(s.schoolId)).fetch(new Request(c.req.raw, { headers }));
});

// /ops/*: an admin session acts on its own school; the OPS_TOKEN bearer (scripts) may name any school.
app.use("/ops/*", async (c, next) => {
  // CSRF: a browser's state-changing request must come from our own origin (scripts send no Origin).
  const origin = c.req.header("origin");
  if (c.req.method !== "GET" && origin && origin !== new URL(c.req.url).origin) throw new ForbiddenError("bad_origin");
  // Optional so tests and older configs without the binding still run.
  const limiter: RateLimit | undefined = c.env.RATE_LIMIT;
  if (limiter && !(await limiter.limit({ key: `ops:${c.req.header("cf-connecting-ip") ?? "?"}` })).success) throw new RateLimited("rate_limited", 60);
  await next();
});
// sessionOk: whether an admin session may call this route. Jobs that message real people (reminders, briefings)
// and Discord setup take the ops token only, except in local dev, where the admin's demo button may run them.
async function opsActor(c: { req: { header(n: string): string | undefined; raw: Request; query(k: string): string | undefined }; env: Env }, sessionOk = true) {
  const bearer = c.req.header("Authorization")?.replace(/^Bearer /, "");
  if (bearer && c.env.OPS_TOKEN && (await safeEqual(bearer, c.env.OPS_TOKEN))) return { userId: "ops", schoolId: c.req.query("school") || undefined };
  if (!sessionOk) throw new AuthError("ops_token_required");
  const s = await deps.session(c.req.raw, c.env);
  if (!s) throw new AuthError("no_session");
  if (s.role !== "admin") throw new ForbiddenError("role_lacks_action");
  return { userId: s.userId, schoolId: s.schoolId as string | undefined };
}

// Demo trigger: POST /ops/run?job=sweep|briefing|checkins|all
app.post("/ops/run", async (c) => {
  const { schoolId } = await opsActor(c, c.env.ENVIRONMENT === "dev"); // admin sessions run ops in dev only, never on staging
  if (c.env.TICKER) await ticker(c.env).ensure();
  const job = c.req.query("job") ?? "all";
  const now = Date.now();
  const out: Record<string, unknown> = {};
  if (job === "sweep" || job === "all") out.sweep = await reminderSweep(c.env, now, schoolId);
  // Outside 07:30-07:59 the briefing only goes out with an explicit force=1: a routine "all" run must not send it
  // early and use up the day's one briefing.
  if (job === "briefing" || job === "all") out.briefing = await briefings(c.env, now, c.req.query("force") === "1", schoolId);
  if (job === "checkins" || job === "all") out.checkins = await expireCheckins(c.env, now);
  return c.json(out);
});

// Demo school back to seed.sql (Backend's api/demo.ts): ops token only, dev and staging only.
app.post("/ops/demo/reset", async (c) => c.json(await demoReset(c.req.raw, c.env, crypto.randomUUID())));

// Discord server build and role sync without a slash command: POST /ops/discord/setup?guild=<id>[&school=<id>]
app.post("/ops/discord/setup", async (c) => {
  const { userId, schoolId } = await opsActor(c, c.env.ENVIRONMENT === "dev");
  const guild = c.req.query("guild") ?? "";
  if (!schoolId || !/^\d{5,25}$/.test(guild)) throw new ValidationError("school_and_guild_required");
  const setup = await setupGuild(c.env, guild, schoolId, userId);
  return c.json({ setup, sync: await syncRoles(c.env, guild) });
});

// Discord Gateway: POST /ops/discord/gateway?action=start|stop|status (needs DISCORD_GATEWAY=on to start).
// One connection serves every school, so only the ops token may touch it, not a school admin.
app.post("/ops/discord/gateway", async (c) => {
  const bearer = c.req.header("Authorization")?.replace(/^Bearer /, "");
  if (!bearer || !c.env.OPS_TOKEN || !(await safeEqual(bearer, c.env.OPS_TOKEN))) throw new AuthError("ops_token_required");
  const gw = c.env.DISCORD_GW.get(c.env.DISCORD_GW.idFromName("main"));
  const action = c.req.query("action") ?? "status";
  if (action === "start") return c.json(await gw.start());
  if (action === "stop") return c.json(await gw.stop());
  return c.json(await gw.status());
});

// The clock: POST /ops/ticker?action=status|start|stop (ops token only). stop holds until start, even across requests.
app.post("/ops/ticker", async (c) => {
  const bearer = c.req.header("Authorization")?.replace(/^Bearer /, "");
  if (!bearer || !c.env.OPS_TOKEN || !(await safeEqual(bearer, c.env.OPS_TOKEN))) throw new AuthError("ops_token_required");
  const t = ticker(c.env), action = c.req.query("action") ?? "status";
  return c.json(action === "stop" ? await t.stop() : action === "start" ? await t.start() : await t.status());
});

// Settings -> Channels (channels/status.ts): GET /ops/channels; POST /ops/channels/:channel/test sends to the admin's own account.
app.get("/ops/channels", async (c) => {
  const { userId, schoolId } = await opsActor(c);
  if (!schoolId) throw new ValidationError("school_required");
  return c.json({ channels: await channelStatus(c.env, schoolId, userId) });
});
app.post("/ops/channels/:channel/test", async (c) => {
  const { userId, schoolId } = await opsActor(c);
  if (!schoolId) throw new ValidationError("school_required");
  return c.json(await channelTest(c.env, schoolId, userId, c.req.param("channel"), c.get("correlationId")));
});

// Health for the admin's Operations page (jobs/health.ts): GET /ops/health -> clock, sends, impact, jobs, budgets.
app.get("/ops/health", async (c) => {
  const { schoolId } = await opsActor(c);
  if (!schoolId) throw new ValidationError("school_required");
  return c.json(await health(c.env, schoolId));
});

// Dead letters: GET /ops/dead -> { items: DeadItem[] }; POST /ops/dead/:kind/:id/retry -> 204
app.get("/ops/dead", async (c) => {
  const { schoolId } = await opsActor(c);
  if (!schoolId) throw new ValidationError("school_required");
  return c.json({ items: await listDead(c.env, schoolId) });
});
app.post("/ops/dead/:kind/:id/retry", async (c) => {
  const { userId, schoolId } = await opsActor(c);
  if (!schoolId) throw new ValidationError("school_required");
  await retryDead(c.env, schoolId, c.req.param("kind"), c.req.param("id"), userId, c.get("correlationId"));
  return c.body(null, 204);
});

// Spread retries so a burst of failures does not come back as a burst.
const jitter = (s: number) => Math.max(1, Math.round(s * (0.8 + Math.random() * 0.4)));

// hallpass-inbound-staging, hallpass-outbox-pr-12 -> hallpass-inbound, hallpass-outbox. Any environment suffix works.
export const queueBase = (name: string) => /^(hallpass-(?:inbound|outbox))(?:-.+)?$/.exec(name)?.[1] ?? name;

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch, env: Env) {
    // Deployed queues carry their environment as a suffix (hallpass-inbound-staging): match on the base name.
    const queue = queueBase(batch.queue);
    if (queue === "hallpass-outbox") {
      for (const m of (batch as MessageBatch<OutboxMsg>).messages) await deliver(env, m);
      return;
    }
    if (queue === "hallpass-inbound") {
      for (const m of (batch as MessageBatch<InboundMsg>).messages) {
        try { await processInbound(env, m.body.inboundId); m.ack(); } // done, skipped or dead (permanent): all final
        catch (err) {
          console.error(JSON.stringify({ at: "inbound", inboundId: m.body.inboundId, attempt: m.attempts, error: String((err as Error)?.message ?? err).slice(0, 200) }));
          if (!retryable(err)) m.ack(); // processInbound already parked it as dead
          else m.retry({ delaySeconds: jitter(Math.min(300, 5 * 2 ** m.attempts)) });
        }
      }
      return;
    }
    // A queue we don't know: never ack silently. Throwing retries the batch, then it lands in the DLQ.
    throw new Error(`no consumer for queue ${batch.queue}`);
  },
  // Deployed environments have no cron triggers; the Ticker Durable Object is the clock. This stays for local dev.
  async scheduled(ctrl: ScheduledController, env: Env, ctx: ExecutionContext) {
    const now = Math.floor(ctrl.scheduledTime / MINUTE) * MINUTE;
    ctx.waitUntil(runTick(env, now, now % QUARTER === 0));
  },
} satisfies ExportedHandler<Env>;

export { SchoolLive } from "./live/school-live";
export { Ticker } from "./jobs/ticker";
export { DiscordGateway } from "./channels/discord-gateway";
export { ParseDocument } from "./jobs/parse-document";
