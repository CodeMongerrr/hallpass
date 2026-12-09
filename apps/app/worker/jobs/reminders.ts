// Cron every 15 min (and /ops/run for the demo): reminder sweep, 07:30 teacher briefing, stale check-ins.
// Every reminder decision is a reminder_decisions row, skips included, unique per (work item, rule, slot),
// so a rerun or a double click cannot send twice and "why didn't she get a reminder?" has an answer.
import { assignmentChain } from "../api/chain";
import { ForbiddenError, NotFoundError, can, type Action, type Actor, type WorkState } from "@hallpass/core";
import { enqueue } from "../channels/outbox";
import { actsAs, dest, personal, type Dest } from "../channels/persona";
import type { ReminderSettings } from "../api/types";

const H = 3_600_000;

// Every step is a policy field (policies.ladder); these are the defaults when a school has none.
// guardianApproval: a family message waits for a teacher's approval (default on; only an explicit false turns it off).
export type Ladder = { firstNudgeH: number; secondNudgeH: number; guardianOverdueH: number; guardianBlockedH: number; guardian: boolean; guardianApproval?: boolean };
export const DEFAULT_LADDER: Ladder = { firstNudgeH: 48, secondNudgeH: 24, guardianOverdueH: 48, guardianBlockedH: 24, guardian: true };

export type Audience = "student" | "teacher" | "guardian";
export type Decision = { rule: string; decision: "send" | "skip_state" | "escalate"; audience?: Audience };

// Pure: what the ladder says for one work item right now. Only rules whose time has come are returned.
export function decide(state: WorkState, dueAt: number, lastActivityAt: number | null, now: number, l: Ladder = DEFAULT_LADDER): Decision[] {
  const left = dueAt - now;
  if (state === "submitted" || state === "completed") return [{ rule: "done", decision: "skip_state" }];
  if (state === "blocked") {
    // No nagging a stuck student. The teacher was told when they got stuck; the guardian hears if it stays unanswered.
    const since = lastActivityAt ?? now;
    return now - since >= l.guardianBlockedH * H
      ? [{ rule: "blocked_guardian", decision: "escalate", audience: "guardian" }]
      : [{ rule: "blocked", decision: "skip_state" }];
  }
  const out: Decision[] = [];
  const silent = state === "assigned";
  if (left <= l.firstNudgeH * H && left > l.secondNudgeH * H) out.push(silent ? { rule: "first_nudge", decision: "send", audience: "student" } : { rule: "first_nudge", decision: "skip_state" });
  if (left <= l.secondNudgeH * H && left > 0) out.push({ rule: "second_nudge", decision: "send", audience: "student" }); // silent, in progress, revision
  if (left <= 0) {
    if (silent) out.push({ rule: "overdue", decision: "send", audience: "student" });
    else out.push({ rule: "overdue", decision: "skip_state" }); // in progress: one gentle nudge only
    if (silent || state === "revision_requested") out.push({ rule: "overdue_teacher", decision: "send", audience: "teacher" });
    if (silent && -left >= l.guardianOverdueH * H) out.push({ rule: "overdue_guardian", decision: "escalate", audience: "guardian" });
  }
  return out;
}

// Minutes since local midnight and the local date in the school's timezone.
export function localClock(now: number, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" })
    .formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday!) + 1;
  return { minutes: Number(p.hour) * 60 + Number(p.minute), date: `${p.year}-${p.month}-${p.day}`, weekday };
}
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h! * 60 + (m ?? 0); };

// Quiet hours push a message to the end of the window instead of dropping it. null = send now.
export function quietUntil(now: number, tz: string, start: string, end: string): number | null {
  const m = localClock(now, tz).minutes, s = hm(start), e = hm(end);
  const inQuiet = s <= e ? m >= s && m < e : m >= s || m < e; // window may wrap midnight
  if (!inQuiet) return null;
  const wait = (e - m + 1440) % 1440;
  return now + wait * 60_000 - (now % 60_000);
}

type School = { id: string; timezone: string };
type Policy = ReminderSettings & { version: number };
type Item = { id: string; studentId: string; state: WorkState; lastActivityAt: number | null; assignmentId: string; title: string; dueAt: number; classId: string; className: string; teacherId: string; studentName: string };

export function reminderSettings(quietStart = "21:00", quietEnd = "07:00", stored: unknown = {}): ReminderSettings {
  const row = stored && typeof stored === "object" && !Array.isArray(stored)
    ? stored as Partial<Ladder> & { telegramReminders?: boolean } : {};
  const hours = (key: Exclude<keyof Ladder, "guardian" | "guardianApproval">) => {
    const value = row[key];
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 720 ? value : DEFAULT_LADDER[key];
  };
  return { quietStart, quietEnd, telegramReminders: row.telegramReminders !== false,
    ladder: {
      firstNudgeH: hours("firstNudgeH"), secondNudgeH: hours("secondNudgeH"),
      guardianOverdueH: hours("guardianOverdueH"), guardianBlockedH: hours("guardianBlockedH"), guardian: row.guardian !== false, guardianApproval: row.guardianApproval !== false,
    },
  };
}

export async function policyFor(env: Env, schoolId: string): Promise<Policy> {
  const p = await env.DB.prepare(`SELECT version, quiet_start, quiet_end, ladder FROM policies WHERE school_id = ? ORDER BY version DESC LIMIT 1`).bind(schoolId)
    .first<{ version: number; quiet_start: string; quiet_end: string; ladder: string }>();
  if (!p) return { version: 0, ...reminderSettings() };
  let ladder: unknown = {};
  try { ladder = JSON.parse(p.ladder ?? "{}"); } catch { /* bad policy json: defaults */ }
  return { version: p.version, ...reminderSettings(p.quiet_start, p.quiet_end, ladder) };
}

// The account a person's private messages go to (channels/persona.ts personal()), or null when none is linked.
async function personalChat(env: Env, userId: string, schoolId: string): Promise<Dest | null> {
  const r = await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id FROM channel_identities ci WHERE ${actsAs(env)} = ? AND ci.school_id = ? AND ${personal(env)}`)
    .bind(userId, schoolId).first<{ channel: string; id: string }>();
  return r ? dest(r) : null;
}

const due = (ms: number, tz: string) => new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(ms));

// What a run did, or in a dry run would do, by outcome and destination. "queued" is handed to the outbox, never "sent":
// delivery is reported by the outbox itself.
export type RunOutcome = "queued" | "held_quiet" | "waiting_approval" | "no_destination";
export type SweepResult = { decisions: number; sent: number; skipped: number; byOutcome: Record<RunOutcome, Partial<Record<Audience, number>>> };
// classIds: only these classes (a teacher's own run). dryRun: decide and count, write nothing, send nothing.
export type SweepOpts = { classIds?: string[]; dryRun?: boolean };

export async function reminderSweep(env: Env, now = Date.now(), onlySchool?: string, opts: SweepOpts = {}): Promise<SweepResult> {
  const out: SweepResult = { decisions: 0, sent: 0, skipped: 0, byOutcome: { queued: {}, held_quiet: {}, waiting_approval: {}, no_destination: {} } };
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools ${onlySchool ? "WHERE id = ?" : ""}`).bind(...(onlySchool ? [onlySchool] : [])).all<School>()).results;
  const correlationId = `sweep:${new Date(now).toISOString()}`;
  for (const s of schools) {
    // One school's bad timezone or policy must not stop reminders for the others.
    try { await sweepSchool(env, s, now, correlationId, out, opts); }
    catch (err) { console.error(JSON.stringify({ at: "reminders.sweep", schoolId: s.id, error: (err as Error)?.name, message: String((err as Error)?.message).slice(0, 200) })); }
  }
  return out;
}

async function sweepSchool(env: Env, s: School, now: number, correlationId: string, out: SweepResult, opts: SweepOpts) {
  {
    const pol = await policyFor(env, s.id);
    if (!pol.telegramReminders) return;
    const quiet = quietUntil(now, s.timezone, pol.quietStart, pol.quietEnd);
    // A message to a family waits for a teacher's approval unless the school's policy turns that off.
    const approval = pol.ladder.guardianApproval !== false;
    const scoped = opts.classIds ? " AND a.class_id IN (SELECT value FROM json_each(?))" : "";
    const items = (await env.DB.prepare(
      `SELECT w.id, w.student_id AS studentId, w.state, w.last_activity_at AS lastActivityAt, a.id AS assignmentId, a.title, a.due_at AS dueAt,
              a.class_id AS classId, c.name AS className, a.created_by AS teacherId, st.name AS studentName
       FROM work_items w JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
       JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id JOIN students st ON st.id = w.student_id AND st.school_id = w.school_id
       WHERE w.school_id = ? AND a.state = 'published' AND (a.due_at BETWEEN ? AND ? OR w.state = 'blocked')${scoped}`,
    ).bind(s.id, now - 14 * 24 * H, now + pol.ladder.firstNudgeH * H, ...(opts.classIds ? [JSON.stringify(opts.classIds)] : [])).all<Item>()).results;

    const tally = (o: RunOutcome, a: Audience, n = 1) => { out.byOutcome[o][a] = (out.byOutcome[o][a] ?? 0) + n; };
    // Insert-or-ignore: two sweeps racing both enqueue the same idem key (one send) and one row wins here.
    // Each decision and its messages join the assignment's story, so Activity follows a reminder from decision to delivery.
    const chains = new Map<string, string>();
    const record = async (it: Item, rule: string, slot: string, decision: string, outboxId: string | null) => {
      if (!opts.dryRun) {
        const res = await env.DB.prepare(`INSERT INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, outbox_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
          .bind(crypto.randomUUID(), s.id, it.id, rule, slot, decision, pol.version, outboxId, now).run();
        if (res.meta.changes) await env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, 'system', 'reminder.decided', 'work_item', ?, ?, ?, ?)`)
          .bind(crypto.randomUUID(), s.id, await assignmentChain(env, s.id, it.assignmentId, chains), it.id, decision === "send" ? "ok" : "skipped",
            JSON.stringify({ rule, decision, ...(outboxId && quiet ? { heldUntil: new Date(quiet).toISOString() } : {}) }), now).run();
      }
      out.decisions++;
      if (outboxId) out.sent++; else out.skipped++;
    };
    const teacherDigest = new Map<string, { it: Item; rule: string; slot: string }[]>(); // assignment -> overdue students
    for (const it of items) {
      const slot = new Date(it.dueAt).toISOString(); // a new due date re-arms the ladder
      for (const d of decide(it.state, it.dueAt, it.lastActivityAt, now, pol.ladder)) {
        const seen = await env.DB.prepare(`SELECT 1 FROM reminder_decisions WHERE work_item_id = ? AND rule = ? AND slot = ?`).bind(it.id, d.rule, slot).first();
        if (seen) continue;
        let outboxId: string | null = null;
        if (d.audience === "teacher") {
          // Recorded after the digest is queued (below), so the row says what really happened.
          (teacherDigest.get(it.assignmentId) ?? teacherDigest.set(it.assignmentId, []).get(it.assignmentId)!).push({ it, rule: d.rule, slot });
          continue;
        }
        const to = d.audience === "student" ? await studentChat(env, it, s.id) : d.audience === "guardian" && pol.ladder.guardian ? await guardianChats(env, it, s.id) : [];
        const o = deliveryOutcome(d, { destinations: to.length, quiet, approval });
        if (o.outcome && d.audience) tally(o.outcome, d.audience, o.outcome === "queued" || o.outcome === "held_quiet" ? to.length : 1);
        if (o.sends && !opts.dryRun) for (const chatId of to) outboxId = await enqueueReminder(env, s.id, await assignmentChain(env, s.id, it.assignmentId, chains), it, d.rule, slot, chatId, quiet, s.timezone);
        await record(it, d.rule, slot, o.decision, outboxId);
      }
    }
    for (const [assignmentId, list] of teacherDigest) {
      const first = list[0]!.it;
      const to = await personalChat(env, first.teacherId, s.id);
      const o = deliveryOutcome({ rule: "overdue_teacher", decision: "send", audience: "teacher" }, { destinations: to ? 1 : 0, quiet, approval });
      tally(o.outcome!, "teacher");
      const names = list.map(({ it }) => `- ${it.studentName}${it.state === "revision_requested" ? " (revision)" : ""}`).join("\n");
      const outboxId = to && !opts.dryRun ? await enqueue(env, {
        idemKey: `digest:${assignmentId}:${list.map((x) => x.it.id).sort().join(",")}`, schoolId: s.id, correlationId: await assignmentChain(env, s.id, assignmentId, chains), channel: to.channel, chatId: to.chatId, notBefore: quiet ?? undefined,
        payload: { kind: "text", text: `${first.className} · ${first.title} is overdue for ${list.length}:\n${names}` },
      }) : null;
      for (const x of list) await record(x.it, x.rule, x.slot, o.decision, outboxId);
    }
  }
}

// Pure: what one ladder step does under a policy. The sweep and the policy preview both call this, so a preview
// can't promise something a run won't do.
export function deliveryOutcome(d: Decision, p: { destinations: number; quiet: number | null; approval: boolean }): { decision: string; outcome: RunOutcome | null; sends: boolean } {
  if (!d.audience) return { decision: d.decision, outcome: null, sends: false };
  if (!p.destinations) return { decision: "skip_optout", outcome: "no_destination", sends: false }; // guardian not opted in, or no linked account
  if (d.audience === "guardian" && p.approval) return { decision: "pending_approval", outcome: "waiting_approval", sends: false };
  return { decision: d.decision, outcome: p.quiet ? "held_quiet" : "queued", sends: true };
}

// ----- policy preview (#71): the same decide() and deliveryOutcome() a run uses, over given items, sending nothing -----
export type PreviewItem = { state: WorkState; dueAt: number; lastActivityAt: number | null; destinations?: Partial<Record<Audience, number>> };
export type PreviewStep = { rule: string; audience: Audience | null; decision: string; outcome: RunOutcome | "not_sent" | "reminders_off"; sendsAt: string | null };
export function previewItem(pol: ReminderSettings, tz: string, at: number, it: PreviewItem): PreviewStep[] {
  const quiet = quietUntil(at, tz, pol.quietStart, pol.quietEnd);
  return decide(it.state, it.dueAt, it.lastActivityAt, at, pol.ladder).map((d) => {
    const audience = d.audience ?? null;
    if (!pol.telegramReminders) return { rule: d.rule, audience, decision: "off", outcome: "reminders_off" as const, sendsAt: null };
    const destinations = d.audience === "guardian" && !pol.ladder.guardian ? 0 : it.destinations?.[d.audience!] ?? 1;
    const o = deliveryOutcome(d, { destinations, quiet, approval: pol.ladder.guardianApproval !== false });
    return { rule: d.rule, audience, decision: o.decision, outcome: o.outcome ?? "not_sent", sendsAt: o.sends ? due(quiet ?? at, tz) : null };
  });
}
// The next moment (on or after now) at a local minute of the day.
const nextLocal = (now: number, tz: string, minute: number) => now - (now % 60_000) + ((minute - localClock(now, tz).minutes + 1440) % 1440) * 60_000;
export type PreviewCase = { key: "quiet_hours" | "blocked" | "submitted" | "guardian_opted_out"; at: string; steps: PreviewStep[] };
/** Four made-up learners in school time: a reminder during quiet hours, a stuck learner, one who handed in, a family that never opted in. */
export function previewDelivery(pol: ReminderSettings, tz: string, now: number): { preview: true; timezone: string; cases: PreviewCase[] } {
  const L = pol.ladder;
  const night = nextLocal(now, tz, (hm(pol.quietStart) + 30) % 1440);
  const day = nextLocal(now, tz, (hm(pol.quietEnd) + 180) % 1440); // three hours after quiet hours end
  const one = (key: PreviewCase["key"], at: number, it: PreviewItem): PreviewCase => ({ key, at: due(at, tz), steps: previewItem(pol, tz, at, it) });
  return { preview: true, timezone: tz, cases: [
    one("quiet_hours", night, { state: "assigned", dueAt: night + (L.secondNudgeH * H) / 2, lastActivityAt: null }),
    one("blocked", day, { state: "blocked", dueAt: day + 24 * H, lastActivityAt: day - (L.guardianBlockedH + 1) * H }),
    one("submitted", day, { state: "submitted", dueAt: day + 24 * H, lastActivityAt: day - H }),
    one("guardian_opted_out", day, { state: "assigned", dueAt: day - (L.guardianOverdueH + 1) * H, lastActivityAt: null, destinations: { guardian: 0 } }),
  ] };
}

const enqueueReminder = (env: Env, schoolId: string, correlationId: string, it: Item, rule: string, slot: string, to: Dest, quiet: number | null, tz: string) =>
  enqueue(env, {
    idemKey: `remind:${it.id}:${rule}:${slot}:${to.id}`, schoolId, correlationId, channel: to.channel, chatId: to.chatId, notBefore: quiet ?? undefined,
    payload: { kind: "text", text: message(rule, it, due(it.dueAt, tz)) },
  });

async function studentChat(env: Env, it: Item, schoolId: string): Promise<Dest[]> {
  const r = await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id FROM students s JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(env)}
    WHERE s.id = ? AND s.school_id = ?`).bind(it.studentId, schoolId).first<{ channel: string; id: string }>();
  return r ? [dest(r)] : [];
}

async function guardianChats(env: Env, it: Item, schoolId: string): Promise<Dest[]> {
  const r = await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id FROM student_guardians g JOIN channel_identities ci ON ${actsAs(env)} = g.guardian_id AND ci.school_id = g.school_id AND ${personal(env)}
    WHERE g.student_id = ? AND g.school_id = ? AND g.opted_in_at IS NOT NULL AND g.messages_paused_at IS NULL`).bind(it.studentId, schoolId).all<{ channel: string; id: string }>();
  return r.results.map(dest);
}

// Plain words. Guardians get no grades, no other names, no class chatter.
function message(rule: string, it: Item, when: string) {
  switch (rule) {
    case "first_nudge": return `Heads up: "${it.title}" is due ${when}. Tap /mywork when you start.`;
    case "second_nudge": return it.state === "revision_requested" ? `Your revision of "${it.title}" is due ${when}.` : `"${it.title}" is due ${when}. Stuck? Send /stuck and your teacher will know.`;
    case "overdue": return `"${it.title}" was due ${when}. Send it when you can, or /stuck if something is in the way.`;
    case "overdue_guardian": return `${it.studentName.split(" ")[0]} has not handed in "${it.title}" (${it.className}), due ${when}. Reply "Seen" so the teacher knows you've read this.`;
    case "blocked_guardian": return `${it.studentName.split(" ")[0]} is stuck on "${it.title}" (${it.className}) and is waiting for help from the teacher. The school has been told.`;
    default: return `"${it.title}" is due ${when}.`;
  }
}

// From 07:30 to 07:59 school time, once per teacher per day (idem key). Any tick in that window sends it, so a skipped
// cron tick does not lose the day's briefing; a briefing already queued today is skipped before any work.
export async function morningBriefing(env: Env, now = Date.now(), force = false, onlySchool?: string) {
  let sent = 0;
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools ${onlySchool ? "WHERE id = ?" : ""}`).bind(...(onlySchool ? [onlySchool] : [])).all<School>()).results;
  for (const s of schools) try {
    const c = localClock(now, s.timezone);
    if (!force && (c.minutes < 450 || c.minutes >= 480)) continue;
    const teachers = (await env.DB.prepare(`SELECT u.id, u.name, ci.channel, ci.channel_user_id AS cid FROM users u JOIN channel_identities ci ON ${actsAs(env)} = u.id AND ci.school_id = u.school_id AND ${personal(env)}
      WHERE u.school_id = ? AND u.role = 'teacher'`).bind(s.id).all<{ id: string; name: string; channel: string; cid: string }>()).results;
    for (const t of teachers) {
      if (await env.DB.prepare(`SELECT 1 AS x FROM outbox WHERE idem_key = ?`).bind(`brief:${t.id}:${c.date}`).first()) continue;
      const slots = (await env.DB.prepare(`SELECT ts.start, ts."end", r.name AS room, c.name AS class, ts.subject FROM timetable_slots ts JOIN rooms r ON r.id = ts.room_id
        LEFT JOIN classes c ON c.id = ts.class_id WHERE ts.teacher_id = ? AND ts.school_id = ? AND ts.weekday = ? ORDER BY ts.start`).bind(t.id, s.id, c.weekday)
        .all<{ start: string; end: string; room: string; class: string | null; subject: string | null }>()).results;
      const blocked = await env.DB.prepare(`SELECT count(*) AS n FROM work_items w JOIN assignments a ON a.id = w.assignment_id WHERE w.school_id = ? AND w.state = 'blocked'
        AND a.class_id IN (SELECT class_id FROM teacher_classes WHERE teacher_id = ?)`).bind(s.id, t.id).first<{ n: number }>();
      const approvals = await env.DB.prepare(`SELECT count(*) AS n FROM proposals WHERE school_id = ? AND requested_by = ? AND state IN ('pending', 'needs_clarification')`).bind(s.id, t.id).first<{ n: number }>();
      const cover = (await env.DB.prepare(`SELECT ts.start, r.name AS room FROM cover_requests cr JOIN timetable_slots ts ON ts.id = cr.slot_id JOIN rooms r ON r.id = ts.room_id
        WHERE cr.school_id = ? AND cr.cover_teacher_id = ? AND cr.date = ? AND cr.state = 'assigned'`).bind(s.id, t.id, c.date).all<{ start: string; room: string }>()).results;
      const lines = [
        `Good morning, ${t.name.split(" ")[0]}.`,
        slots.length ? `Today:\n${slots.map((x) => `- ${x.start}-${x.end} ${x.class ?? x.subject ?? "duty"} in ${x.room}`).join("\n")}` : "No periods on your timetable today.",
        cover.length ? `Cover: ${cover.map((x) => `${x.start} in ${x.room}`).join(", ")}` : "",
        blocked?.n ? `${blocked.n} student${blocked.n > 1 ? "s are" : " is"} stuck and waiting for you.` : "",
        approvals?.n ? `${approvals.n} item${approvals.n > 1 ? "s" : ""} waiting for your approval.` : "",
      ].filter(Boolean);
      const to = dest({ channel: t.channel, id: t.cid });
      await enqueue(env, { idemKey: `brief:${t.id}:${c.date}`, schoolId: s.id, correlationId: `brief:${c.date}`, channel: to.channel, chatId: to.chatId, payload: { kind: "text", text: lines.join("\n\n") } });
      sent++;
    }
  } catch (err) { console.error(JSON.stringify({ at: "reminders.briefing", schoolId: s.id, error: (err as Error)?.name })); }
  return { sent };
}

// Check-ins that went stale since the last run: tell the live map so avatars fall back to the timetable. The window
// starts where the last run ended (job_runs), so a skipped tick widens the next window instead of losing check-ins.
export async function expireCheckins(env: Env, now = Date.now()) {
  const last = await env.DB.prepare(`SELECT last_run_at AS at FROM job_runs WHERE name = 'expire_checkins'`).first<{ at: number }>();
  const from = Math.max(last?.at ?? now - 15 * 60_000, now - 24 * 3_600_000); // a long outage looks back one day at most
  const r = (await env.DB.prepare(`SELECT c.school_id AS schoolId, c.teacher_id AS teacherId, c.at, s.timezone FROM teacher_checkins c JOIN schools s ON s.id = c.school_id
    WHERE c.expires_at > ? AND c.expires_at <= ?`).bind(from, now).all<{ schoolId: string; teacherId: string; at: number; timezone: string }>()).results;
  const duty = new Map<string, [number, number]>();
  let sent = 0;
  for (const x of r) {
    if (!duty.has(x.schoolId)) duty.set(x.schoolId, await dutyHours(env, x.schoolId));
    const [start, end] = duty.get(x.schoolId)!;
    // A check-in made off duty was never shown; announcing that it went stale would reveal it (PLAN 5: duty hours only).
    const m = localClock(x.at, x.timezone).minutes;
    if (m < start || m >= end) continue;
    await env.SCHOOL_LIVE.get(env.SCHOOL_LIVE.idFromName(x.schoolId)).broadcast({ type: "tracker.stale", teacherId: x.teacherId }).catch(() => undefined);
    sent++;
  }
  await env.DB.prepare(`INSERT INTO job_runs (name, last_run_at) VALUES ('expire_checkins', ?) ON CONFLICT(name) DO UPDATE SET last_run_at = max(last_run_at, excluded.last_run_at)`).bind(now).run();
  return { expired: sent };
}

// The school's duty hours, by the same rule as the API (api/repo.ts dutyHours): the latest policy's duty_start and
// duty_end when both are valid HH:MM with start before end, else 07:30-15:30. SELECT * works with or without the columns.
async function dutyHours(env: Env, schoolId: string): Promise<[number, number]> {
  const p = await env.DB.prepare(`SELECT * FROM policies WHERE school_id = ? ORDER BY version DESC LIMIT 1`).bind(schoolId).first<{ duty_start?: string | null; duty_end?: string | null }>();
  const ok = (v?: string | null): v is string => !!v && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  return p && ok(p.duty_start) && ok(p.duty_end) && p.duty_start < p.duty_end ? [hm(p.duty_start), hm(p.duty_end)] : [hm("07:30"), hm("15:30")];
}

// ---------- staff review: what each student will get and why, approvals, preview and run ----------

const LABEL: Record<string, string> = {
  first_nudge: "first reminder", second_nudge: "second reminder", overdue: "overdue note",
  overdue_teacher: "overdue list to you", overdue_guardian: "message to the family", blocked_guardian: "message to the family",
};
const STUDENT_RULES = new Set(["first_nudge", "second_nudge", "overdue"]);

// The next rule the ladder will act on for this item, and when (now = on the next run). Rules already decided for
// this due date are skipped. Pure, so the Reminders tab and the sweep cannot disagree.
export function nextStep(state: WorkState, dueAt: number, lastActivityAt: number | null, now: number, l: Ladder, done: Set<string> = new Set()) {
  const ts = [now, dueAt - l.firstNudgeH * H, dueAt - l.secondNudgeH * H, dueAt, dueAt + l.guardianOverdueH * H, (lastActivityAt ?? now) + l.guardianBlockedH * H]
    .filter((t) => t >= now).sort((a, b) => a - b);
  for (const t of ts) {
    const d = decide(state, dueAt, lastActivityAt, t, l).find((x) => x.decision !== "skip_state" && !done.has(x.rule));
    if (d) return { rule: d.rule, at: t };
  }
  return null;
}

async function audit(env: Env, actor: Actor, correlationId: string, action: string, id: string | null, outcome: "ok" | "denied" | "skipped", detail: object) {
  await env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, 'user', ?, 'reminder', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), actor.schoolId, correlationId, actor.userId, action, id, outcome, JSON.stringify(detail), Date.now()).run();
}
async function guard(env: Env, actor: Actor, correlationId: string, action: Action, classId: string | undefined, id: string | null) {
  const d = can(actor, action, { schoolId: actor.schoolId, classId });
  if (d.allow) return;
  await audit(env, actor, correlationId, action, id, "denied", { reason: d.reason, classId });
  throw new ForbiddenError(d.reason);
}

export type ReminderBucket = "due" | "approval" | "quiet" | "help" | "submitted" | "failed";
export type ReminderRow = {
  workItemId: string; studentId: string; studentName: string; state: WorkState; bucket: ReminderBucket;
  reason: string; nextAt: string | null; decisionId?: string; preview?: string; doubtId?: string | null;
};

// Academic work -> Assignment -> Reminders: one row per student with the reason beside it.
export async function assignmentReminders(env: Env, actor: Actor, assignmentId: string, correlationId: string, now = Date.now()): Promise<{ policyVersion: number; rows: ReminderRow[] }> {
  const a = await env.DB.prepare(`SELECT a.id, a.title, a.due_at AS dueAt, a.class_id AS classId, c.name AS className, sc.timezone FROM assignments a
    JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id JOIN schools sc ON sc.id = a.school_id WHERE a.id = ? AND a.school_id = ?`)
    .bind(assignmentId, actor.schoolId).first<{ id: string; title: string; dueAt: number; classId: string; className: string; timezone: string }>();
  if (!a) throw new NotFoundError("assignment");
  await guard(env, actor, correlationId, "progress.view", a.classId, assignmentId);
  const pol = await policyFor(env, actor.schoolId);
  const slot = new Date(a.dueAt).toISOString();
  const items = (await env.DB.prepare(`SELECT w.id, w.student_id AS studentId, w.state, w.last_activity_at AS lastActivityAt, w.blocked_doubt_id AS doubtId, st.name AS studentName
    FROM work_items w JOIN students st ON st.id = w.student_id AND st.school_id = w.school_id WHERE w.assignment_id = ? AND w.school_id = ? ORDER BY st.name`)
    .bind(a.id, actor.schoolId).all<{ id: string; studentId: string; state: WorkState; lastActivityAt: number | null; doubtId: string | null; studentName: string }>()).results;
  const decided = (await env.DB.prepare(`SELECT rd.id, rd.work_item_id AS wi, rd.rule, rd.decision, o.status, o.not_before AS notBefore FROM reminder_decisions rd
    LEFT JOIN outbox o ON o.id = rd.outbox_id WHERE rd.school_id = ? AND rd.slot = ? AND rd.work_item_id IN (SELECT id FROM work_items WHERE assignment_id = ? AND school_id = ?) ORDER BY rd.at`)
    .bind(actor.schoolId, slot, a.id, actor.schoolId).all<{ id: string; wi: string; rule: string; decision: string; status: string | null; notBefore: number | null }>()).results;
  const when = (ms: number) => due(ms, a.timezone);
  const rows = items.map((w): ReminderRow => {
    const base = { workItemId: w.id, studentId: w.studentId, studentName: w.studentName, state: w.state, nextAt: null };
    const mine = decided.filter((d) => d.wi === w.id);
    const pending = mine.find((d) => d.decision === "pending_approval");
    if (w.state === "submitted" || w.state === "completed") return { ...base, bucket: "submitted", reason: "Handed in. No more reminders." };
    if (pending) {
      const it = { ...w, assignmentId: a.id, title: a.title, dueAt: a.dueAt, classId: a.classId, className: a.className, teacherId: "" };
      return { ...base, bucket: "approval", decisionId: pending.id, preview: message(pending.rule, it, when(a.dueAt)), reason: "A message to the family is waiting for your approval. Nothing goes out until you approve it." };
    }
    if (w.state === "blocked") return { ...base, bucket: "help", doubtId: w.doubtId, reason: "Stuck and waiting for help. Reminders are paused until the doubt is answered." };
    const unlinked = mine.find((d) => d.decision === "skip_optout" && STUDENT_RULES.has(d.rule));
    const failed = mine.find((d) => d.status === "failed" || d.status === "dead");
    if (failed) return { ...base, bucket: "failed", reason: "Telegram refused the last message. It is listed under failed deliveries in Operations." };
    if (unlinked) return { ...base, bucket: "failed", reason: "Not linked on Telegram, so nothing was sent. Share the class join code with them." };
    const held = mine.find((d) => d.status === "pending" && (d.notBefore ?? 0) > now);
    if (held) return { ...base, bucket: "quiet", nextAt: new Date(held.notBefore!).toISOString(), reason: `Held for quiet hours until ${when(held.notBefore!)}.` };
    const nx = nextStep(w.state, a.dueAt, w.lastActivityAt, now, pol.ladder, new Set(mine.map((d) => d.rule)));
    return { ...base, bucket: "due", nextAt: nx ? new Date(nx.at).toISOString() : null,
      reason: nx ? `Next: ${LABEL[nx.rule] ?? nx.rule}${nx.at <= now ? " on the next run" : ` at ${when(nx.at)}`}.` : "Nothing more is scheduled." };
  });
  return { policyVersion: pol.version, rows };
}

// Approve or skip a family message waiting for approval. On approval the message is rebuilt from the records as they
// are now and goes out only if its reason still holds and the family still consents; otherwise it is suppressed and
// recorded. Two taps or two staff at once: the enqueue is idempotent and only one decision update wins.
export async function decideReminder(env: Env, actor: Actor, decisionId: string, choice: "approve" | "skip", correlationId: string, now = Date.now()): Promise<{ decision: string }> {
  const r = await env.DB.prepare(`SELECT rd.rule, rd.slot, rd.decision, w.id, w.student_id AS studentId, w.state, w.last_activity_at AS lastActivityAt,
      a.id AS assignmentId, a.title, a.due_at AS dueAt, a.state AS assignmentState, a.class_id AS classId, c.name AS className, a.created_by AS teacherId, st.name AS studentName, sc.timezone
    FROM reminder_decisions rd JOIN work_items w ON w.id = rd.work_item_id AND w.school_id = rd.school_id
    JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id
    JOIN students st ON st.id = w.student_id AND st.school_id = w.school_id JOIN schools sc ON sc.id = rd.school_id
    WHERE rd.id = ? AND rd.school_id = ?`).bind(decisionId, actor.schoolId)
    .first<Item & { rule: string; slot: string; decision: string; assignmentState: string; timezone: string }>();
  if (!r) throw new NotFoundError("reminder");
  await guard(env, actor, correlationId, "assignment.approve", r.classId, decisionId);
  if (r.decision !== "pending_approval") return { decision: r.decision }; // already decided
  const chain = await assignmentChain(env, actor.schoolId, r.assignmentId);
  let decision = "skip_staff";
  let outboxId: string | null = null;
  if (choice === "approve") {
    const pol = await policyFor(env, actor.schoolId);
    const still = r.assignmentState === "published" && r.slot === new Date(r.dueAt).toISOString()
      && decide(r.state, r.dueAt, r.lastActivityAt, now, pol.ladder).some((d) => d.rule === r.rule);
    const to = still && pol.ladder.guardian ? await guardianChats(env, r, actor.schoolId) : [];
    if (!to.length) decision = "suppressed";
    else {
      const quiet = quietUntil(now, r.timezone, pol.quietStart, pol.quietEnd);
      for (const chatId of to) outboxId = await enqueueReminder(env, actor.schoolId, chain, r, r.rule, r.slot, chatId, quiet, r.timezone);
      decision = "send";
    }
  }
  const res = await env.DB.prepare(`UPDATE reminder_decisions SET decision = ?, outbox_id = ? WHERE id = ? AND decision = 'pending_approval'`).bind(decision, outboxId, decisionId).run();
  if (!res.meta.changes) {
    const cur = await env.DB.prepare(`SELECT decision FROM reminder_decisions WHERE id = ?`).bind(decisionId).first<{ decision: string }>();
    return { decision: cur?.decision ?? decision };
  }
  await audit(env, actor, chain, `reminder.${choice}`, decisionId, decision === "send" ? "ok" : "skipped", { rule: r.rule, result: decision });
  return { decision };
}

// Operations -> Preview run / Run now. Admins cover the school; teachers and coordinators only their own classes.
// Coordinators may preview but not send. A preview writes and sends nothing.
export async function staffRun(env: Env, actor: Actor, dryRun: boolean, correlationId: string, now = Date.now()): Promise<SweepResult> {
  if (!["admin", "teacher", "coordinator"].includes(actor.role) || (!dryRun && actor.role === "coordinator")) {
    await audit(env, actor, correlationId, dryRun ? "reminder.preview" : "reminder.run", null, "denied", { reason: "role_lacks_action" });
    throw new ForbiddenError("role_lacks_action");
  }
  const out = await reminderSweep(env, now, actor.schoolId, { dryRun, classIds: actor.role === "admin" ? undefined : actor.classIds ?? [] });
  if (!dryRun) await audit(env, actor, correlationId, "reminder.run", null, "ok", { decisions: out.decisions, queued: out.sent });
  return out;
}
