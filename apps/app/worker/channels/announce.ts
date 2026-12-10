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

  const chats = (await env.DB.prepare(`SELECT channel, chat_id AS chatId, is_forum AS isForum FROM class_chats WHERE school_id = ? AND class_id = ?
    AND (channel = 'telegram' OR (channel = 'discord' AND is_forum = 1))`).bind(schoolId, a.classId).all<{ channel: string; chatId: string; isForum: number }>()).results;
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
  const pol = await policyFor(env, schoolId);
  const quiet = quietUntil(now, a.timezone, pol.quietStart, pol.quietEnd);
  const students = (await env.DB.prepare(`SELECT w.student_id AS studentId, ci.channel, ci.channel_user_id AS cid FROM work_items w
    JOIN students s ON s.id = w.student_id AND s.school_id = w.school_id
    JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(env)}
    WHERE w.assignment_id = ? AND w.school_id = ?`).bind(a.id, schoolId).all<{ studentId: string; channel: string; cid: string }>()).results;
  for (const s of students) {
    await enqueue(env, {
      idemKey: `assigned:${a.id}:${s.studentId}`, schoolId, correlationId, channel: s.channel, chatId: dest({ channel: s.channel, id: s.cid }).chatId, notBefore: quiet ?? undefined,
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
    idemKey: `feedback:${f.id}`, schoolId, correlationId, channel: row.channel, chatId: dest({ channel: row.channel, id: row.cid }).chatId,
    payload: { kind: "text", text: `${head}\n\n${f.body.slice(0, 1500)}`, buttons: [[{ id: "p:menu:mywork", label: "My work" }]] },
  });
  return 1;
}
