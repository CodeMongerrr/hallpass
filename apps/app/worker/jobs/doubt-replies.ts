// Every minute: a teacher's reply to a doubt reaches the student in their private chat, with "Got it" and
// "Still stuck" buttons. Internal notes never leave the school. One message per reply (idem key on the message id),
// held through quiet hours. A reply older than a day is not sent late: the student has seen it on the web by then.
import { enqueue } from "../channels/outbox";
import { actsAs, dest, personal } from "../channels/persona";
import { policyFor, quietUntil } from "./reminders";

const WINDOW_MS = 24 * 3_600_000;
const BATCH = 200;
export const doubtButton = (doubtId: string, event: "resolve" | "reopen") => `p:doubt:${doubtId}:${event}`;

type Row = { messageId: string; doubtId: string; schoolId: string; timezone: string; body: string; title: string | null; channel: string; cid: string };

export async function doubtReplies(env: Env, now = Date.now()): Promise<number> {
  // Staff replies only: the author is not the student who asked. Linked on Telegram, like reminders.
  const rows = (await env.DB.prepare(
    `SELECT m.id AS messageId, d.id AS doubtId, d.school_id AS schoolId, sc.timezone, m.body, a.title, ci.channel, ci.channel_user_id AS cid
     FROM doubt_messages m
     JOIN doubts d ON d.id = m.doubt_id AND d.school_id = m.school_id
     JOIN students s ON s.id = d.student_id AND s.school_id = d.school_id
     JOIN schools sc ON sc.id = d.school_id
     JOIN channel_identities ci ON ${actsAs(env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(env)}
     LEFT JOIN assignments a ON a.id = d.assignment_id AND a.school_id = d.school_id
     WHERE m.internal = 0 AND m.author_id <> s.user_id AND m.created_at >= ?
       AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.idem_key = 'doubt-reply:' || m.id)
     ORDER BY m.created_at LIMIT ${BATCH}`,
  ).bind(now - WINDOW_MS).all<Row>()).results;

  const quiet = new Map<string, number | null>();
  for (const r of rows) {
    if (!quiet.has(r.schoolId)) {
      const p = await policyFor(env, r.schoolId);
      quiet.set(r.schoolId, quietUntil(now, r.timezone, p.quietStart, p.quietEnd));
    }
    const about = r.title ? `"${r.title}"` : "your doubt";
    await enqueue(env, {
      idemKey: `doubt-reply:${r.messageId}`, schoolId: r.schoolId, correlationId: `doubt:${r.doubtId}`, ...(({ channel, chatId }) => ({ channel, chatId }))(dest({ channel: r.channel, id: r.cid })),
      notBefore: quiet.get(r.schoolId) ?? undefined,
      payload: { kind: "text", text: `Your teacher replied about ${about}:\n\n${r.body.slice(0, 1500)}`,
        buttons: [[{ id: doubtButton(r.doubtId, "resolve"), label: "Got it" }, { id: doubtButton(r.doubtId, "reopen"), label: "Still stuck" }]] },
    });
  }
  return rows.length;
}
