// Today at school (#86): one short daily briefing for each teacher and coordinator, composed from what they can see
// right now (their classes, or their grades' classes). It leads with what changed since their last briefing, links
// each item to the page where it is done, and groups the routine. Nothing is sent when nothing needs attention.
// The same composition is served on the web (GET /api/briefing), so chat and web never disagree.
// No names of students and no submission contents: counts and titles only.
import type { Actor } from "@hallpass/core";
import { db as makeDb } from "@hallpass/db";
import { loadActor } from "../api/repo";
import { enqueue } from "../channels/outbox";
import { actsAs, dest, personal } from "../channels/persona";
import { localClock, policyFor, quietUntil } from "./reminders";

export type BriefingItem = { text: string; href?: string };
export type BriefingSection = { key: string; title: string; items: BriefingItem[] };
export type Briefing = { date: string; role: Actor["role"]; changes: BriefingItem[]; sections: BriefingSection[]; empty: boolean };
export const BRIEFING_DEFAULT_AT = "07:30";
const WINDOW_MIN = 30; // sent only in the half hour after its time: a late tick never sends yesterday's news
const H = 3_600_000;
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h! * 60 + (m ?? 0); };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function composeBriefing(env: Env, a: Actor, now = Date.now()): Promise<Briefing> {
  const s = await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(a.schoolId).first<{ timezone: string }>();
  const c = localClock(now, s?.timezone ?? "UTC");
  const yesterday = localClock(now - 24 * H, s?.timezone ?? "UTC").date;
  const classes = JSON.stringify(a.classIds ?? []);
  // Changes are counted from the last briefing this person was sent, or the last day.
  const last = await env.DB.prepare(`SELECT max(created_at) AS t FROM outbox WHERE school_id = ? AND idem_key LIKE ?`).bind(a.schoolId, `brief:${a.userId}:%`).first<{ t: number | null }>();
  const since = last?.t && now - last.t < 3 * 24 * H ? last.t : now - 24 * H;
  const q = async <T>(sql: string, ...p: unknown[]) => (await env.DB.prepare(sql).bind(...p).all<T>()).results;
  const n = async (sql: string, ...p: unknown[]) => (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())?.n ?? 0;
  const inMine = "IN (SELECT value FROM json_each(?))";
  const changes: BriefingItem[] = [], sections: BriefingSection[] = [];

  if (a.role === "teacher") {
    const slots = await q<{ id: string; start: string; end: string; room: string; class: string | null; subject: string | null; moved: string | null }>(
      `SELECT ts.id, ts.start, ts."end", r.name AS room, cl.name AS class, ts.subject, r2.name AS moved FROM timetable_slots ts JOIN rooms r ON r.id = ts.room_id
       LEFT JOIN classes cl ON cl.id = ts.class_id LEFT JOIN room_changes rc ON rc.slot_id = ts.id AND rc.date = ? LEFT JOIN rooms r2 ON r2.id = rc.room_id
       WHERE ts.teacher_id = ? AND ts.school_id = ? AND ts.weekday = ? ORDER BY ts.start`, c.date, a.userId, a.schoolId, c.weekday);
    const cover = await q<{ start: string; room: string; class: string | null; accepted: number | null }>(
      `SELECT ts.start, r.name AS room, cl.name AS class, cr.accepted_at AS accepted FROM cover_requests cr JOIN timetable_slots ts ON ts.id = cr.slot_id
       JOIN rooms r ON r.id = ts.room_id LEFT JOIN classes cl ON cl.id = ts.class_id
       WHERE cr.school_id = ? AND cr.cover_teacher_id = ? AND cr.date = ? AND cr.state IN ('proposed', 'assigned') ORDER BY ts.start`, a.schoolId, a.userId, c.date);
    for (const x of cover) changes.push({ text: `Cover at ${x.start}: ${x.class ?? "a class"} in ${x.room}${x.accepted ? "" : " (waiting for your yes)"}`, href: "/teacher" });
    for (const x of slots.filter((x) => x.moved)) changes.push({ text: `Room change: ${x.start} ${x.class ?? x.subject ?? ""} is in ${x.moved} today`, href: "/teacher" });
    const newDoubts = await n(`SELECT count(*) AS n FROM doubts WHERE school_id = ? AND class_id ${inMine} AND created_at > ?`, a.schoolId, classes, since);
    const newWork = await n(`SELECT count(*) AS n FROM submissions s JOIN work_items w ON w.id = s.work_item_id JOIN assignments x ON x.id = w.assignment_id
      WHERE s.school_id = ? AND x.class_id ${inMine} AND s.created_at > ?`, a.schoolId, classes, since);
    if (newDoubts) changes.push({ text: `${plural(newDoubts, "new doubt")} since your last briefing`, href: "/teacher/inbox" });
    if (newWork) changes.push({ text: `${plural(newWork, "new hand-in")} since your last briefing`, href: "/teacher/work" });

    if (slots.length) sections.push({ key: "today", title: "Today", items: slots.map((x) => ({ text: `${x.start}-${x.end} ${x.class ?? x.subject ?? "duty"} in ${x.moved ?? x.room}` })) });
    const toMark = await q<{ id: string; title: string; n: number }>(`SELECT x.id, x.title, count(*) AS n FROM work_items w JOIN assignments x ON x.id = w.assignment_id
      WHERE w.school_id = ? AND w.state = 'submitted' AND x.state = 'published' AND x.class_id ${inMine} GROUP BY x.id ORDER BY n DESC LIMIT 5`, a.schoolId, classes);
    if (toMark.length) sections.push({ key: "feedback", title: "Waiting for your feedback", items: toMark.map((x) => ({ text: `${x.title}: ${plural(x.n, "hand-in")}`, href: `/teacher/work/${x.id}` })) });
    const help = await n(`SELECT count(*) AS n FROM doubts WHERE school_id = ? AND class_id ${inMine} AND state IN ('open', 'acknowledged')`, a.schoolId, classes);
    const stuck = await n(`SELECT count(*) AS n FROM work_items w JOIN assignments x ON x.id = w.assignment_id WHERE w.school_id = ? AND w.state = 'blocked' AND x.class_id ${inMine}`, a.schoolId, classes);
    if (help || stuck) sections.push({ key: "help", title: "Asking for help", items: [{ text: [help ? plural(help, "open doubt") : "", stuck ? `${plural(stuck, "student")} stuck` : ""].filter(Boolean).join(", "), href: "/teacher/inbox" }] });
    const drafts = await n(`SELECT count(*) AS n FROM briefs WHERE school_id = ? AND author_id = ? AND state IN ('needs_input', 'ready')`, a.schoolId, a.userId);
    const family = await q<{ id: string; title: string; n: number }>(`SELECT x.id, x.title, count(*) AS n FROM reminder_decisions rd JOIN work_items w ON w.id = rd.work_item_id
      JOIN assignments x ON x.id = w.assignment_id WHERE rd.school_id = ? AND rd.decision = 'pending_approval' AND x.class_id ${inMine} GROUP BY x.id LIMIT 5`, a.schoolId, classes);
    const approvals: BriefingItem[] = [
      ...(drafts ? [{ text: `${plural(drafts, "assignment draft")} to finish`, href: "/teacher/work/briefs" }] : []),
      ...family.map((x) => ({ text: `${x.title}: ${plural(x.n, "family message")} waiting for approval`, href: `/teacher/work/${x.id}/reminders` })),
    ];
    if (approvals.length) sections.push({ key: "approvals", title: "Waiting for your approval", items: approvals });
  } else if (a.role === "coordinator" || a.role === "admin") {
    const scope = a.role === "admin" ? "" : ` AND cl.id ${inMine}`;
    const bind = a.role === "admin" ? [] : [classes];
    const uncovered = await q<{ start: string; class: string | null }>(`SELECT ts.start, cl.name AS class FROM cover_requests cr JOIN timetable_slots ts ON ts.id = cr.slot_id
      LEFT JOIN classes cl ON cl.id = ts.class_id WHERE cr.school_id = ? AND cr.date = ? AND cr.state IN ('open', 'declined')${scope} ORDER BY ts.start`, a.schoolId, c.date, ...bind);
    if (uncovered.length) changes.push({ text: `${plural(uncovered.length, "lesson")} not covered today: ${uncovered.slice(0, 4).map((x) => `${x.start} ${x.class ?? ""}`.trim()).join(", ")}`, href: "/coordinator/teachers" });
    // Roll call: classes that had lessons yesterday and no attendance marked for that day.
    const missing = await q<{ name: string }>(`SELECT DISTINCT cl.name FROM timetable_slots ts JOIN classes cl ON cl.id = ts.class_id
      WHERE ts.school_id = ? AND ts.weekday = ?${scope} AND NOT EXISTS (SELECT 1 FROM attendance at WHERE at.school_id = ts.school_id AND at.class_id = cl.id AND at.date = ? AND at.subject_kind = 'student')
      ORDER BY cl.name LIMIT 10`, a.schoolId, localClock(now - 24 * H, s?.timezone ?? "UTC").weekday, ...bind, yesterday);
    if (missing.length) sections.push({ key: "rollcall", title: "Roll call not taken yesterday", items: [{ text: missing.map((x) => x.name).join(", "), href: "/coordinator/classes" }] });
    const stuckLong = await n(`SELECT count(*) AS n FROM work_items w JOIN assignments x ON x.id = w.assignment_id JOIN classes cl ON cl.id = x.class_id
      WHERE w.school_id = ? AND w.state = 'blocked' AND w.last_activity_at < ?${scope}`, a.schoolId, now - 24 * H, ...bind);
    const family = await n(`SELECT count(*) AS n FROM reminder_decisions rd JOIN work_items w ON w.id = rd.work_item_id JOIN assignments x ON x.id = w.assignment_id
      JOIN classes cl ON cl.id = x.class_id WHERE rd.school_id = ? AND rd.decision = 'pending_approval'${scope}`, a.schoolId, ...bind);
    const esc: BriefingItem[] = [
      ...(stuckLong ? [{ text: `${plural(stuckLong, "student")} stuck for over a day`, href: a.role === "admin" ? "/admin/academics" : "/coordinator/classes" }] : []),
      ...(family ? [{ text: `${plural(family, "family message")} waiting for a teacher's approval`, href: a.role === "admin" ? "/admin/academics" : "/coordinator/classes" }] : []),
    ];
    if (esc.length) sections.push({ key: "escalations", title: "Needs following up", items: esc });
  }
  return { date: c.date, role: a.role, changes, sections, empty: !changes.length && !sections.some((x) => x.key !== "today") };
}

// The chat message: changes first, then each section, then a link to the same briefing on the web.
export function briefingText(b: Briefing, name: string, web?: string) {
  const link = (i: BriefingItem) => (i.href && web ? `${i.text}: ${web}${i.href}` : i.text);
  return [
    `Good morning, ${name.split(" ")[0]}. Today at school:`,
    b.changes.length ? `New since your last briefing:\n${b.changes.map((i) => `- ${link(i)}`).join("\n")}` : "",
    ...b.sections.map((s) => `${s.title}:\n${s.items.map((i) => `- ${s.key === "today" ? i.text : link(i)}`).join("\n")}`),
    `${web ? `The same on the web: ${web}/briefing\n` : ""}Turn this off or change its time with /briefing.`,
  ].filter(Boolean).join("\n\n");
}

// Ticker, every quarter hour: staff whose briefing time has come in the last half hour, once per school date, on
// their own account. A staff member with nothing that needs them gets no message. Weekends and days off follow the
// timetable: no lessons and nothing pending means no message.
export async function briefings(env: Env, now = Date.now(), force = false, onlySchool?: string) {
  let sent = 0;
  const db = makeDb(env.DB);
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools ${onlySchool ? "WHERE id = ?" : ""}`).bind(...(onlySchool ? [onlySchool] : [])).all<{ id: string; timezone: string }>()).results;
  for (const s of schools) try {
    const c = localClock(now, s.timezone);
    const pol = await policyFor(env, s.id);
    const staff = (await env.DB.prepare(`SELECT u.id, u.name, ci.channel, ci.channel_user_id AS cid, coalesce(p.briefing, 1) AS on_, coalesce(p.briefing_at, ?) AS at
      FROM users u JOIN channel_identities ci ON ${actsAs(env)} = u.id AND ci.school_id = u.school_id AND ${personal(env)}
      LEFT JOIN staff_prefs p ON p.user_id = u.id AND p.school_id = u.school_id
      WHERE u.school_id = ? AND u.role IN ('teacher', 'coordinator')`).bind(BRIEFING_DEFAULT_AT, s.id).all<{ id: string; name: string; channel: string; cid: string; on_: number; at: string }>()).results;
    for (const t of staff) {
      if (!t.on_) continue;
      const due = hm(t.at);
      if (!force && (c.minutes < due || c.minutes >= due + WINDOW_MIN)) continue;
      if (!force && quietUntil(now, s.timezone, pol.quietStart, pol.quietEnd)) continue; // never wakes anyone
      const key = `brief:${t.id}:${c.date}`;
      if (await env.DB.prepare(`SELECT 1 AS x FROM outbox WHERE idem_key = ?`).bind(key).first()) continue;
      const actor = await loadActor(db, t.id); // scope as it is now: a teacher moved off a class stops hearing about it
      if (!actor || actor.schoolId !== s.id) continue;
      const b = await composeBriefing(env, actor, now);
      if (b.empty && !b.sections.length) continue;
      const to = dest({ channel: t.channel, id: t.cid });
      await enqueue(env, { idemKey: key, schoolId: s.id, correlationId: `brief:${c.date}`, channel: to.channel, chatId: to.chatId,
        payload: { kind: "text", text: briefingText(b, t.name, (env as { APP_URL?: string }).APP_URL) } });
      sent++;
    }
  } catch (err) { console.error(JSON.stringify({ at: "briefings", schoolId: s.id, error: (err as Error)?.name })); }
  return { sent };
}

// /briefing in chat and the web settings: on, off, or a time (on the quarter hour, outside the school's quiet hours).
export async function setBriefing(env: Env, a: Actor, r: { on?: boolean; at?: string }) {
  if (a.role !== "teacher" && a.role !== "coordinator" && a.role !== "admin") return { ok: false as const, reason: "Briefings are for staff." };
  if (r.at !== undefined) {
    if (!/^([01]\d|2[0-3]):(00|15|30|45)$/.test(r.at)) return { ok: false as const, reason: "Choose a time on the quarter hour, like 07:30." };
    const s = await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(a.schoolId).first<{ timezone: string }>();
    const pol = await policyFor(env, a.schoolId);
    const [qs, qe, m] = [hm(pol.quietStart), hm(pol.quietEnd), hm(r.at)];
    if (qs <= qe ? m >= qs && m < qe : m >= qs || m < qe) return { ok: false as const, reason: `${r.at} is in the school's quiet hours (${pol.quietStart}-${pol.quietEnd}).` };
    void s;
  }
  const cur = await env.DB.prepare(`SELECT briefing, briefing_at AS at FROM staff_prefs WHERE user_id = ?`).bind(a.userId).first<{ briefing: number; at: string }>();
  const on = r.on ?? (cur ? !!cur.briefing : true), at = r.at ?? cur?.at ?? BRIEFING_DEFAULT_AT;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO staff_prefs (user_id, school_id, briefing, briefing_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET briefing = excluded.briefing, briefing_at = excluded.briefing_at, updated_at = excluded.updated_at`).bind(a.userId, a.schoolId, on ? 1 : 0, at, Date.now()),
    env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
      VALUES (?, ?, ?, ?, 'user', 'briefing.settings', 'user', ?, 'ok', ?, ?)`).bind(crypto.randomUUID(), a.schoolId, `briefing:${a.userId}`, a.userId, a.userId, JSON.stringify({ on, at }), Date.now()),
  ]);
  return { ok: true as const, on, at };
}

// /briefing in chat: today's briefing now, and its settings as buttons (the same as the web page's).
type Btn = { id: string; label: string };
export async function briefingMenu(env: Env, a: Actor, now = Date.now()): Promise<{ text: string; buttons: Btn[][] }> {
  if (a.role !== "teacher" && a.role !== "coordinator" && a.role !== "admin") return { text: "Briefings are for staff. Send /mywork for your work.", buttons: [] };
  const b = await composeBriefing(env, a, now);
  const p = await env.DB.prepare(`SELECT briefing, briefing_at AS at FROM staff_prefs WHERE user_id = ?`).bind(a.userId).first<{ briefing: number; at: string }>();
  const on = p ? !!p.briefing : true, at = p?.at ?? BRIEFING_DEFAULT_AT;
  const name = (await env.DB.prepare(`SELECT name FROM users WHERE id = ?`).bind(a.userId).first<{ name: string }>())?.name ?? "";
  const body = b.empty && !b.sections.length ? "Nothing needs you today." : briefingText(b, name, (env as { APP_URL?: string }).APP_URL).split("\n\n").slice(1, -1).join("\n\n");
  return {
    text: `${body}\n\nDaily briefing: ${on ? `on, at ${at}` : "off"}. It only comes on days something needs you.`,
    buttons: [
      [on ? { id: "p:brf:off:x", label: "Turn off daily briefing" } : { id: "p:brf:on:x", label: "Turn on daily briefing" }],
      ["07:00", "07:30", "08:00"].filter((t) => t !== at).map((t) => ({ id: `p:brf:at:${t.replace(":", "")}`, label: `At ${t}` })),
    ],
  };
}

export async function onBriefingButton(env: Env, a: Actor, choice: string) {
  const m = /^(on|off|at):(x|\d{4})$/.exec(choice);
  if (!m) return "That button is out of date. Send /briefing again.";
  const r = await setBriefing(env, a, m[1] === "at" ? { at: `${m[2]!.slice(0, 2)}:${m[2]!.slice(2)}`, on: true } : { on: m[1] === "on" });
  if (!r.ok) return r.reason;
  return r.on ? `Daily briefing on, at ${r.at} school time, on days something needs you. Send /briefing to change it.` : "Daily briefing off. Urgent things still reach you. Send /briefing to turn it back on.";
}
