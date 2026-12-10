// Five minutes after a class's period ends, ask its teacher once how it went: Completed / Partial / Not held, and
// "reply with your notes" to share them with the class. Asked once per lesson (asked_at), never again if the
// teacher ignores it or already marked it on the web. A period whose prompt is over an hour late is not asked:
// a late question is noise. A period with cover assigned is skipped: the timetabled teacher was not there.
import { db as makeDb } from "@hallpass/db";
import { loadActor } from "../api/repo";
import { chatRepo } from "../api/intents";
import { enqueue } from "../channels/outbox";
import { actsAs, dest, personal } from "../channels/persona";
import { localClock, policyFor, quietUntil } from "./reminders";

const AFTER_MIN = 5, LATE_MIN = 60;
export const LESSON_STATUSES = ["completed", "partial", "not_held"] as const;
export type AnsweredStatus = (typeof LESSON_STATUSES)[number];
export const lessonButton = (lessonId: string, s: AnsweredStatus) => `p:lesson:${lessonId}:${s}`;
export const LESSON_ASK = "lesson-ask:"; // outbox idem key prefix; a reply to that message carries notes
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h! * 60 + (m ?? 0); };

type Slot = { id: string; classId: string; teacherId: string; start: string; end: string; subject: string | null; className: string };

export async function lessonPrompts(env: Env, now = Date.now()): Promise<number> {
  let asked = 0;
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools`).all<{ id: string; timezone: string }>()).results;
  for (const s of schools) {
    try { asked += await promptSchool(env, s, now); }
    catch (err) { console.error(JSON.stringify({ at: "lesson_prompt", schoolId: s.id, error: String((err as Error)?.message).slice(0, 200) })); }
  }
  return asked;
}

async function promptSchool(env: Env, s: { id: string; timezone: string }, now: number) {
  const c = localClock(now, s.timezone);
  const slots = (await env.DB.prepare(
    `SELECT ts.id, ts.class_id AS classId, ts.teacher_id AS teacherId, ts.start, ts."end", ts.subject, cl.name AS className
     FROM timetable_slots ts JOIN classes cl ON cl.id = ts.class_id AND cl.school_id = ts.school_id
     WHERE ts.school_id = ? AND ts.weekday = ? AND ts.class_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM cover_requests cr WHERE cr.slot_id = ts.id AND cr.date = ? AND cr.state = 'assigned')
       AND NOT EXISTS (SELECT 1 FROM lessons l WHERE l.slot_id = ts.id AND l.date = ? AND (l.asked_at IS NOT NULL OR l.answered_at IS NOT NULL))`,
  ).bind(s.id, c.weekday, c.date, c.date).all<Slot>()).results
    .filter((x) => { const due = hm(x.end) + AFTER_MIN; return c.minutes >= due && c.minutes < due + LATE_MIN; });
  if (!slots.length) return 0;
  const pol = await policyFor(env, s.id);
  const quiet = quietUntil(now, s.timezone, pol.quietStart, pol.quietEnd);
  const db = makeDb(env.DB);
  let asked = 0;
  for (const x of slots) {
    const row = await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id FROM channel_identities ci WHERE ${actsAs(env)} = ? AND ci.school_id = ? AND ${personal(env)}`)
      .bind(x.teacherId, s.id).first<{ channel: string; id: string }>();
    if (!row) continue; // not linked on any chat: the web Lessons page asks instead
    const chat = dest(row);
    const actor = await loadActor(db, x.teacherId);
    if (!actor || actor.schoolId !== s.id) continue;
    // Backend's openLesson: one row per slot and day, carries over an unfinished topic, checks the teacher has the class.
    const lesson = await chatRepo(env, db, actor, `lesson:${x.id}:${c.date}`).openLesson({ slotId: x.id, date: c.date });
    if (lesson.answeredAt) continue;
    const label = [x.className, x.subject].filter(Boolean).join(" ");
    await enqueue(env, {
      idemKey: `${LESSON_ASK}${lesson.id}`, schoolId: s.id, correlationId: `lesson:${lesson.id}`, channel: chat.channel, chatId: chat.chatId, notBefore: quiet ?? undefined,
      payload: { kind: "text", text: `How did ${label} (${x.start}-${x.end}) go?\nReply to this message with a photo or PDF of your notes to share them with the class.`,
        buttons: [[{ id: lessonButton(lesson.id, "completed"), label: "Completed" }, { id: lessonButton(lesson.id, "partial"), label: "Partly" }, { id: lessonButton(lesson.id, "not_held"), label: "Not held" }]] },
    });
    // After the enqueue (idempotent on the lesson), so a crash in between asks on the next tick, still only once.
    await env.DB.prepare(`UPDATE lessons SET asked_at = ? WHERE id = ? AND school_id = ? AND asked_at IS NULL`).bind(now, lesson.id, s.id).run();
    asked++;
  }
  return asked;
}
