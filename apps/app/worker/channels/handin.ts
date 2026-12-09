// Hand-ins from chat (#75). Every receipt is private, says the attempt, status and due date, and links to that exact
// attempt on the web hand-in page (UI's /student/submit/:workId?attempt=N). A file that doesn't say which work it is
// gets a choice from the student's own open work; the tap hands in the original message, once.
import type { IntentCtx } from "./deps";

type Repo = { me(): Promise<{ school: { timezone: string } }>; myOpenWork(): Promise<{ id: string; title: string; dueAt: Date }[]>;
  submit(id: string, r: { text?: string; fileKey?: string; mime?: string }): Promise<{ attempt: number }> };
type Work = { id: string; title: string; dueAt: Date };
type Sub = { text?: string; fileKey?: string; mime?: string };

const when = (d: Date | number, tz: string) => new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(d));
const kindOf = (mime: string) => (mime.startsWith("image/") ? "photo" : mime.startsWith("audio/") ? "voice note" : mime.startsWith("video/") ? "video" : "file");

export const receiptLink = (env: Env, workItemId: string, attempt: number) => {
  const web = (env as { APP_URL?: string }).APP_URL;
  return web ? [[{ url: `${web}/student/submit/${workItemId}?attempt=${attempt}`, label: "See your hand-in" }]] : undefined;
};

// Once per file per work item: a redelivered message, a retry after a crash or a second tap finds the attempt it made.
export async function handIn(ctx: IntentCtx, r: Repo, w: Work, sub: Sub) {
  const tz = (await r.me()).school.timezone;
  const prev = sub.fileKey ? await ctx.env.DB.prepare(`SELECT attempt, created_at AS at FROM submissions WHERE work_item_id = ? AND school_id = ? AND file_key = ?`)
    .bind(w.id, ctx.actor.schoolId, sub.fileKey).first<{ attempt: number; at: number }>() : null;
  const attempt = prev?.attempt ?? (await r.submit(w.id, sub)).attempt;
  await ctx.reply([
    `Got it: "${w.title}" submitted (attempt ${attempt})${sub.mime ? ` with your ${kindOf(sub.mime)}` : ""}.`,
    `Received ${when(prev?.at ?? Date.now(), tz)}. Status: awaiting feedback. Due ${when(w.dueAt, tz)}.`,
    "You'll hear here when your teacher looks at it.",
  ].join("\n"), { dm: true, buttons: receiptLink(ctx.env, w.id, attempt) });
}

// No clear assignment: choose from the student's own open work. Index + the original message id fit Telegram's 64 bytes.
export async function askWhich(ctx: IntentCtx, open: Work[]) {
  if (!open.length) return ctx.reply("You have no open work to hand this in for. If it's for something new, ask your teacher.", { dm: true });
  const tz = (await ctx.env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(ctx.actor.schoolId).first<{ timezone: string }>())?.timezone ?? "UTC";
  return ctx.reply("Which work is this for?", { dm: true, buttons: open.slice(0, 8).map((w, i) => [{ id: `p:hand:${i}:${ctx.envelope.id}`, label: `${w.title} · due ${when(w.dueAt, tz)}`.slice(0, 60) }]) });
}

export async function onHandInButton(ctx: IntentCtx, r: Repo, choice: string) {
  const m = /^(\d{1,2}):([\w-]{1,40})$/.exec(choice);
  if (!m) return;
  // The original message, and only from the same person on the same channel.
  const row = await ctx.env.DB.prepare(`SELECT envelope FROM inbound_messages WHERE id = ? AND channel = ? AND json_extract(envelope, '$.from.channelUserId') = ?`)
    .bind(m[2], ctx.envelope.channel, ctx.envelope.from.channelUserId).first<{ envelope: string }>();
  if (!row) return ctx.reply("That message is no longer here. Send your work again.", { dm: true });
  const e = JSON.parse(row.envelope) as { text?: string; media?: { key: string; mime: string } };
  const w = (await r.myOpenWork())[Number(m[1])];
  if (!w) return ctx.reply("Your work list changed. Send your work again.", { dm: true });
  return handIn(ctx, r, w, { text: e.text?.replace(/^\/\w+(@\w+)?\s*/, "").trim() || undefined, fileKey: e.media?.key, mime: e.media?.mime });
}
