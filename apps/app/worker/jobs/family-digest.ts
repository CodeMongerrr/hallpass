// Weekly family digest (#79). For each guardian and each child they may see, once a week (Sunday 18:00 school time):
// a card for the web Updates page, and, if they get chat messages about that child and their cadence is weekly, a copy
// on their chosen chat account. Built only from what a family may see: the child's published work, its titles,
// subjects, due dates and status. No submissions, no teacher feedback, no doubts, no marks, no other child's data.
// The wording rules (#32/#99) live in @hallpass/ai's parentDigest, which grounds and checks every claim and falls
// back to a plain template. Consent and pauses are read again right before the chat copy is queued.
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
