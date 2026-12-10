// Weekly family digest (#79). For each guardian and each child they may see, once a week (Sunday 18:00 school time):
// a card for the web Updates page, and, if they get chat messages about that child and their cadence is weekly, a copy
// on their chosen chat account. Built only from what a family may see: the child's published work, its titles,
// subjects, due dates and status. No submissions, no teacher feedback, no doubts, no marks, no other child's data.
// The wording rules (#32/#99) live in @hallpass/ai's parentDigest, which grounds and checks every claim and falls
// back to a plain template. Consent and pauses are read again right before the chat copy is queued.
import { ForbiddenError, NotFoundError, ValidationError, type Actor } from "@hallpass/core";
import { createHarness, d1RunSink, digestFacts, digestSpendToday, DIGEST_LANGUAGES, type DigestInput, type Harness } from "@hallpass/ai";
import { db as makeDb } from "@hallpass/db";
import { enqueue } from "../channels/outbox";
import { actsAs, dest, personal } from "../channels/persona";
import { localClock } from "./reminders";

const DAY = 86_400_000;
const SUNDAY_EVENING = 18 * 60, WINDOW_MIN = 30;
export const digestButton = (cardId: string) => `p:dig:seen:${cardId}`;

export type DigestCard = { text: string; language: string; source: "model" | "template"; note: string | null; todo: string[] };

// One digest for one child, in the guardian's language where it can be written. Never throws on a model problem:
// the plain template is the fallback, and the card says so.
export async function composeDigest(env: Env, h: Harness, g: { locale: string; schoolId: string }, child: { id: string; name: string; classId: string }, now: number, tz: string): Promise<DigestCard> {
  const rows = (await env.DB.prepare(`SELECT a.title, a.subject, a.due_at AS dueAt, w.state FROM work_items w JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
    WHERE w.student_id = ? AND w.school_id = ? AND a.state = 'published' AND (a.due_at BETWEEN ? AND ? OR (w.state <> 'completed' AND a.due_at < ?)) ORDER BY a.due_at LIMIT 30`)
    .bind(child.id, g.schoolId, now - 7 * DAY, now + 14 * DAY, now).all<{ title: string; subject: string | null; dueAt: number; state: DigestInput["items"][number]["state"] }>()).results;
  const classmates = (await env.DB.prepare(`SELECT name FROM students WHERE school_id = ? AND class_id = ? AND id <> ?`).bind(g.schoolId, child.classId, child.id).all<{ name: string }>()).results.map((x) => x.name);
  const input: DigestInput = { language: g.locale, childName: child.name.split(" ")[0] ?? child.name, now: new Date(now), timezone: tz, classmates,
    items: rows.map((r) => ({ title: r.title, subject: r.subject, dueAt: new Date(r.dueAt).toISOString(), state: r.state, teacherNote: null })) }; // never a teacher's note
  const spent = await digestSpendToday(makeDb(env.DB), g.schoolId, new Date(now), tz).catch(() => Number.NaN); // a failed read counts as over the ceiling
  const out = await h.parentDigest(input, { correlationId: `digest:${child.id}`, schoolId: g.schoolId }, { spentTodayUsd: spent }).catch(() => null);
  const f = digestFacts(input);
  const wanted = g.locale.slice(0, 2);
  const note = !(DIGEST_LANGUAGES as readonly string[]).includes(wanted) ? `language_unavailable:${wanted}` : out && out.source === "template" && out.unsupported.length ? out.unsupported[0]! : null;
  const todo = f.items.filter((i) => i.status === "overdue" || i.status === "redo" || i.status === "to_do").slice(0, 4).map((i) =>
    i.status === "overdue" ? `Ask ${f.child} to hand in "${i.title}" (was due ${i.due}).` : i.status === "redo" ? `Ask ${f.child} to redo "${i.title}" using the teacher's note.` : `"${i.title}" is due ${i.due}: a good time to ask how it's going.`);
  return { text: out?.text ?? "", language: out?.language ?? f.lang, source: out?.source ?? "template", note: out ? note : "digest_unavailable", todo: todo.length ? todo : ["Nothing needs doing right now."] };
}

export type DigestRun = { cards: number; sent: number };

// Ticker, every quarter hour. Cards are unique per guardian, child and week, so a repeated tick or a restart makes none.
export async function familyDigests(env: Env, now = Date.now(), force = false, onlySchool?: string, h?: Harness): Promise<DigestRun> {
  const out: DigestRun = { cards: 0, sent: 0 };
  const db = makeDb(env.DB);
  const harness = h ?? createHarness(env, { sink: d1RunSink(db) });
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools ${onlySchool ? "WHERE id = ?" : ""}`).bind(...(onlySchool ? [onlySchool] : [])).all<{ id: string; timezone: string }>()).results;
  for (const s of schools) try {
    const c = localClock(now, s.timezone);
    if (!force && !(c.weekday === 7 && c.minutes >= SUNDAY_EVENING && c.minutes < SUNDAY_EVENING + WINDOW_MIN)) continue;
    const rows = (await env.DB.prepare(`SELECT g.guardian_id AS gid, u.locale, g.student_id AS sid, st.name, st.class_id AS cid, coalesce(p.digest, 'weekly') AS cadence
      FROM student_guardians g JOIN users u ON u.id = g.guardian_id AND u.school_id = g.school_id JOIN students st ON st.id = g.student_id AND st.school_id = g.school_id
      LEFT JOIN guardian_prefs p ON p.user_id = g.guardian_id AND p.school_id = g.school_id
      WHERE g.school_id = ? AND g.opted_in_at IS NOT NULL ORDER BY g.guardian_id, st.name`).bind(s.id).all<{ gid: string; locale: string; sid: string; name: string; cid: string; cadence: string }>()).results;
    for (const r of rows) { // one at a time: each sees the spend of the one before
      if (await env.DB.prepare(`SELECT 1 AS x FROM family_digests WHERE guardian_id = ? AND student_id = ? AND week_of = ?`).bind(r.gid, r.sid, c.date).first()) continue;
      const card = await composeDigest(env, harness, { locale: r.locale, schoolId: s.id }, { id: r.sid, name: r.name, classId: r.cid }, now, s.timezone);
      if (!card.text) continue; // no model, no template: nothing true to say
      const id = crypto.randomUUID();
      const ins = await env.DB.prepare(`INSERT INTO family_digests (id, school_id, guardian_id, student_id, week_of, text, language, source, note, todo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`).bind(id, s.id, r.gid, r.sid, c.date, card.text, card.language, card.source, card.note, JSON.stringify(card.todo), now).run();
      if (!ins.meta.changes) continue;
      out.cards++;
      if (r.cadence !== "weekly") continue; // web only: the card is enough
      // Consent and the pause are read now, not when the run started: the guardian may have changed them while this ran.
      const to = await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS cid FROM student_guardians g JOIN channel_identities ci ON ${actsAs(env)} = g.guardian_id AND ci.school_id = g.school_id AND ${personal(env)}
        WHERE g.guardian_id = ? AND g.student_id = ? AND g.school_id = ? AND g.opted_in_at IS NOT NULL AND g.messages_paused_at IS NULL`).bind(r.gid, r.sid, s.id).first<{ channel: string; cid: string }>();
      if (!to) continue;
      const d = dest({ channel: to.channel, id: to.cid });
      await enqueue(env, { idemKey: `digest-week:${r.gid}:${r.sid}:${c.date}`, schoolId: s.id, correlationId: `digest:${c.date}`, channel: d.channel, chatId: d.chatId,
        payload: { kind: "text", text: digestMessage(card, (env as { APP_URL?: string }).APP_URL), buttons: [[{ id: digestButton(id), label: "Seen" }]] } });
      out.sent++;
    }
  } catch (err) { console.error(JSON.stringify({ at: "family_digests", schoolId: s.id, error: (err as Error)?.name })); }
  return out;
}

const LANG_NAME: Record<string, string> = { en: "English", hi: "Hindi", kn: "Kannada", ta: "Tamil" };
// What happened, what you can do, and the plain reason when it isn't in the family's own language.
export function digestMessage(card: DigestCard, web?: string) {
  const why = card.note?.startsWith("language_unavailable:") ? `This is in ${LANG_NAME[card.language] ?? "English"} because your language isn't available for updates yet.` : "";
  return [card.text, `What you can do:\n${card.todo.map((t) => `- ${t}`).join("\n")}`, why, web ? `All updates: ${web}/guardian/updates` : ""].filter(Boolean).join("\n\n");
}

// ---------- the family's own view: web cards, Seen, cadence, and /digest in chat ----------


export type GuardianDigest = { id: string; studentId: string; firstName: string; weekOf: string; text: string; language: string; note: string | null; todo: string[]; createdAt: string; seenAt: string | null };
type Row = { id: string; studentId: string; name: string; weekOf: string; text: string; language: string; note: string | null; todo: string; createdAt: number; seenAt: number | null };

function guardian(a: Actor) { if (a.role !== "guardian") throw new ForbiddenError("role_lacks_action"); return a.childIds ?? []; }
const view = (r: Row): GuardianDigest => ({ id: r.id, studentId: r.studentId, firstName: r.name.split(" ")[0] ?? r.name, weekOf: r.weekOf, text: r.text, language: r.language, note: r.note,
  todo: JSON.parse(r.todo) as string[], createdAt: new Date(r.createdAt).toISOString(), seenAt: r.seenAt ? new Date(r.seenAt).toISOString() : null });

// Only this guardian's cards, and only for children they still have consent to see: a changed link hides the card.
export async function guardianDigests(env: Env, a: Actor, limit = 20): Promise<GuardianDigest[]> {
  const kids = guardian(a);
  if (!kids.length) return [];
  return (await env.DB.prepare(`SELECT d.id, d.student_id AS studentId, st.name, d.week_of AS weekOf, d.text, d.language, d.note, d.todo, d.created_at AS createdAt, d.seen_at AS seenAt
    FROM family_digests d JOIN students st ON st.id = d.student_id AND st.school_id = d.school_id
    WHERE d.school_id = ? AND d.guardian_id = ? AND d.student_id IN (SELECT value FROM json_each(?)) ORDER BY d.created_at DESC, st.name LIMIT ?`)
    .bind(a.schoolId, a.userId, JSON.stringify(kids), limit).all<Row>()).results.map(view);
}

// A receipt with its time; seen twice keeps the first time. Seen never resolves anything for the child.
export async function markDigestSeen(env: Env, a: Actor, id: string, correlationId: string): Promise<GuardianDigest> {
  const mine = (await guardianDigests(env, a, 100)).find((d) => d.id === id);
  if (!mine) throw new NotFoundError("digest"); // someone else's card, or a child no longer linked: the same answer
  if (mine.seenAt) return mine;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE family_digests SET seen_at = ? WHERE id = ? AND guardian_id = ? AND seen_at IS NULL`).bind(now, id, a.userId),
    env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
      SELECT ?, ?, ?, ?, 'user', 'digest.seen', 'family_digest', ?, 'ok', ?, ? WHERE changes() = 1`).bind(crypto.randomUUID(), a.schoolId, correlationId, a.userId, id, JSON.stringify({ studentId: mine.studentId }), now),
  ]);
  return (await guardianDigests(env, a, 100)).find((d) => d.id === id)!;
}

export type Cadence = "weekly" | "web_only";
export async function digestCadence(env: Env, a: Actor): Promise<Cadence> {
  guardian(a);
  return ((await env.DB.prepare(`SELECT digest FROM guardian_prefs WHERE user_id = ?`).bind(a.userId).first<{ digest: Cadence }>())?.digest) ?? "weekly";
}
export async function setDigestCadence(env: Env, a: Actor, digest: string, correlationId: string): Promise<Cadence> {
  guardian(a);
  if (digest !== "weekly" && digest !== "web_only") throw new ValidationError("cadence must be weekly or web_only");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO guardian_prefs (user_id, school_id, digest, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET digest = excluded.digest, updated_at = excluded.updated_at`).bind(a.userId, a.schoolId, digest, now),
    env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
      VALUES (?, ?, ?, ?, 'user', 'digest.cadence', 'user', ?, 'ok', ?, ?)`).bind(crypto.randomUUID(), a.schoolId, correlationId, a.userId, a.userId, JSON.stringify({ digest }), now),
  ]);
  return digest;
}

type Btn = { id: string; label: string };
type Chat = { text: string; buttons?: Btn[][] };
const cadenceButton = (c: Cadence): Btn[] => [c === "weekly" ? { id: "p:dig:cad:web_only", label: "Keep digests on the web only" } : { id: "p:dig:cad:weekly", label: "Send me a weekly copy here" }];

// /digest in chat. One child: their digest now. Two or more: ask which, by first name; the tap decides. A request is
// explicit, so it is answered even if weekly messages are paused: a pause stops unasked messages only.
export async function digestForChat(env: Env, a: Actor, correlationId: string, now = Date.now(), h?: Harness): Promise<Chat> {
  const kids = (await env.DB.prepare(`SELECT st.id, st.name FROM students st WHERE st.school_id = ? AND st.id IN (SELECT value FROM json_each(?)) ORDER BY st.name`)
    .bind(a.schoolId, JSON.stringify(guardian(a))).all<{ id: string; name: string }>()).results;
  if (!kids.length) return { text: "I don't have a child of yours with updates switched on. Your school can link them." };
  if (kids.length > 1) return { text: "Which child's update do you want?", buttons: kids.slice(0, 6).map((k, i) => [{ id: `p:dig:ask:${i}`, label: k.name.split(" ")[0] ?? k.name }]) };
  return digestFor(env, a, kids[0]!, correlationId, now, h);
}

async function digestFor(env: Env, a: Actor, child: { id: string; name: string }, correlationId: string, now: number, h?: Harness): Promise<Chat> {
  const web = (env as { APP_URL?: string }).APP_URL;
  const recent = (await guardianDigests(env, a, 100)).find((d) => d.studentId === child.id && now - Date.parse(d.createdAt) < 7 * DAY);
  let card: DigestCard & { id: string };
  if (recent) card = { id: recent.id, text: recent.text, language: recent.language, source: "template", note: recent.note, todo: recent.todo };
  else {
    const s = await env.DB.prepare(`SELECT sc.timezone, u.locale, st.class_id AS cid FROM schools sc JOIN users u ON u.id = ? AND u.school_id = sc.id JOIN students st ON st.id = ? AND st.school_id = sc.id WHERE sc.id = ?`)
      .bind(a.userId, child.id, a.schoolId).first<{ timezone: string; locale: string; cid: string }>();
    if (!s) return { text: "I couldn't find that child's updates just now." };
    const made = await composeDigest(env, h ?? createHarness(env, { sink: d1RunSink(makeDb(env.DB)) }), { locale: s.locale, schoolId: a.schoolId }, { id: child.id, name: child.name, classId: s.cid }, now, s.timezone);
    if (!made.text) return { text: "I can't put an update together right now. The Updates page on the web has the latest." };
    const id = crypto.randomUUID(), week = localClock(now, s.timezone).date;
    await env.DB.prepare(`INSERT INTO family_digests (id, school_id, guardian_id, student_id, week_of, text, language, source, note, todo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .bind(id, a.schoolId, a.userId, child.id, week, made.text, made.language, made.source, made.note, JSON.stringify(made.todo), now).run();
    const stored = (await guardianDigests(env, a, 100)).find((d) => d.studentId === child.id && d.weekOf === week)!;
    card = { ...made, id: stored.id };
  }
  const cadence = await digestCadence(env, a);
  return { text: digestMessage(card, web), buttons: [[{ id: digestButton(card.id), label: "Seen" }], cadenceButton(cadence)] };
}

// Buttons from the digest messages: p:dig:seen:<id>, p:dig:ask:<index>, p:dig:cad:<weekly|web_only>.
export async function onDigestButton(env: Env, a: Actor, choice: string, correlationId: string, now = Date.now(), h?: Harness): Promise<Chat> {
  const m = /^(seen|ask|cad):([\w-]{1,40})$/.exec(choice);
  if (!m || a.role !== "guardian") return { text: "That button is out of date. Send /digest again." };
  try {
    if (m[1] === "seen") { const d = await markDigestSeen(env, a, m[2]!, correlationId); return { text: `Marked as seen${d.seenAt ? ` on ${new Date(d.seenAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}` : ""}. It stays on your Updates page. Seen doesn't close anything for ${d.firstName}.` }; }
    if (m[1] === "cad") { const c = await setDigestCadence(env, a, m[2]!, correlationId); return { text: c === "weekly" ? "Done. You'll get a weekly copy here, and every update stays on the web." : "Done. Weekly digests now stay on the web; ask for one any time with /digest." }; }
    const kids = (await env.DB.prepare(`SELECT st.id, st.name FROM students st WHERE st.school_id = ? AND st.id IN (SELECT value FROM json_each(?)) ORDER BY st.name`).bind(a.schoolId, JSON.stringify(guardian(a))).all<{ id: string; name: string }>()).results;
    const k = kids[Number(m[2])];
    return k ? digestFor(env, a, k, correlationId, now, h) : { text: "Your children list changed. Send /digest again." };
  } catch (err) {
    if (err instanceof NotFoundError) return { text: "I can't find that update. It may belong to a child who isn't linked to you any more." };
    throw err;
  }
}

// ---------- /quiet, /resume, and escalation Seen in chat (#79 / WhatsApp) ----------

type KidPause = { id: string; name: string; pausedAt: number | null };
const first = (name: string) => name.split(" ")[0] ?? name;

async function guardianKidsPause(env: Env, a: Actor): Promise<KidPause[]> {
  const ids = guardian(a);
  if (!ids.length) return [];
  return (await env.DB.prepare(
    `SELECT st.id, st.name, g.messages_paused_at AS pausedAt
     FROM student_guardians g JOIN students st ON st.id = g.student_id AND st.school_id = g.school_id
     WHERE g.school_id = ? AND g.guardian_id = ? AND g.opted_in_at IS NOT NULL AND g.student_id IN (SELECT value FROM json_each(?))
     ORDER BY st.name`,
  ).bind(a.schoolId, a.userId, JSON.stringify(ids)).all<KidPause>()).results;
}

async function setChildMessages(env: Env, a: Actor, targets: KidPause[], on: boolean, correlationId: string, now = Date.now()) {
  const stmts = targets.map((k) => [
    env.DB.prepare(
      `UPDATE student_guardians SET messages_paused_at = ? WHERE school_id = ? AND guardian_id = ? AND student_id = ? AND ${on ? "messages_paused_at IS NOT NULL" : "messages_paused_at IS NULL"}`,
    ).bind(on ? null : now, a.schoolId, a.userId, k.id),
    env.DB.prepare(
      `INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
       SELECT ?, ?, ?, ?, 'user', 'guardian.messages', 'student', ?, 'ok', ?, ? WHERE changes() = 1`,
    ).bind(crypto.randomUUID(), a.schoolId, correlationId, a.userId, k.id, JSON.stringify({ messages: on }), now),
  ]).flat();
  if (stmts.length) await env.DB.batch(stmts);
}

function quietButtons(kids: KidPause[]): Btn[][] {
  if (kids.length === 1) {
    const k = kids[0]!;
    return [[{ id: `p:quiet:${k.pausedAt ? "on" : "off"}:${k.id}`, label: `${k.pausedAt ? "Resume" : "Pause"} ${first(k.name)}`.slice(0, 20) }]];
  }
  const rows: Btn[][] = kids.slice(0, 8).map((k) => [{ id: `p:quiet:${k.pausedAt ? "on" : "off"}:${k.id}`, label: `${k.pausedAt ? "Resume" : "Pause"} ${first(k.name)}`.slice(0, 20) }]);
  const anyActive = kids.some((k) => !k.pausedAt);
  rows.push([{ id: `p:quiet:${anyActive ? "off" : "on"}:all`, label: anyActive ? "Pause all" : "Resume all" }]);
  return rows;
}

// /quiet [resume] and /resume in chat. One child with no args pauses right away (or offers Resume if paused);
// two or more children show per-child controls. Always leaves /digest and web access working.
export async function quietMenu(env: Env, a: Actor, arg: string | undefined, correlationId: string, now = Date.now()): Promise<Chat> {
  if (a.role !== "guardian") return { text: "/quiet is for families. Use /channels to choose where your messages go." };
  const kids = await guardianKidsPause(env, a);
  if (!kids.length) return { text: "I don't have a child of yours linked yet. Your school can send you an invite." };
  const mode = (arg ?? "").trim().toLowerCase();
  if (mode === "resume" || mode === "on" || mode === "unpause") {
    const paused = kids.filter((k) => k.pausedAt !== null);
    if (paused.length) await setChildMessages(env, a, paused, true, correlationId, now);
    const updated = await guardianKidsPause(env, a);
    const who = updated.map((k) => first(k.name)).join(" and ");
    return { text: `Messages about ${who} are back on.`, buttons: quietButtons(updated) };
  }
  if (mode === "status") {
    const lines = kids.map((k) => `- ${first(k.name)}: ${k.pausedAt ? "paused" : "on"}`);
    return { text: `Chat messages:\n${lines.join("\n")}\n\nPausing stops reminders and weekly copies; you still see everything on the web.`, buttons: quietButtons(kids) };
  }
  if (kids.length === 1) {
    const k = kids[0]!;
    const name = first(k.name);
    if (k.pausedAt && mode !== "pause") {
      return { text: `Messages about ${name} are already paused. Tap below to turn them back on.`, buttons: quietButtons(kids) };
    }
    await setChildMessages(env, a, [k], false, correlationId, now);
    const updated = await guardianKidsPause(env, a);
    return { text: `Messages about ${name} are paused. You'll still see ${name}'s page on the web, and /digest still works when you ask.`, buttons: quietButtons(updated) };
  }
  if (mode === "pause" || mode === "off") {
    await setChildMessages(env, a, kids.filter((k) => !k.pausedAt), false, correlationId, now);
    const updated = await guardianKidsPause(env, a);
    return { text: "Messages are paused for all your children. You still see their pages on the web, and /digest still works when you ask.", buttons: quietButtons(updated) };
  }
  const lines = kids.map((k) => `- ${first(k.name)}: ${k.pausedAt ? "paused" : "on"}`);
  return { text: `Which child's messages do you want to pause or resume?\n${lines.join("\n")}`, buttons: quietButtons(kids) };
}

export async function onQuietButton(env: Env, a: Actor, choice: string, correlationId: string, now = Date.now()): Promise<Chat> {
  const m = /^(on|off):([\w-]{1,40})$/.exec(choice);
  if (!m || a.role !== "guardian") return { text: "That button is out of date. Send /quiet again." };
  const on = m[1] === "on";
  const kids = await guardianKidsPause(env, a);
  const targets = m[2] === "all" ? kids : kids.filter((k) => k.id === m[2]);
  if (!targets.length) return { text: "I can't find that child on your account." };
  await setChildMessages(env, a, targets, on, correlationId, now);
  const updated = await guardianKidsPause(env, a);
  const who = targets.map((k) => first(k.name)).join(" and ");
  return {
    text: on ? `Done. Messages about ${who} are back on.` : `Paused messages about ${who}. You'll still see everything on the web, and /digest still works when you ask.`,
    buttons: quietButtons(updated),
  };
}

// Mark a family escalation reminder as Seen (shared by the Seen button and natural-language "Seen").
export async function markEscalationSeen(env: Env, a: Actor, decisionId: string, correlationId: string, now = Date.now()) {
  const ids = guardian(a);
  if (!ids.length) throw new NotFoundError("update");
  const row = await env.DB.prepare(
    `SELECT rd.id, w.student_id AS studentId, st.name AS studentName, a.title
     FROM reminder_decisions rd
     JOIN work_items w ON w.id = rd.work_item_id AND w.school_id = rd.school_id
     JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
     JOIN students st ON st.id = w.student_id AND st.school_id = w.school_id
     WHERE rd.id = ? AND rd.school_id = ? AND rd.decision = 'send' AND rd.rule IN ('overdue_guardian', 'blocked_guardian')
       AND w.student_id IN (SELECT value FROM json_each(?))`,
  ).bind(decisionId, a.schoolId, JSON.stringify(ids)).first<{ id: string; studentId: string; studentName: string; title: string }>();
  if (!row) throw new NotFoundError("update");
  const existing = await env.DB.prepare(
    `SELECT created_at AS at FROM audit_events WHERE school_id = ? AND action = 'guardian.seen' AND actor_id = ? AND resource_id = ? ORDER BY created_at LIMIT 1`,
  ).bind(a.schoolId, a.userId, decisionId).first<{ at: number }>();
  if (!existing) {
    await env.DB.prepare(
      `INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
       VALUES (?, ?, ?, ?, 'user', 'guardian.seen', 'reminder_decision', ?, 'ok', ?, ?)`,
    ).bind(crypto.randomUUID(), a.schoolId, correlationId, a.userId, decisionId, JSON.stringify({ studentId: row.studentId }), now).run();
  }
  return { firstName: first(row.studentName), title: row.title, seenAt: existing?.at ?? now };
}

export async function onEscalationButton(env: Env, a: Actor, choice: string, correlationId: string, now = Date.now()): Promise<Chat> {
  const m = /^seen:([\w-]{1,64})$/.exec(choice);
  if (!m || a.role !== "guardian") return { text: "That button is out of date." };
  try {
    const r = await markEscalationSeen(env, a, m[1]!, correlationId, now);
    return { text: `Marked as seen for ${r.firstName} ("${r.title}"). Seen tells the school you read it; it doesn't close anything for ${r.firstName}.` };
  } catch (err) {
    if (err instanceof NotFoundError) return { text: "I can't find that update. It may belong to a child who isn't linked to you any more." };
    throw err;
  }
}

// Plain-text "Seen" / "noted" in chat: marks the newest unseen escalation (or digest card) as seen.
export async function ackLatestInChat(env: Env, a: Actor, correlationId: string, now = Date.now()): Promise<Chat> {
  const ids = guardian(a);
  if (!ids.length) return { text: "I don't have a child of yours linked yet." };
  const esc = await env.DB.prepare(
    `SELECT rd.id FROM reminder_decisions rd
     JOIN work_items w ON w.id = rd.work_item_id AND w.school_id = rd.school_id
     WHERE rd.school_id = ? AND rd.decision = 'send' AND rd.rule IN ('overdue_guardian', 'blocked_guardian')
       AND w.student_id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM audit_events ae WHERE ae.school_id = rd.school_id AND ae.action = 'guardian.seen' AND ae.actor_id = ? AND ae.resource_id = rd.id)
     ORDER BY rd.at DESC LIMIT 1`,
  ).bind(a.schoolId, JSON.stringify(ids), a.userId).first<{ id: string }>();
  if (esc) {
    const r = await markEscalationSeen(env, a, esc.id, correlationId, now);
    return { text: `Marked as seen for ${r.firstName} ("${r.title}"). Seen tells the school you read it; it doesn't close anything for ${r.firstName}.` };
  }
  const unseenDigest = (await guardianDigests(env, a, 20)).find((d) => !d.seenAt);
  if (unseenDigest) {
    const d = await markDigestSeen(env, a, unseenDigest.id, correlationId);
    return { text: `Marked ${d.firstName}'s weekly update as seen. It stays on your Updates page. Seen doesn't close anything for ${d.firstName}.` };
  }
  return { text: "You're all caught up — there are no unacknowledged updates right now." };
}
