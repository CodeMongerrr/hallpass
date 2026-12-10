// A published assignment reaches chat: a post in each linked class chat (a new topic in a Telegram forum group, a
// post in the class's Discord assignments forum, plain text in an ordinary group) and a private message to each
// student it targets who is linked on Telegram. Called straight after a web publish, and every minute by the Ticker
// for anything published in the last 6 hours and not yet announced, so a failed first try is picked up.
// Every message has a fixed idem key, so running it twice sends nothing twice.
import { enqueue } from "./outbox";
import { actsAs, dest, personal } from "./persona";
import { policyFor, quietUntil } from "../jobs/reminders";

const WINDOW_MS = 6 * 3_600_000;
const due = (ms: number, tz: string) => new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(ms));

const classChats = async (env: Env, schoolId: string, classId: string) => (await env.DB.prepare(`SELECT channel, chat_id AS chatId, is_forum AS isForum FROM class_chats WHERE school_id = ? AND class_id = ?
  AND (channel = 'telegram' OR (channel = 'discord' AND is_forum = 1))`).bind(schoolId, classId).all<{ channel: string; chatId: string; isForum: number }>()).results;

// The notBefore for a private message: the end of the school's quiet hours, or undefined to send now.
export async function quietNow(env: Env, schoolId: string, now = Date.now()): Promise<number | undefined> {
  const sc = await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(schoolId).first<{ timezone: string }>();
  const pol = await policyFor(env, schoolId);
  return quietUntil(now, sc!.timezone, pol.quietStart, pol.quietEnd) ?? undefined;
}

// Tells a sender their message is being held, and until when. Undefined outside quiet hours.
export async function heldNote(env: Env, schoolId: string, now = Date.now()): Promise<string | undefined> {
  const at = await quietNow(env, schoolId, now);
  if (!at) return;
  const tz = (await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(schoolId).first<{ timezone: string }>())!.timezone;
  return `It's quiet hours, so they get it at ${new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(at))}.`;
}

// chain: the reference of the request that published it, so the announcement and its deliveries join that story.
export async function announceAssignment(env: Env, schoolId: string, assignmentId: string, now = Date.now(), chain?: string): Promise<number> {
  const a = await env.DB.prepare(`SELECT a.id, a.title, a.subject, a.instructions, a.due_at AS dueAt, a.class_id AS classId, c.name AS className, sc.timezone
    FROM assignments a JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id JOIN schools sc ON sc.id = a.school_id
    WHERE a.id = ? AND a.school_id = ? AND a.state = 'published'`).bind(assignmentId, schoolId)
    .first<{ id: string; title: string; subject: string | null; instructions: string; dueAt: number; classId: string; className: string; timezone: string }>();
  if (!a) return 0; // not published (or not this school's): nothing to announce
  const when = due(a.dueAt, a.timezone);
  const label = [a.className, a.subject].filter(Boolean).join(" · ");
  const correlationId = chain ?? `announce:${a.id}`;
  let n = 0;

  // Work for a group or single students (test papers too) is never posted where the whole class reads it.
  const kinds = (await env.DB.prepare(`SELECT kind FROM assignment_targets WHERE assignment_id = ?`).bind(a.id).all<{ kind: string }>()).results;
  const chats = kinds.length && !kinds.some((t) => t.kind === "class") ? [] : await classChats(env, schoolId, a.classId);
  const brief = a.instructions.trim().slice(0, 400);
  for (const c of chats) {
    await enqueue(env, {
      idemKey: `announce:${a.id}:${c.channel}:${c.chatId}`, schoolId, correlationId, channel: c.channel, chatId: c.chatId,
      payload: { kind: "text", text: `New for ${label}: ${a.title}\nDue ${when}.${brief ? `\n\n${brief}` : ""}\n\nQuestions go here, or send me /stuck privately.`,
        ...(c.isForum ? { newTopic: `${a.title} · due ${when}`, assignmentId: a.id } : {}) },
    });
    n++;
  }

  // Private messages wait out the school's quiet hours; the class post does not wake anyone.
  const notBefore = await quietNow(env, schoolId, now);
  const students = (await env.DB.prepare(`SELECT w.student_id AS studentId, ci.channel, ci.channel_user_id AS cid FROM work_items w
    JOIN students s ON s.id = w.student_id AND s.school_id = w.school_id
    JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(env)}
    WHERE w.assignment_id = ? AND w.school_id = ?`).bind(a.id, schoolId).all<{ studentId: string; channel: string; cid: string }>()).results;
  for (const s of students) {
    await enqueue(env, {
      idemKey: `assigned:${a.id}:${s.studentId}`, schoolId, correlationId, channel: s.channel, chatId: dest({ channel: s.channel, id: s.cid }).chatId, notBefore,
      payload: { kind: "text", text: `New work: "${a.title}" (${label}), due ${when}.`, buttons: [[{ id: "p:menu:mywork", label: "My work" }, { id: "p:menu:stuck", label: "I'm stuck" }]] },
    });
    n++;
  }
  // Marks it done for the Ticker's catch-up. Written last, so a run that failed half way is finished next minute.
  await env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
    VALUES (?, ?, ?, 'system', 'assignment.announced', 'assignment', ?, 'ok', ?, ?)`).bind(crypto.randomUUID(), schoolId, correlationId, a.id, JSON.stringify({ chats: chats.length, students: students.length }), now).run();
  return n;
}

// Ticker catch-up: published in the last 6 hours (by its audit row), still published, not announced yet.
export async function announceRecent(env: Env, now = Date.now()): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT DISTINCT e.school_id AS schoolId, e.resource_id AS id FROM audit_events e
    JOIN assignments a ON a.id = e.resource_id AND a.school_id = e.school_id AND a.state = 'published'
    WHERE e.resource_kind = 'assignment' AND e.outcome = 'ok' AND json_extract(e.detail, '$.to') = 'published' AND e.created_at > ?
      AND NOT EXISTS (SELECT 1 FROM audit_events d WHERE d.action = 'assignment.announced' AND d.resource_id = e.resource_id AND d.school_id = e.school_id)
    LIMIT 50`).bind(now - WINDOW_MS).all<{ schoolId: string; id: string }>()).results;
  for (const r of rows) await announceAssignment(env, r.schoolId, r.id, now);
  return rows.length;
}

// Teacher feedback from the web reaches the student where they are linked, as the page promises. A fixed idem key per
// feedback row means a retried request sends nothing twice; a student who is not linked just sees it on the web.
export async function notifyFeedback(env: Env, schoolId: string, f: { id: string; submissionId: string; decision: string; body: string }, correlationId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT a.title, ci.channel, ci.channel_user_id AS cid FROM submissions sb
    JOIN work_items w ON w.id = sb.work_item_id AND w.school_id = sb.school_id
    JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
    JOIN students s ON s.id = w.student_id AND s.school_id = w.school_id
    JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(env)}
    WHERE sb.id = ? AND sb.school_id = ?`).bind(f.submissionId, schoolId).first<{ title: string; channel: string; cid: string }>();
  if (!row) return 0;
  const head = f.decision === "complete" ? `Your teacher marked "${row.title}" complete.` : f.decision === "revision" ? `Your teacher asked for a revision of "${row.title}".` : `A note from your teacher on "${row.title}".`;
  await enqueue(env, {
    idemKey: `feedback:${f.id}`, schoolId, correlationId, channel: row.channel, chatId: dest({ channel: row.channel, id: row.cid }).chatId, notBefore: await quietNow(env, schoolId),
    payload: { kind: "text", text: `${head}\n\n${f.body.slice(0, 1500)}`, buttons: [[{ id: "p:menu:mywork", label: "My work" }]] },
  });
  return 1;
}

// A cancelled assignment, from the web or chat: each linked student who had it hears once.
export async function notifyCancelled(env: Env, schoolId: string, assignmentId: string, correlationId: string): Promise<number> {
  const kids = (await env.DB.prepare(`SELECT w.student_id AS studentId, a.title, ci.channel, ci.channel_user_id AS cid FROM work_items w
    JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
    JOIN students s ON s.id = w.student_id AND s.school_id = w.school_id
    JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(env)}
    WHERE w.assignment_id = ? AND w.school_id = ? AND a.state = 'cancelled'`).bind(assignmentId, schoolId).all<{ studentId: string; title: string; channel: string; cid: string }>()).results;
  const notBefore = await quietNow(env, schoolId);
  for (const k of kids) await enqueue(env, { idemKey: `cancelled:${assignmentId}:${k.studentId}`, schoolId, correlationId, channel: k.channel, chatId: dest({ channel: k.channel, id: k.cid }).chatId, notBefore,
    payload: { kind: "text", text: `"${k.title}" has been cancelled by your teacher. You don't need to hand it in. Anything you already sent is kept.` } });
  return kids.length;
}

const day = (date: string) => new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T00:00:00Z`));
type Lesson = { classId: string | null; className: string | null; subject: string | null; start: string };

// A change to one lesson: a private message to one teacher (quiet hours apply) and a short note in the class chats.
async function tellLesson(env: Env, schoolId: string, correlationId: string, l: Lesson, key: { kind: string; of: string }, teacherId: string | null, dm: string, note: string, topic: string) {
  const to = await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id FROM channel_identities ci WHERE ${actsAs(env)} = ? AND ci.school_id = ? AND ${personal(env)}`)
    .bind(teacherId, schoolId).first<{ channel: string; id: string }>();
  if (to) await enqueue(env, { idemKey: `${key.kind}:${key.of}:${teacherId}`, schoolId, correlationId, channel: to.channel, chatId: dest(to).chatId, notBefore: await quietNow(env, schoolId),
    payload: { kind: "text", text: dm } });
  for (const c of l.classId ? await classChats(env, schoolId, l.classId) : []) await enqueue(env, {
    idemKey: `${key.kind}-class:${key.of}:${c.chatId}`, schoolId, correlationId, channel: c.channel, chatId: c.chatId,
    // A Discord class chat here is a forum, which takes posts, not plain messages.
    payload: { kind: "text", text: note, ...(c.channel === "discord" ? { newTopic: topic } : {}) },
  });
}

export async function notifyCover(env: Env, schoolId: string, coverRequestId: string, correlationId: string) {
  const r = await env.DB.prepare(`SELECT r.date, r.cover_teacher_id AS teacherId, u.name AS teacher, s.class_id AS classId, c.name AS className, s.subject, s.start FROM cover_requests r
    JOIN timetable_slots s ON s.id = r.slot_id AND s.school_id = r.school_id
    JOIN users u ON u.id = r.cover_teacher_id AND u.school_id = r.school_id
    LEFT JOIN classes c ON c.id = s.class_id AND c.school_id = r.school_id
    WHERE r.id = ? AND r.school_id = ? AND r.state = 'assigned'`).bind(coverRequestId, schoolId).first<Lesson & { date: string; teacherId: string; teacher: string }>();
  if (!r) return;
  const lesson = [r.className, r.subject].filter(Boolean).join(" · ") || "a lesson";
  const at = `${day(r.date)} at ${r.start}`;
  await tellLesson(env, schoolId, correlationId, r, { kind: "cover", of: coverRequestId }, r.teacherId,
    `You're covering ${lesson} on ${at}. Open your day on the web to accept or decline.`, `${lesson} on ${at}: ${r.teacher} is covering.`, `Cover · ${at}`);
}

// The affected teacher is whoever takes the lesson that day: the assigned cover, else the usual teacher.
export async function notifyRoom(env: Env, schoolId: string, change: { slotId: string; date: string }, correlationId: string) {
  const r = await env.DB.prepare(`SELECT m.created_at AS at, rm.name AS room, s.class_id AS classId, c.name AS className, s.subject, s.start,
      COALESCE((SELECT cr.cover_teacher_id FROM cover_requests cr WHERE cr.school_id = m.school_id AND cr.slot_id = m.slot_id AND cr.date = m.date AND cr.state = 'assigned'), s.teacher_id) AS teacherId
    FROM room_changes m JOIN timetable_slots s ON s.id = m.slot_id AND s.school_id = m.school_id
    JOIN rooms rm ON rm.id = m.room_id AND rm.school_id = m.school_id
    LEFT JOIN classes c ON c.id = s.class_id AND c.school_id = m.school_id
    WHERE m.slot_id = ? AND m.date = ? AND m.school_id = ?`).bind(change.slotId, change.date, schoolId).first<Lesson & { at: number; room: string; teacherId: string | null }>();
  if (!r) return;
  const lesson = [r.className, r.subject].filter(Boolean).join(" · ") || "A lesson";
  const note = `Room change: ${lesson} on ${day(change.date)} at ${r.start} is now in ${r.room}.`;
  await tellLesson(env, schoolId, correlationId, r, { kind: "room", of: `${change.slotId}:${change.date}:${r.at}` }, r.teacherId, note, note, `Room change · ${day(change.date)} at ${r.start}`);
}
