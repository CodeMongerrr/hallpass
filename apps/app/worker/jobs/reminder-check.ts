// Rechecked just before a queued reminder goes out (outbox deliver): a message held overnight, or approved and then
// queued, is dropped if the work it is about has moved on or the family withdrew consent. Returns why to suppress it,
// or null to send. Reminders, and other private messages that can be held and then overtaken; the rest always go.
import type { WorkState } from "@hallpass/core";
import { actsAs } from "../channels/persona";

const STILL: Record<string, WorkState[]> = {
  first_nudge: ["assigned"], second_nudge: ["assigned", "in_progress", "revision_requested"], overdue: ["assigned"],
  overdue_guardian: ["assigned"], blocked_guardian: ["blocked"],
};

export async function staleReminder(env: Env, row: { idem_key: string; channel?: string; chat_id: string; school_id: string | null }): Promise<string | null> {
  if (!row.school_id) return null;
  if (!row.idem_key.startsWith("remind:")) return staleNotice(env, row.idem_key, row.school_id);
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

// Keys: assigned:<assignment>:<student>, due-moved:<assignment>:<ISO>:<student>, doubt-new:<doubt>:<teacher>,
// cover:<request>:<teacher>, room:<slot>:<date>:<changed at, ms>:<teacher>.
async function staleNotice(env: Env, key: string, schoolId: string): Promise<string | null> {
  const [kind, id, third, fourth] = key.split(":");
  const one = <T>(q: string, ...p: unknown[]) => env.DB.prepare(q).bind(...p).first<T>();
  if (kind === "assigned" || kind === "due-moved") {
    const a = await one<{ state: string; dueAt: number }>(`SELECT state, due_at AS dueAt FROM assignments WHERE id = ? AND school_id = ?`, id, schoolId);
    if (a?.state !== "published") return "assignment_closed";
    return kind === "due-moved" && key.slice(`due-moved:${id}:`.length, key.lastIndexOf(":")) !== new Date(a.dueAt).toISOString() ? "due_changed" : null;
  }
  if (kind === "doubt-new") return (await one(`SELECT 1 AS x FROM doubts WHERE id = ? AND school_id = ? AND state = 'open'`, id, schoolId)) ? null : "doubt_handled";
  if (kind === "cover") return (await one(`SELECT 1 AS x FROM cover_requests WHERE id = ? AND school_id = ? AND state = 'assigned' AND cover_teacher_id = ?`, id, schoolId, third)) ? null : "cover_changed";
  if (kind === "room") return (await one(`SELECT 1 AS x FROM room_changes WHERE slot_id = ? AND date = ? AND created_at = ? AND school_id = ?`, id, third, Number(fourth), schoolId)) ? null : "room_changed";
  return null;
}
