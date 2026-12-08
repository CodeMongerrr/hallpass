// Cron every 15 min (and /ops/run for the demo): reminder sweep, 07:30 teacher briefing, stale check-ins.
// Every reminder decision is a reminder_decisions row, skips included, unique per (work item, rule, slot),
// so a rerun or a double click cannot send twice and "why didn't she get a reminder?" has an answer.
import type { WorkState } from "@hallpass/core";
import { enqueue } from "../channels/outbox";
import { actsAs } from "../channels/persona";
import type { ReminderSettings } from "../api/types";

const H = 3_600_000;

// Every step is a policy field (policies.ladder); these are the defaults when a school has none.
export type Ladder = { firstNudgeH: number; secondNudgeH: number; guardianOverdueH: number; guardianBlockedH: number; guardian: boolean };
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
  const hours = (key: Exclude<keyof Ladder, "guardian">) => {
    const value = row[key];
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 720 ? value : DEFAULT_LADDER[key];
  };
  return { quietStart, quietEnd, telegramReminders: row.telegramReminders !== false,
    ladder: {
      firstNudgeH: hours("firstNudgeH"), secondNudgeH: hours("secondNudgeH"),
      guardianOverdueH: hours("guardianOverdueH"), guardianBlockedH: hours("guardianBlockedH"), guardian: row.guardian !== false,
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

async function telegramChat(env: Env, userId: string, schoolId: string) {
  const r = await env.DB.prepare(`SELECT channel_user_id AS id FROM channel_identities ci WHERE channel = 'telegram' AND ${actsAs(env)} = ? AND school_id = ?`).bind(userId, schoolId).first<{ id: string }>();
  return r?.id ?? null; // a private chat id equals the Telegram user id
}

const due = (ms: number, tz: string) => new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(ms));

export type SweepResult = { decisions: number; sent: number; skipped: number };

export async function reminderSweep(env: Env, now = Date.now(), onlySchool?: string): Promise<SweepResult> {
  const out: SweepResult = { decisions: 0, sent: 0, skipped: 0 };
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools ${onlySchool ? "WHERE id = ?" : ""}`).bind(...(onlySchool ? [onlySchool] : [])).all<School>()).results;
  const correlationId = `sweep:${new Date(now).toISOString()}`;
  for (const s of schools) {
    // One school's bad timezone or policy must not stop reminders for the others.
    try { await sweepSchool(env, s, now, correlationId, out); }
    catch (err) { console.error(JSON.stringify({ at: "reminders.sweep", schoolId: s.id, error: (err as Error)?.name, message: String((err as Error)?.message).slice(0, 200) })); }
  }
  return out;
}

async function sweepSchool(env: Env, s: School, now: number, correlationId: string, out: SweepResult) {
  {
    const pol = await policyFor(env, s.id);
    if (!pol.telegramReminders) return;
    const quiet = quietUntil(now, s.timezone, pol.quietStart, pol.quietEnd);
    const items = (await env.DB.prepare(
      `SELECT w.id, w.student_id AS studentId, w.state, w.last_activity_at AS lastActivityAt, a.id AS assignmentId, a.title, a.due_at AS dueAt,
              a.class_id AS classId, c.name AS className, a.created_by AS teacherId, st.name AS studentName
       FROM work_items w JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
       JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id JOIN students st ON st.id = w.student_id AND st.school_id = w.school_id
       WHERE w.school_id = ? AND a.state = 'published' AND (a.due_at BETWEEN ? AND ? OR w.state = 'blocked')`,
    ).bind(s.id, now - 14 * 24 * H, now + pol.ladder.firstNudgeH * H).all<Item>()).results;

    const teacherDigest = new Map<string, { it: Item; rule: string; slot: string }[]>(); // assignment -> overdue students
    for (const it of items) {
      const slot = new Date(it.dueAt).toISOString(); // a new due date re-arms the ladder
      for (const d of decide(it.state, it.dueAt, it.lastActivityAt, now, pol.ladder)) {
        const seen = await env.DB.prepare(`SELECT 1 FROM reminder_decisions WHERE work_item_id = ? AND rule = ? AND slot = ?`).bind(it.id, d.rule, slot).first();
        if (seen) continue;
        let decision: string = d.decision;
        let outboxId: string | null = null;
        if (d.audience === "teacher") {
          // Recorded after the digest is queued (below), so the row says what really happened.
          (teacherDigest.get(it.assignmentId) ?? teacherDigest.set(it.assignmentId, []).get(it.assignmentId)!).push({ it, rule: d.rule, slot });
          continue;
        } else if (d.audience) {
          const to = d.audience === "student" ? await studentChat(env, it, s.id) : pol.ladder.guardian ? await guardianChats(env, it, s.id) : [];
          if (!to.length) decision = "skip_optout"; // guardian not opted in, or nobody linked on Telegram
          for (const chatId of to) {
            outboxId = await enqueue(env, {
              idemKey: `remind:${it.id}:${d.rule}:${slot}:${chatId}`, schoolId: s.id, correlationId, chatId, notBefore: quiet ?? undefined,
              payload: { kind: "text", text: message(d.rule, it, due(it.dueAt, s.timezone)) },
            });
          }
        }
        // Insert-or-ignore: two sweeps racing both enqueue the same idem key (one send) and one row wins here.
        await env.DB.prepare(`INSERT INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, outbox_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
          .bind(crypto.randomUUID(), s.id, it.id, d.rule, slot, decision, pol.version, outboxId, now).run();
        out.decisions++;
        if (outboxId) out.sent++; else out.skipped++;
      }
    }
    for (const [assignmentId, list] of teacherDigest) {
      const first = list[0]!.it;
      const chatId = await telegramChat(env, first.teacherId, s.id);
      const names = list.map(({ it }) => `- ${it.studentName}${it.state === "revision_requested" ? " (revision)" : ""}`).join("\n");
      const outboxId = chatId ? await enqueue(env, {
        idemKey: `digest:${assignmentId}:${list.map((x) => x.it.id).sort().join(",")}`, schoolId: s.id, correlationId, chatId, notBefore: quiet ?? undefined,
        payload: { kind: "text", text: `${first.className} · ${first.title} is overdue for ${list.length}:\n${names}` },
      }) : null;
      for (const x of list) {
        await env.DB.prepare(`INSERT INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, outbox_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
          .bind(crypto.randomUUID(), s.id, x.it.id, x.rule, x.slot, outboxId ? "send" : "skip_optout", pol.version, outboxId, now).run();
        out.decisions++;
        if (outboxId) out.sent++; else out.skipped++;
      }
    }
  }
}

async function studentChat(env: Env, it: Item, schoolId: string) {
  const r = await env.DB.prepare(`SELECT ci.channel_user_id AS id FROM students s JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.channel = 'telegram' AND ci.school_id = s.school_id
    WHERE s.id = ? AND s.school_id = ?`).bind(it.studentId, schoolId).first<{ id: string }>();
  return r ? [r.id] : [];
}

async function guardianChats(env: Env, it: Item, schoolId: string) {
  const r = await env.DB.prepare(`SELECT ci.channel_user_id AS id FROM student_guardians g JOIN channel_identities ci ON ${actsAs(env)} = g.guardian_id AND ci.channel = 'telegram' AND ci.school_id = g.school_id
    WHERE g.student_id = ? AND g.school_id = ? AND g.opted_in_at IS NOT NULL`).bind(it.studentId, schoolId).all<{ id: string }>();
  return r.results.map((x) => x.id);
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
    const teachers = (await env.DB.prepare(`SELECT u.id, u.name, ci.channel_user_id AS chatId FROM users u JOIN channel_identities ci ON ${actsAs(env)} = u.id AND ci.channel = 'telegram'
      WHERE u.school_id = ? AND u.role = 'teacher'`).bind(s.id).all<{ id: string; name: string; chatId: string }>()).results;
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
      await enqueue(env, { idemKey: `brief:${t.id}:${c.date}`, schoolId: s.id, correlationId: `brief:${c.date}`, chatId: t.chatId, payload: { kind: "text", text: lines.join("\n\n") } });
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
