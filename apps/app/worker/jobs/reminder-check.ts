// Rechecked just before a queued reminder goes out (outbox deliver): a message held overnight, or approved and then
// queued, is dropped if the work it is about has moved on or the family withdrew consent. Returns why to suppress it,
// or null to send. Only "remind:" rows; teacher digests and other messages are never held back here.
import type { WorkState } from "@hallpass/core";
import { actsAs } from "../channels/persona";

const STILL: Record<string, WorkState[]> = {
  first_nudge: ["assigned"], second_nudge: ["assigned", "in_progress", "revision_requested"], overdue: ["assigned"],
  overdue_guardian: ["assigned"], blocked_guardian: ["blocked"],
};

export async function staleReminder(env: Env, row: { idem_key: string; channel?: string; chat_id: string; school_id: string | null }): Promise<string | null> {
  if (!row.idem_key.startsWith("remind:") || !row.school_id) return null;
  const [, workItemId, rule] = row.idem_key.split(":"); // remind:<workItem>:<rule>:<slot ISO, has colons>:<chat>
  const slot = row.idem_key.slice(`remind:${workItemId}:${rule}:`.length, row.idem_key.lastIndexOf(":")); // the due date it was about
  const want = STILL[rule!];
  if (!want) return null;
  const w = await env.DB.prepare(`SELECT w.state, w.student_id AS studentId, a.state AS assignmentState, a.due_at AS dueAt FROM work_items w
    JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id WHERE w.id = ? AND w.school_id = ?`)
    .bind(workItemId, row.school_id).first<{ state: WorkState; studentId: string; assignmentState: string; dueAt: number }>();
  if (!w || w.assignmentState !== "published") return "assignment_closed";
  if (slot !== new Date(w.dueAt).toISOString()) return "due_changed"; // the new date has its own reminders
  if (!want.includes(w.state)) return `work_${w.state}`;
  if (rule!.endsWith("_guardian")) {
    const ok = await env.DB.prepare(`SELECT 1 AS x FROM student_guardians g JOIN channel_identities ci ON ${actsAs(env)} = g.guardian_id AND ci.channel = ? AND ci.school_id = g.school_id
      WHERE g.student_id = ? AND g.school_id = ? AND g.opted_in_at IS NOT NULL AND g.messages_paused_at IS NULL AND ci.channel_user_id = ?`).bind(row.channel ?? "telegram", w.studentId, row.school_id, row.chat_id.replace(/^dm:/, "")).first();
    if (!ok) return "no_consent";
  }
  return null;
}
