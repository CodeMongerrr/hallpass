// Operations health for one school (#88): is the clock running, are sends going out, which school workflows a
// failure touches, and model spend against its limits. Read only, from records Hallpass already keeps (Ticker state,
// outbox, inbound, job and decision rows, ai_runs). Nothing here names a person, a chat id or a message body.
import { DIGEST_DAILY_CEILING_USD } from "@hallpass/ai";
import { INSIGHT_DAILY_CEILING_USD } from "./insights";
import { localClock } from "./reminders";

export type Status = "healthy" | "delayed" | "budget" | "provider" | "unknown";
const RANK: Status[] = ["healthy", "unknown", "delayed", "budget", "provider"];
const worst = (xs: Status[]) => xs.reduce((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a), "healthy" as Status);
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const MIN = 60_000, H = 60 * MIN;

// What a send was for, from its outbox key. Used to say which school workflow a failure affects.
export const WORKFLOWS: [prefix: string, key: string, label: string][] = [
  ["remind:", "reminders", "Reminders to students and families"], ["digest:", "reminders", "Reminders to students and families"],
  ["announce:", "announcements", "New assignments posted to classes"], ["assigned:", "announcements", "New assignments posted to classes"],
  ["cancelled:", "announcements", "New assignments posted to classes"], ["due-moved:", "announcements", "New assignments posted to classes"],
  ["doubt-reply:", "doubts", "Teacher replies to doubts"], ["lesson-ask:", "lessons", "Lesson check-ins to teachers"],
  ["brief:", "briefings", "Morning briefings"], ["draft:", "drafts", "Assignment drafts in chat"], ["move:", "drafts", "Assignment drafts in chat"],
  ["reply:", "replies", "Replies in chat"], ["menu:", "replies", "Replies in chat"],
];
export const workflowOf = (idemKey: string) => {
  const w = WORKFLOWS.find(([p]) => idemKey.startsWith(p));
  return w ? { key: w[1], label: w[2] } : { key: "replies", label: "Replies in chat" };
};

// Costly model tasks, their daily limit per school (null: no limit set) and what still works past it.
const BUDGETS: Record<string, { label: string; limit: number | null; fallback: string }> = {
  assignment_insight: { label: "Class understanding", limit: INSIGHT_DAILY_CEILING_USD, fallback: "The last summary stays; it refreshes tomorrow." },
  gen_parent_digest: { label: "Parent digests", limit: DIGEST_DAILY_CEILING_USD, fallback: "Parents get the plain template digest." },
  classify_intent: { label: "Understanding chat messages", limit: null, fallback: "Keyword rules answer, and ask before acting." },
};

export async function health(env: Env, schoolId: string, now = Date.now()) {
  const tz = (await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(schoolId).first<{ timezone: string }>())?.timezone ?? "UTC";

  // The clock (Ticker Durable Object). Quarter-hour jobs should have run within the last 20 minutes.
  let clock: { status: Status; lastRun: string | null; nextRun: string | null; stopped: boolean };
  try {
    const t = env.TICKER ? await env.TICKER.get(env.TICKER.idFromName("ticker")).status() : null;
    const last = t?.lastQuarter ? Date.parse(t.lastQuarter) : 0;
    clock = t ? { status: t.stopped || now - last > 20 * MIN ? "delayed" : "healthy", lastRun: t.lastQuarter, nextRun: t.nextAlarm, stopped: t.stopped }
      : { status: "unknown", lastRun: null, nextRun: null, stopped: false };
  } catch { clock = { status: "unknown", lastRun: null, nextRun: null, stopped: false }; }

  // Sends: anything due and still pending after 10 minutes is late; retryable provider errors in the last hour
  // (5xx, 429, network) mean the provider is struggling, not our data.
  const o = await env.DB.prepare(`SELECT
      sum(status = 'pending' AND (not_before IS NULL OR not_before <= ?)) AS pending,
      min(CASE WHEN status = 'pending' AND (not_before IS NULL OR not_before <= ?) THEN coalesce(not_before, created_at) END) AS oldest,
      sum(status = 'pending' AND not_before > ?) AS held,
      sum(status = 'sent' AND created_at > ?) AS sent,
      sum(status IN ('failed', 'dead') AND created_at > ?) AS failed,
      sum(status = 'cancelled' AND created_at > ?) AS cancelled,
      sum(status = 'pending' AND error IS NOT NULL AND created_at > ? AND (error LIKE '5%' OR error LIKE '429%' OR error NOT GLOB '[0-9]*')) AS providerErrors
    FROM outbox WHERE school_id = ?`).bind(now, now, now, now - 24 * H, now - 24 * H, now - 24 * H, now - H, schoolId)
    .first<{ pending: number | null; oldest: number | null; held: number | null; sent: number | null; failed: number | null; cancelled: number | null; providerErrors: number | null }>();
  const late = !!o?.oldest && now - o.oldest > 10 * MIN;
  const sends = {
    status: ((o?.providerErrors ?? 0) >= 3 ? "provider" : late ? "delayed" : "healthy") as Status,
    pending: o?.pending ?? 0, oldestPending: iso(o?.oldest), heldForQuietHours: o?.held ?? 0,
    last24h: { sent: o?.sent ?? 0, failed: o?.failed ?? 0, cancelled: o?.cancelled ?? 0 },
  };

  const i = await env.DB.prepare(`SELECT sum(status IN ('received', 'processing') AND received_at < ?) AS stuck, sum(status = 'dead' AND received_at > ?) AS dead
    FROM inbound_messages WHERE school_id = ?`).bind(now - 10 * MIN, now - 24 * H, schoolId).first<{ stuck: number | null; dead: number | null }>();
  const inbound = { status: ((i?.stuck ?? 0) > 0 ? "delayed" : "healthy") as Status, stuck: i?.stuck ?? 0, deadLast24h: i?.dead ?? 0 };

  // Which school workflows have sends that failed (last 24 h) or are late now.
  const rows = (await env.DB.prepare(`SELECT idem_key AS k, status FROM outbox WHERE school_id = ? AND ((status IN ('failed', 'dead') AND created_at > ?)
    OR (status = 'pending' AND coalesce(not_before, created_at) < ?)) LIMIT 2000`).bind(schoolId, now - 24 * H, now - 10 * MIN).all<{ k: string; status: string }>()).results;
  const impact = new Map<string, { key: string; label: string; failed: number; late: number }>();
  for (const r of rows) {
    const w = workflowOf(r.k);
    const x = impact.get(w.key) ?? { ...w, failed: 0, late: 0 };
    if (r.status === "pending") x.late++; else x.failed++;
    impact.set(w.key, x);
  }

  // Last run of each scheduled job, as seen from this school's records.
  const last = async (sql: string) => (await env.DB.prepare(sql).bind(schoolId).first<{ t: number | null }>())?.t ?? null;
  const jobs = [
    { name: "Reminders", lastRun: iso(await last(`SELECT max(at) AS t FROM reminder_decisions WHERE school_id = ?`)), every: "15 min" },
    { name: "New assignment posts", lastRun: iso(await last(`SELECT max(created_at) AS t FROM audit_events WHERE school_id = ? AND action = 'assignment.announced'`)), every: "1 min" },
    { name: "Lesson check-ins", lastRun: iso(await last(`SELECT max(asked_at) AS t FROM lessons WHERE school_id = ?`)), every: "1 min" },
    { name: "Class understanding", lastRun: iso(await last(`SELECT max(generated_at) AS t FROM assignment_insights WHERE school_id = ?`)), every: "15 min" },
  ];

  // Model spend today (school time) by task, against its limit. A missing sum is shown as unavailable, never as 0.
  const c = localClock(now, tz);
  const midnight = now - c.minutes * MIN - (now % MIN);
  const spend = (await env.DB.prepare(`SELECT task, sum(coalesce(cost_usd, 0)) AS usd, count(*) AS calls, sum(cache_hit) AS cached, sum(ok = 0) AS failed
    FROM ai_runs WHERE school_id = ? AND at >= ? GROUP BY task`).bind(schoolId, midnight).all<{ task: string; usd: number; calls: number; cached: number; failed: number }>()).results;
  const budgets = Object.entries(BUDGETS).map(([task, b]) => {
    const s = spend.find((x) => x.task === task);
    const reached = b.limit !== null && (s?.usd ?? 0) >= b.limit;
    return { task, label: b.label, spentUsd: s?.usd ?? 0, limitUsd: b.limit, calls: s?.calls ?? 0, cached: s?.cached ?? 0, failed: s?.failed ?? 0,
      status: (reached ? "budget" : (s?.failed ?? 0) >= 3 && (s?.failed ?? 0) === (s?.calls ?? 0) ? "provider" : "healthy") as Status, fallback: b.fallback };
  });
  const totalUsd = spend.reduce((a, x) => a + (x.usd ?? 0), 0);

  return {
    at: new Date(now).toISOString(), timezone: tz,
    overall: worst([clock.status === "unknown" ? "healthy" : clock.status, sends.status, inbound.status, ...budgets.map((b) => b.status)]),
    clock, sends, inbound, impact: [...impact.values()].sort((a, b) => b.failed + b.late - (a.failed + a.late)), jobs,
    budgets, spentTodayUsd: totalUsd,
  };
}
