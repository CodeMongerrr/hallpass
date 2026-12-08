// Commands with one fixed answer, run before the classifier: /mywork and /status. The bot suggests them in its own
// menus and replies, so they must always work, with no model in the way. Scoped by the person's links, never by text.
import type { Actor, Role } from "@hallpass/core";

// What to suggest after "I didn't catch that", by role: only commands that person can use.
export const HINT: Record<Role, string> = {
  student: "Try /mywork, /stuck or /submit.", teacher: "Try /status, or /menu for everything.", coordinator: "Try /status, or /menu for everything.",
  admin: "Try /status, or /menu for everything.", guardian: "Try /digest, or /menu for everything.",
};

const STATE: Record<string, string> = { assigned: "not started", in_progress: "in progress", blocked: "waiting for help", submitted: "handed in", revision_requested: "needs revision" };
const when = (ms: number, tz: string) => new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(ms));

export async function myWork(env: Env, a: Actor, now = Date.now()): Promise<string> {
  if (a.role !== "student") return a.role === "guardian" ? "Your child's work is in their weekly update: send /digest." : "/mywork is for students. Send /status for your classes.";
  if (!a.studentId) return "I can't find your student record. Ask your teacher to check your invite.";
  const tz = (await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(a.schoolId).first<{ timezone: string }>())?.timezone ?? "Asia/Kolkata";
  const rows = (await env.DB.prepare(`SELECT a.title, a.subject, a.due_at AS dueAt, w.state FROM work_items w JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id
    WHERE w.student_id = ? AND w.school_id = ? AND a.state = 'published' AND w.state <> 'completed' ORDER BY a.due_at LIMIT 10`)
    .bind(a.studentId, a.schoolId).all<{ title: string; subject: string | null; dueAt: number; state: string }>()).results;
  if (!rows.length) return "Nothing open right now.";
  return `Your work (${rows.length}):\n${rows.map((r) => `- ${r.title}${r.subject ? ` (${r.subject})` : ""}: ${r.dueAt < now && ["assigned", "in_progress"].includes(r.state) ? "overdue" : `due ${when(r.dueAt, tz)}`}, ${STATE[r.state] ?? r.state}`).join("\n")}`;
}

export async function status(env: Env, a: Actor, now = Date.now()): Promise<string> {
  if (a.role === "student" || a.role === "guardian") return a.role === "student" ? "/status is for staff. Send /mywork for your work." : "/status is for staff. Send /digest for your child's week.";
  const scoped = a.role !== "admin";
  if (scoped && !a.classIds?.length) return "You have no classes yet. Your school admin adds you to a class.";
  const rows = (await env.DB.prepare(`SELECT c.name,
      (SELECT count(*) FROM assignments x WHERE x.class_id = c.id AND x.school_id = c.school_id AND x.state = 'published' AND x.due_at >= ?) AS open,
      (SELECT count(*) FROM work_items w JOIN assignments x ON x.id = w.assignment_id AND x.school_id = w.school_id WHERE x.class_id = c.id AND x.state = 'published' AND w.state = 'blocked') AS stuck,
      (SELECT count(*) FROM work_items w JOIN assignments x ON x.id = w.assignment_id AND x.school_id = w.school_id WHERE x.class_id = c.id AND x.state = 'published' AND w.state = 'submitted') AS toMark,
      (SELECT count(*) FROM work_items w JOIN assignments x ON x.id = w.assignment_id AND x.school_id = w.school_id WHERE x.class_id = c.id AND x.state = 'published' AND x.due_at < ? AND w.state IN ('assigned', 'in_progress')) AS overdue
    FROM classes c WHERE c.school_id = ?${scoped ? " AND c.id IN (SELECT value FROM json_each(?))" : ""} ORDER BY c.name LIMIT 40`)
    .bind(now, now, a.schoolId, ...(scoped ? [JSON.stringify(a.classIds)] : [])).all<{ name: string; open: number; stuck: number; toMark: number; overdue: number }>()).results;
  if (!rows.length) return "No classes yet.";
  return `${a.role === "admin" ? "School" : "Your classes"} right now:\n${rows.map((r) => `- ${r.name}: ${r.open} open, ${r.stuck} stuck, ${r.toMark} to mark, ${r.overdue} overdue`).join("\n")}`;
}
