// Hand-ins from chat (#75). Every receipt is private, says the attempt, status and due date, and links to that exact
// attempt on the web hand-in page (UI's /student/submit/:workId?attempt=N). A file that doesn't say which work it is
// gets a choice from the student's own open work; the tap hands in the original message, once.
import { sha256Hex } from "@hallpass/channels";
import { AppError } from "@hallpass/core";
import { flagUnsafe } from "../api/intents";
import type { IntentCtx } from "./deps";

export type HandInRepo = {
  me(): Promise<{ school: { timezone: string } }>;
  myOpenWork(): Promise<Work[]>;
  submit(id: string, r: { text?: string; fileKey?: string; mime?: string }): Promise<{ attempt: number }>;
};
type Work = { id: string; assignmentId: string; title: string; dueAt: Date };
type Sub = { text?: string; fileKey?: string; mime?: string };

const when = (d: Date | number, tz: string) =>
  new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(d));
const kindOf = (mime: string) => (mime.startsWith("image/") ? "photo" : mime.startsWith("audio/") ? "voice note" : mime.startsWith("video/") ? "video" : "file");

export const receiptLink = (env: Env, workItemId: string, attempt?: number) => {
  const web = (env as { APP_URL?: string }).APP_URL;
  if (!web) return undefined;
  const suffix = attempt ? `?attempt=${attempt}` : "";
  return [[{ url: `${web}/student/submit/${workItemId}${suffix}`, label: attempt ? "See your hand-in" : "Hand in on the web" }]];
};

// Prompt when the student tapped Submit / chose an assignment without attaching a file or answer yet.
// Tagged with outbox key `handfor:<workItemId>:<inboundId>` so their next message/PDF submits straight to it.
export async function promptForSubmission(ctx: IntentCtx, w: Work) {
  return ctx.reply(
    `Send your PDF, photo, voice note, or typed answer for "${w.title}" (reply to this message or send it next).`,
    { dm: true, key: `handfor:${w.id}`, buttons: receiptLink(ctx.env, w.id) },
  );
}

// Once per file per work item: a redelivered message, a retry after a crash or a second tap finds the attempt it made.
export async function handIn(ctx: IntentCtx, r: HandInRepo, w: Work, sub: Sub) {
  if (!sub.text?.trim() && !sub.fileKey) return promptForSubmission(ctx, w);
  const tz = (await r.me()).school.timezone;
  const prev = sub.fileKey
    ? await ctx.env.DB.prepare(`SELECT attempt, created_at AS at FROM submissions WHERE work_item_id = ? AND school_id = ? AND file_key = ?`)
        .bind(w.id, ctx.actor.schoolId, sub.fileKey).first<{ attempt: number; at: number }>()
    : null;
  let attempt = prev?.attempt;
  if (!attempt) {
    try { attempt = (await r.submit(w.id, sub)).attempt; }
    catch (err) {
      // A second tap on a used picker, or work that has closed since: say so, never leave the message dead.
      if (!(err instanceof AppError) || err.retryable) throw err;
      return ctx.reply(`I couldn't hand that in for "${w.title}": it may already be handed in. Send /mywork to check.`, { dm: true });
    }
  }
  await ctx.reply([
    `Got it: "${w.title}" submitted (attempt ${attempt})${sub.mime ? ` with your ${kindOf(sub.mime)}` : ""}.`,
    `Received ${when(prev?.at ?? Date.now(), tz)}. Status: awaiting feedback. Due ${when(w.dueAt, tz)}.`,
    "You'll hear here when your teacher looks at it.",
  ].join("\n"), { dm: true, key: `handdone:${w.id}`, buttons: receiptLink(ctx.env, w.id, attempt) });
}

// The short work reference plus the original message id fit Telegram's 64-byte button limit.
const workRef = async (id: string) => (await sha256Hex(new TextEncoder().encode(id))).slice(0, 16);

// id "hand" hands the original message in; "hask" sends it to the teacher as a question.
export async function askWhich(ctx: IntentCtx, open: Work[], { id = "hand", question = "Which work is this for?" } = {}) {
  if (!open.length) return ctx.reply("You have no open work to hand this in for. If it's for something new, ask your teacher.", { dm: true });
  const tz = (await ctx.env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(ctx.actor.schoolId).first<{ timezone: string }>())?.timezone ?? "UTC";
  const buttons = await Promise.all(open.slice(0, 8).map(async (w) => [{ id: `p:${id}:${await workRef(w.id)}:${ctx.envelope.id}`, label: `${w.title} · due ${when(w.dueAt, tz)}`.slice(0, 60) }]));
  return ctx.reply(question, { dm: true, buttons });
}

export async function onHandInButton(ctx: IntentCtx, r: HandInRepo, choice: string, ask?: (w: Work, text: string | undefined) => Promise<unknown>) {
  const m = /^([0-9a-f]{16}|\d{1,2}):([\w-]{1,40})$/.exec(choice);
  if (!m) return ctx.reply("That choice is out of date. Send your work again.", { dm: true });
  // The original message must belong to this student on the same channel.
  const row = await ctx.env.DB.prepare(
    `SELECT envelope FROM inbound_messages WHERE id = ? AND channel = ? AND school_id = ?
     AND json_extract(envelope, '$.from.channelUserId') = ? AND json_extract(envelope, '$.from.userId') = ?`,
  ).bind(m[2], ctx.envelope.channel, ctx.actor.schoolId, ctx.envelope.from.channelUserId, ctx.actor.userId).first<{ envelope: string }>();
  if (!row) return ctx.reply("That message is no longer here. Send your work again.", { dm: true });
  const e = JSON.parse(row.envelope) as { text?: string; media?: { key: string; mime: string } };
  const open = await r.myOpenWork();
  let w: Work | undefined;
  if (/^\d{1,2}$/.test(m[1]!)) {
    w = open[Number(m[1])];
  } else {
    const choices = await Promise.all(open.map(async (item) => ({ item, ref: await workRef(item.id) })));
    const matches = choices.filter(({ ref }) => ref === m[1]);
    if (matches.length === 1) w = matches[0]!.item;
  }
  if (!w) return ctx.reply("Your work list changed. Send your work again.", { dm: true });
  const stripped = e.text?.replace(/^\/\w+(@\w+)?\s*/, "").trim() || undefined;
  if (ask) return ask(w, stripped);
  if (!stripped && !e.media) return promptForSubmission(ctx, w);
  return handIn(ctx, r, w, { text: stripped, fileKey: e.media?.key, mime: e.media?.mime });
}

// If the student recently chose an assignment via "Which work is this for?" (handfor:<workItemId>:...) and
// now sends a PDF, photo, voice note, or typed answer, submit directly to that chosen work item.
export async function maybePendingHandIn(ctx: IntentCtx, r: HandInRepo): Promise<boolean> {
  if (ctx.actor.role !== "student" || ctx.envelope.chat.type !== "private") return false;
  const e = ctx.envelope;
  if (e.kind === "command" || e.kind === "button") return false;
  const content = e.text?.trim() || undefined;
  if (!content && !e.media) return false;

  let workId: string | null = null;
  let quoted = false;
  if (e.replyToMessageId) {
    const rep = await ctx.env.DB.prepare(
      `SELECT idem_key AS k FROM outbox WHERE channel = ? AND chat_id = ? AND provider_message_id = ? AND idem_key LIKE 'handfor:%' LIMIT 1`,
    ).bind(e.channel, e.chat.id, e.replyToMessageId).first<{ k: string }>();
    const hit = rep && /^handfor:([^:]+):/.exec(rep.k);
    if (hit) { workId = hit[1]!; quoted = true; }
  }
  if (!workId) {
    const recent = await ctx.env.DB.prepare(
      `SELECT idem_key AS k FROM outbox WHERE channel = ? AND chat_id = ? AND created_at > ?
       AND (idem_key LIKE 'handfor:%' OR idem_key LIKE 'handdone:%') ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).bind(e.channel, e.chat.id, Date.now() - 15 * 60_000).first<{ k: string }>();
    const hit = recent && /^handfor:([^:]+):/.exec(recent.k);
    if (hit) workId = hit[1]!;
  }
  if (!workId) return false;
  const w = (await r.myOpenWork()).find((x) => x.id === workId);
  if (!w) return false;
  await flagUnsafe(ctx);
  // A question typed after the prompt is not quietly recorded as the answer. Replying to the prompt still submits.
  if (!quoted && !e.media && content?.endsWith("?")) {
    const ref = await workRef(w.id);
    await ctx.reply(`Is that your answer for "${w.title}", or a question?`, { dm: true, buttons: [[{ id: `p:hand:${ref}:${e.id}`, label: "Submit as answer" }, { id: `p:hask:${ref}:${e.id}`, label: "Ask my teacher" }]] });
    return true;
  }
  await handIn(ctx, r, w, { text: content, fileKey: e.media?.key, mime: e.media?.mime });
  return true;
}
