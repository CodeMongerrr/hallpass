// Commands with one fixed answer, run before the classifier: /mywork and /status. The bot suggests them in its own
// menus and replies, so they must always work, with no model in the way. Scoped by the person's links, never by text.
import type { Actor, Role } from "@hallpass/core";
import { actsAs, personal } from "./persona";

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

// ---------- /channels: where a person's messages go, and unlinking (#85) ----------
// Only ever the person's own accounts. Choosing one moves future private messages there; nothing already sent moves.
// Unlinking removes this chat account's link only: past messages, work and records stay.

const NAME: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp", discord: "Discord" };
type Btn = { id: string; label: string };
type Own = { channel: string; id: string; main: number };

async function ownAccounts(env: Env, a: Actor): Promise<Own[]> {
  return (await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id, (${personal(env)}) AS main FROM channel_identities ci
    WHERE ${actsAs(env)} = ? AND ci.school_id = ? ORDER BY ci.channel`).bind(a.userId, a.schoolId).all<Own>()).results;
}

export async function channelsMenu(env: Env, a: Actor, here: { channel: string; id: string }): Promise<{ text: string; buttons: Btn[][] }> {
  const mine = await ownAccounts(env, a);
  const lines = mine.map((x) => `- ${NAME[x.channel] ?? x.channel}${x.channel === here.channel && x.id === here.id ? " (this chat)" : ` ending ${x.id.slice(-3)}`}${x.main ? ": your messages go here" : ""}`);
  const buttons: Btn[][] = [
    ...mine.filter((x) => !x.main).map((x) => [{ id: `p:route:prefer:${x.channel}`, label: `Send my messages to ${NAME[x.channel]}` }]),
    [{ id: `p:route:unlink:${here.channel}`, label: `Unlink this ${NAME[here.channel] ?? "chat"} account` }],
  ];
  return { text: `Your Hallpass accounts:\n${lines.join("\n")}\n\nReminders and updates go to one account. Private work (hand-ins, doubts, drafts) is always answered privately.`, buttons };
}

// Buttons from channelsMenu. Returns the reply and, for an unlink, its confirm buttons.
export async function onRoute(env: Env, a: Actor, here: { channel: string; id: string }, choice: string, correlationId: string): Promise<{ text: string; buttons?: Btn[][] }> {
  const m = /^(prefer|unlink|unlinkok|keep):(telegram|whatsapp|discord|x)$/.exec(choice);
  if (!m) return { text: "That button is out of date. Send /channels again." };
  const [, act, ch] = m;
  const mine = await ownAccounts(env, a);
  const audit = (action: string, detail: object) => env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
    VALUES (?, ?, ?, ?, 'user', ?, 'channel_identity', ?, 'ok', ?, ?)`).bind(crypto.randomUUID(), a.schoolId, correlationId, a.userId, action, ch, JSON.stringify(detail), Date.now()).run();
  if (act === "keep") return { text: "Kept. Nothing changed." };
  if (act === "prefer") {
    if (!mine.some((x) => x.channel === ch)) return { text: `You don't have a ${NAME[ch!]} account linked. Open your invite link there first.` };
    await env.DB.prepare(`UPDATE channel_identities SET preferred = (channel = ?) WHERE ${actsAs(env, "channel_identities")} = ? AND school_id = ?`).bind(ch, a.userId, a.schoolId).run();
    await audit("channel.prefer", { channel: ch });
    const wa = ch === "whatsapp" && !env.WHATSAPP_TEMPLATE ? " WhatsApp only lets the school write after you've messaged in the last 24 hours, so message the number now and then." : "";
    return { text: `Done. Your Hallpass messages go to ${NAME[ch!]} from now on. Messages already sent stay where they are.${wa}` };
  }
  // Unlink: only the account this message came from, so nobody can unlink an account from somewhere else.
  if (ch !== here.channel) return { text: `To unlink your ${NAME[ch!]} account, send /channels from ${NAME[ch!]}.` };
  const rest = mine.filter((x) => !(x.channel === here.channel && x.id === here.id));
  const after = rest.length ? `Your messages will go to ${NAME[rest[0]!.channel]} instead.` : "You won't get Hallpass messages in any chat; use the web app.";
  if (act === "unlink") return { text: `Unlink this ${NAME[ch]} account from Hallpass? You'll stop getting messages here. ${after} Past messages and your work stay. To link again you'll need a new invite from your school.`,
    buttons: [[{ id: `p:route:unlinkok:${ch}`, label: "Unlink" }, { id: "p:route:keep:x", label: "Keep it" }]] };
  const r = await env.DB.prepare(`DELETE FROM channel_identities WHERE channel = ? AND channel_user_id = ? AND school_id = ?`).bind(here.channel, here.id, a.schoolId).run();
  if (!r.meta.changes) return { text: "This account is already unlinked." };
  await audit("channel.unlink", { channel: ch, remaining: rest.length });
  return { text: `Unlinked. ${after} Past messages and your work stay.` };
}
