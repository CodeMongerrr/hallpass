// Assignment drafts in chat (#68). A teacher's "Set 7-B fractions practice for Friday" becomes a brief: the same
// persisted, versioned record the web edits (Backend's briefs, #66). Chat only ever acts on a brief through the
// repo, as the teacher, at the version the teacher saw:
//   - the draft message carries the brief id and version (in its buttons, and in its outbox key, which is how a
//     reply to it is bound back), so a tap or an answer on an old version is refused and the current draft is shown;
//   - one question at a time; the teacher answers by replying to the draft message;
//   - Publish publishes once (a second tap finds it published) and the class and students hear at once.
// Cancelling a published assignment, or moving its due date, asks first, with who is told and what stays.
// A brief sent as a photo or PDF in a private chat is read the same way (Backend's brief reader gets the file).
import { AppError, ConflictError, ForbiddenError, ValidationError, isRetryable, type Actor, type IntentResult } from "@hallpass/core";
import { db as makeDb } from "@hallpass/db";
import { chatRepo } from "../api/intents";
import { normName } from "../api/repo";
import type { Brief, BriefField } from "../api/types";
import { announceAssignment, heldNote, notifyCancelled, quietNow } from "./announce";
import { deps, type IntentCtx } from "./deps";
import { enqueue } from "./outbox";
import { actsAs, dest, personal } from "./persona";

type Repo = ReturnType<typeof chatRepo>;
const repoFor = (ctx: IntentCtx) => chatRepo(ctx.env, makeDb(ctx.env.DB), ctx.actor, ctx.envelope.correlationId);
const when = (iso: string, tz: string) => new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
const val = (b: Brief, f: BriefField) => { const x = b.fields[f]; const v = x?.value ?? x?.suggested; return typeof v === "string" && v.trim() ? v : null; };
const DRAFT_KEY = "draft:"; // outbox idem key: draft:<briefId>:<version>:<inbound id>

// The extractor reads a brief's fields from its text, and from the file itself when there is one (seams in deps).
async function readBrief(r: Repo, ctx: IntentCtx, id: string) {
  const tz = (await r.me()).school.timezone;
  const { correlationId } = ctx.envelope, { schoolId } = ctx.actor;
  return r.readBrief(id, (file) => deps.fileToText(ctx.env, file, correlationId, schoolId), (input) => deps.readBrief(ctx.env, input, tz, correlationId, schoolId));
}

async function summary(ctx: IntentCtx, r: Repo, b: Brief, lead = "") {
  const cls = (await r.listClasses()).find((c) => c.id === b.classId)?.name ?? "the class";
  const n = (await ctx.env.DB.prepare(`SELECT count(*) AS n FROM students WHERE school_id = ? AND class_id = ?`).bind(ctx.actor.schoolId, b.classId).first<{ n: number }>())?.n ?? 0;
  const due = val(b, "dueAt");
  const open = b.questions.find((q) => !q.answered);
  const lines = [
    lead,
    `Draft for ${cls}: ${val(b, "title") ?? "(no title yet)"}`,
    `Due: ${due ? when(due, b.timezone) : "not set"}`,
    `For: the whole class (${n} student${n === 1 ? "" : "s"})`,
    b.state === "failed" ? "I couldn't read this one. Discard it and send the homework again in one message." :
    b.state === "needs_input" && open ? `One question: ${open.question}\nReply to this message with the answer.` :
    b.state === "ready" ? "Ready to publish. To change something, reply to this message, e.g. \"due Monday 9 am\" or \"title: Ratio practice\"." : "",
  ].filter(Boolean);
  const v = b.version;
  const web = (ctx.env as { APP_URL?: string }).APP_URL;
  const buttons = [[
    ...(b.state === "ready" ? [{ id: `p:draft:${b.id}:${v}:publish`, label: "Publish" }] : []),
    { id: `p:draft:${b.id}:${v}:discard`, label: "Discard draft" },
  ], ...(web ? [[{ url: `${web}/teacher/work/review/${b.id}`, label: "Review on the web" }]] : [])];
  return ctx.reply(lines.join("\n"), { dm: true, buttons, key: `${DRAFT_KEY}${b.id}:${v}` });
}

// A permanent refusal becomes a plain reply; anything retryable goes back to the queue.
async function safely(ctx: IntentCtx, run: () => Promise<unknown>) {
  try { await run(); }
  catch (err) {
    if (!(err instanceof AppError) || isRetryable(err)) throw err;
    if (err instanceof ForbiddenError) return ctx.reply("You can't do that for this class.", { dm: true });
    return ctx.reply(`That didn't work: ${err.message.replace(/_/g, " ")}.`, { dm: true });
  }
}

// ---------- starting a draft ----------

async function myClasses(ctx: IntentCtx, r: Repo) {
  const all = await r.listClasses();
  return ctx.actor.role === "admin" ? all : all.filter((c) => ctx.actor.classIds?.includes(c.id));
}
const bare = (s: string) => normName(s.replace(/\b(class|grade|std|section)\b/gi, ""));

type File = { bytes: ArrayBuffer };
export async function startDraft(ctx: IntentCtx, ir: IntentResult, text: string, classId?: string, file?: File) {
  const r = repoFor(ctx);
  const mine = (await myClasses(ctx, r)).sort((a, b) => a.id.localeCompare(b.id));
  if (!text.trim() && !file) return ctx.reply(`Tell me the homework in one message, e.g. "Set ${mine[0]?.name ?? "7-B"} fractions practice for Friday".`, { dm: true });
  if (!mine.length) return ctx.reply("You have no classes yet. Your school admin adds you to a class.", { dm: true });
  let cls = classId ? mine.find((c) => c.id === classId)
    : ctx.envelope.chat.classId ? mine.find((c) => c.id === ctx.envelope.chat.classId) : undefined;
  if (!cls && ir.entities.classRef) cls = mine.find((c) => bare(c.name) === bare(ir.entities.classRef!));
  if (!cls && !ir.entities.classRef && mine.length === 1) cls = mine[0];
  if (!cls) {
    // An unknown class, or one that isn't theirs, gets the same safe prompt: their own classes to choose from.
    const lead = ir.entities.classRef ? `I can't find "${ir.entities.classRef}" among your classes.` : "Which class is this for?";
    return ctx.reply(`${lead} Choose one:`, { dm: true, buttons: [mine.slice(0, 8).map((c, i) => ({ id: `p:dcls:${i}:${ctx.envelope.id}`, label: c.name }))] });
  }
  await safely(ctx, async () => {
    const doc = file ? await r.uploadDocument(cls.id, file) : null;
    const b = await r.createBrief(doc ? { classId: cls.id, documentId: doc.id } : { classId: cls.id, text: text.trim().slice(0, 20_000) });
    await summary(ctx, r, await readBrief(r, ctx, b.id));
  });
}

// "Which class?" answered: the original message is read back from the inbound row, and only for the same person.
async function onClassChoice(ctx: IntentCtx, choice: string) {
  const m = /^(\d{1,2}):([\w-]{1,40})$/.exec(choice);
  if (!m) return;
  const row = await ctx.env.DB.prepare(`SELECT envelope FROM inbound_messages WHERE id = ? AND channel = ? AND json_extract(envelope, '$.from.channelUserId') = ?`)
    .bind(m[2], ctx.envelope.channel, ctx.envelope.from.channelUserId).first<{ envelope: string }>();
  if (!row) return ctx.reply("That message is no longer here. Send the homework again.", { dm: true });
  const original = JSON.parse(row.envelope) as { text?: string; media?: { key: string } };
  const mine = (await myClasses(ctx, repoFor(ctx))).sort((a, b) => a.id.localeCompare(b.id));
  const cls = mine[Number(m[1])];
  if (!cls) return ctx.reply("Your classes changed. Send the homework again.", { dm: true });
  // A replayed tap finds the brief it already made instead of making a second one.
  const made = await ctx.env.DB.prepare(`SELECT 1 AS x FROM audit_events WHERE correlation_id = ? AND action = 'brief.create'`).bind(ctx.envelope.correlationId).first();
  if (made) return;
  // A file brief: its bytes are already in R2 from when it arrived.
  const obj = original.media?.key ? await ctx.env.FILES.get(original.media.key) : null;
  return startDraft(ctx, { intent: "create_assignment", confidence: 1, entities: {}, missing: [], rationale: "class chosen" }, stripCommand(original.text ?? ""), cls.id,
    obj ? { bytes: await obj.arrayBuffer() } : undefined);
}

export const stripCommand = (t: string) => t.replace(/^\/\w+(@\w+)?\s*/, "");

// ---------- answering and changing: a reply to the draft message ----------

// "Is it right?" is answered "yes": that keeps the suggested value, it is never the value itself.
const YES = /^(yes|yeah|yep|ok|okay|correct|haan)([\s,]+(it|that|this)('s| is)?)?([\s,]+(right|correct|fine|good))?[\s.!]*$/i;

// The draft this message replies to, if it is one of ours in this person's own chat. A bare "yes" needs no reply
// gesture: it goes to the draft sent here in the last hour.
async function boundDraft(ctx: IntentCtx) {
  const e = ctx.envelope;
  if (e.chat.type !== "private" || (!e.replyToMessageId && !YES.test(e.text?.trim() ?? ""))) return null;
  const q = `SELECT idem_key AS k FROM outbox WHERE channel = ? AND chat_id = ? AND idem_key LIKE '${DRAFT_KEY}%'`;
  const r = e.replyToMessageId
    ? await ctx.env.DB.prepare(`${q} AND provider_message_id = ?`).bind(e.channel, e.chat.id, e.replyToMessageId).first<{ k: string }>()
    : await ctx.env.DB.prepare(`${q} AND created_at > ? ORDER BY created_at DESC LIMIT 1`).bind(e.channel, e.chat.id, Date.now() - 3_600_000).first<{ k: string }>();
  const m = r && /^draft:([\w-]+):(\d+):/.exec(r.k);
  return m ? { id: m[1]!, version: Number(m[2]) } : null;
}

const FIELD_PREFIX: [RegExp, BriefField][] = [[/^(due|deadline)\b[:\s]*/i, "dueAt"], [/^title\b[:\s]*/i, "title"], [/^subject\b[:\s]*/i, "subject"], [/^(instructions?|details?)\b[:\s]*/i, "instructions"]];

export async function onDraftReply(ctx: IntentCtx): Promise<boolean> {
  if (await onMoveReply(ctx)) return true;
  const bound = await boundDraft(ctx);
  if (!bound || !ctx.envelope.text?.trim()) return false;
  const r = repoFor(ctx);
  // An unprompted "yes" only counts while that draft is still asking something.
  if (!ctx.envelope.replyToMessageId && (await r.getBrief(bound.id)).state !== "needs_input") return false;
  await safely(ctx, async () => {
    const b = await r.getBrief(bound.id);
    if (b.state === "published" || b.state === "rejected" || b.state === "expired") return ctx.reply(`This draft is ${b.state === "rejected" ? "discarded" : b.state}. Start a new one with /assign.`, { dm: true });
    if (b.version !== bound.version) return summary(ctx, r, b, "This draft changed since that message (on the web or in another reply). Here it is now:");
    let text = ctx.envelope.text!.trim();
    let field = FIELD_PREFIX.find(([re]) => re.test(text))?.[1];
    if (field) text = text.replace(FIELD_PREFIX.find(([, f]) => f === field)![0], "");
    else field = b.questions.find((q) => !q.answered)?.field as BriefField | undefined;
    if (!field || !["title", "subject", "dueAt", "instructions"].includes(field)) return ctx.reply("Which detail? Start your reply with \"due\", \"title:\" or \"subject:\".", { dm: true });
    let value: string | null = text.slice(0, 20_000);
    if (YES.test(text)) {
      value = val(b, field);
      if (!value) return ctx.reply("I don't have a suggestion for that one. Reply with the value itself.", { dm: true });
    } else if (field === "dueAt") {
      // A date in the teacher's words, read in the school's time zone by the same extractor as the brief.
      const tz = (await r.me()).school.timezone;
      const x = await deps.readBriefText(ctx.env, `Due: ${text}`, tz, ctx.envelope.correlationId, ctx.actor.schoolId);
      value = ((x.fields as { dueAt?: { value?: unknown } }).dueAt?.value as string | null) ?? null;
      if (!value) return ctx.reply("I couldn't read a date from that. Reply with something like \"Friday 5 pm\".", { dm: true });
    }
    try { await summary(ctx, r, await r.updateBrief(b.id, { version: b.version, values: { [field]: value } })); }
    catch (err) {
      if (err instanceof ValidationError && /future/.test(err.message)) return ctx.reply("That date has already passed. Reply with a later one.", { dm: true });
      if (err instanceof ConflictError) return summary(ctx, r, await r.getBrief(b.id), "This draft changed while you were answering. Here it is now:");
      throw err;
    }
  });
  return true;
}

// ---------- buttons ----------

export async function onDraftButton(ctx: IntentCtx, proposalId: string, choice: string): Promise<boolean> {
  if (proposalId === "dcls") { await onClassChoice(ctx, choice); return true; }
  if (proposalId === "acancel") { await onCancelButton(ctx, choice); return true; }
  if (proposalId === "amove") { await onMoveButton(ctx, choice); return true; }
  if (proposalId !== "draft") return false;
  const m = /^([\w-]{1,40}):(\d{1,6}):(publish|discard)$/.exec(choice);
  if (!m) return true;
  const [, id, v, act] = m;
  const r = repoFor(ctx);
  await safely(ctx, async () => {
    const b = await r.getBrief(id!);
    if (b.state === "published") return ctx.reply("Already published.", { dm: true });
    if (b.state === "rejected" || b.state === "expired") return ctx.reply(`This draft is ${b.state === "rejected" ? "discarded" : "expired"}. Start a new one with /assign.`, { dm: true });
    if (b.version !== Number(v)) return summary(ctx, r, b, "This draft changed since that message. Here it is now:");
    if (act === "discard") { await r.rejectBrief(b.id); return ctx.reply("Draft discarded. Nothing was sent.", { dm: true }); }
    try {
      const { assignment } = await r.approveBrief(b.id, { version: b.version });
      await announceAssignment(ctx.env, ctx.actor.schoolId, assignment.id, Date.now(), ctx.envelope.correlationId); // idempotent with the Ticker's catch-up
      return ctx.reply(`Published "${assignment.title}". ${await heldNote(ctx.env, ctx.actor.schoolId) ?? "The class and each student get it now."}`, { dm: true });
    } catch (err) {
      if (err instanceof ValidationError && /future/.test(err.message)) return ctx.reply("The due date has passed. Reply to the draft with a new one, e.g. \"due Monday 9 am\".", { dm: true });
      if (err instanceof ValidationError || err instanceof ConflictError) return summary(ctx, r, await r.getBrief(b.id), "This draft isn't ready to publish:");
      throw err;
    }
  });
  return true;
}

// ---------- cancelling a published assignment ----------

type Open = { id: string; title: string; classId: string; className: string; dueAt: number };
async function findOpen(ctx: IntentCtx, ref: string | undefined): Promise<Open[]> {
  const a = ctx.actor;
  const rows = (await ctx.env.DB.prepare(`SELECT a.id, a.title, a.class_id AS classId, c.name AS className, a.due_at AS dueAt FROM assignments a JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id
    WHERE a.school_id = ? AND a.state = 'published'${a.role === "admin" ? "" : " AND a.class_id IN (SELECT value FROM json_each(?))"} ORDER BY a.due_at LIMIT 50`)
    .bind(a.schoolId, ...(a.role === "admin" ? [] : [JSON.stringify(a.classIds ?? [])])).all<Open>()).results;
  if (ctx.topicAssignmentId) return rows.filter((x) => x.id === ctx.topicAssignmentId);
  if (!ref) return rows;
  const want = normName(ref);
  return rows.filter((x) => normName(x.title).includes(want) || want.includes(normName(x.title)));
}

export async function startCancel(ctx: IntentCtx, ir: IntentResult) {
  const tz = (await repoFor(ctx).me()).school.timezone;
  const hits = await findOpen(ctx, ir.entities.assignmentRef);
  const label = (x: Open) => `${x.title} · ${x.className} · due ${when(new Date(x.dueAt).toISOString(), tz)}`;
  if (!hits.length) return ctx.reply(ir.entities.assignmentRef ? `I can't find a published assignment called "${ir.entities.assignmentRef}" in your classes.` : "You have no published assignments to cancel.", { dm: true });
  if (hits.length > 1) return ctx.reply("Which one?", { dm: true, buttons: hits.slice(0, 8).map((x) => [{ id: `p:acancel:${x.id}:ask`, label: label(x).slice(0, 60) }]) });
  return confirmCancel(ctx, hits[0]!.id, tz);
}

async function confirmCancel(ctx: IntentCtx, id: string, tz?: string) {
  const r = repoFor(ctx);
  const a = await r.getAssignment(id); // checks the teacher may see it
  const done = a.work.filter((w) => ["submitted", "revision_requested", "completed"].includes(w.state)).length;
  const zone = tz ?? (await r.me()).school.timezone;
  return ctx.reply([
    `Cancel "${a.title}" (due ${when(a.dueAt, zone)})?`,
    `- ${a.work.length} student${a.work.length === 1 ? "" : "s"} will be told it's cancelled.`,
    `- ${done ? `${done} handed-in piece${done === 1 ? "" : "s"} of work stay${done === 1 ? "s" : ""} readable.` : "Nothing has been handed in yet."}`,
    "- Reminders for it stop.",
  ].join("\n"), { dm: true, buttons: [[{ id: `p:acancel:${id}:yes`, label: "Cancel assignment" }, { id: `p:acancel:${id}:no`, label: "Keep it" }]] });
}

async function onCancelButton(ctx: IntentCtx, choice: string) {
  const m = /^([\w-]{1,48}):(ask|yes|no)$/.exec(choice);
  if (!m) return;
  const [, id, act] = m;
  if (act === "no") return ctx.reply("Kept. Nothing changed.", { dm: true });
  const r = repoFor(ctx);
  await safely(ctx, async () => {
    if (act === "ask") return confirmCancel(ctx, id!);
    const a = await r.getAssignment(id!);
    if (a.state === "cancelled") return ctx.reply("Already cancelled.", { dm: true });
    await r.transitionAssignment(id!, "cancel");
    const n = await notifyCancelled(ctx.env, ctx.actor.schoolId, id!, ctx.envelope.correlationId);
    return ctx.reply(`Cancelled "${a.title}". ${n} student${n === 1 ? "" : "s"} told.`, { dm: true });
  });
}

// ---------- moving a published due date ----------

const MOVE_KEY = "move:"; // outbox idem key of "What's the new due date?": move:<assignmentId>:<inbound id>

export async function startMove(ctx: IntentCtx, ir: IntentResult) {
  const tz = (await repoFor(ctx).me()).school.timezone;
  const hits = await findOpen(ctx, ir.entities.assignmentRef);
  const label = (x: Open) => `${x.title} · ${x.className} · due ${when(new Date(x.dueAt).toISOString(), tz)}`;
  if (!hits.length) return ctx.reply(ir.entities.assignmentRef ? `I can't find a published assignment called "${ir.entities.assignmentRef}" in your classes.` : "You have no published assignments to change.", { dm: true });
  const to = ir.entities.dueAt && Date.parse(ir.entities.dueAt) ? Math.round(Date.parse(ir.entities.dueAt) / 60_000) : null;
  if (hits.length > 1) return ctx.reply("Which one?", { dm: true, buttons: hits.slice(0, 8).map((x) => [{ id: `p:amove:${x.id}:${to ?? 0}:ask`, label: label(x).slice(0, 60) }]) });
  return to ? confirmMove(ctx, hits[0]!.id, to) : askDate(ctx, hits[0]!.id);
}

async function askDate(ctx: IntentCtx, id: string) {
  const a = await repoFor(ctx).getAssignment(id);
  return ctx.reply(`What's the new due date for "${a.title}"? Reply to this message, e.g. "Monday 9 am".`, { dm: true, key: `${MOVE_KEY}${id}` });
}

// The new date as a reply to "What's the new due date?", read in the school's time zone.
async function onMoveReply(ctx: IntentCtx): Promise<boolean> {
  const e = ctx.envelope;
  if (e.chat.type !== "private" || !e.replyToMessageId || !e.text?.trim()) return false;
  const row = await ctx.env.DB.prepare(`SELECT idem_key AS k FROM outbox WHERE channel = ? AND chat_id = ? AND provider_message_id = ? AND idem_key LIKE '${MOVE_KEY}%'`)
    .bind(e.channel, e.chat.id, e.replyToMessageId).first<{ k: string }>();
  const id = row && /^move:([\w-]+):/.exec(row.k)?.[1];
  if (!id) return false;
  await safely(ctx, async () => {
    const tz = (await repoFor(ctx).me()).school.timezone;
    const x = await deps.readBriefText(ctx.env, `Due: ${e.text!.trim()}`, tz, e.correlationId, ctx.actor.schoolId);
    const due = (x.fields as { dueAt?: { value?: unknown } }).dueAt?.value;
    if (typeof due !== "string" || !Date.parse(due)) return ctx.reply("I couldn't read a date from that. Reply with something like \"Monday 9 am\".", { dm: true });
    if (Date.parse(due) <= Date.now()) return ctx.reply("That date has already passed. Reply with a later one.", { dm: true });
    return confirmMove(ctx, id, Math.round(Date.parse(due) / 60_000));
  });
  return true;
}

async function confirmMove(ctx: IntentCtx, id: string, toMin: number) {
  const r = repoFor(ctx);
  const a = await r.getAssignment(id);
  const tz = (await r.me()).school.timezone;
  const toIso = new Date(toMin * 60_000).toISOString();
  if (toMin * 60_000 <= Date.now()) return ctx.reply("That date has already passed. Send the change again with a later date.", { dm: true });
  const told = a.work.filter((w) => w.state !== "completed").length;
  return ctx.reply([
    `Move "${a.title}" from ${when(a.dueAt, tz)} to ${when(toIso, tz)}?`,
    `- ${told} student${told === 1 ? "" : "s"} will be told the new date.`,
    "- Reminders follow the new date; any already queued for the old one are dropped.",
  ].join("\n"), { dm: true, buttons: [[{ id: `p:amove:${id}:${toMin}:yes`, label: "Move it" }, { id: `p:amove:${id}:0:no`, label: "Keep the date" }]] });
}

async function onMoveButton(ctx: IntentCtx, choice: string) {
  const m = /^([\w-]{1,48}):(\d{1,10}):(ask|yes|no)$/.exec(choice);
  if (!m) return;
  const [, id, min, act] = m;
  if (act === "no") return ctx.reply("Kept the date. Nothing changed.", { dm: true });
  const r = repoFor(ctx);
  await safely(ctx, async () => {
    if (act === "ask") return Number(min) ? confirmMove(ctx, id!, Number(min)) : askDate(ctx, id!);
    const toIso = new Date(Number(min) * 60_000).toISOString();
    const a = await r.getAssignment(id!);
    if (a.dueAt === toIso) return ctx.reply("Already moved.", { dm: true });
    const res = await r.rescheduleAssignment(id!, toIso);
    const n = await announceDue(ctx, id!, res.title, res.previousDueAt, toIso);
    return ctx.reply(`Moved "${res.title}" to ${when(toIso, (await r.me()).school.timezone)}. ${n} student${n === 1 ? "" : "s"} told.`, { dm: true });
  });
}

// Students who still have the work to do hear the new date once (key on the new date).
async function announceDue(ctx: IntentCtx, id: string, title: string, fromIso: string, toIso: string) {
  const tz = (await repoFor(ctx).me()).school.timezone;
  const kids = (await ctx.env.DB.prepare(`SELECT w.student_id AS studentId, ci.channel, ci.channel_user_id AS cid FROM work_items w
    JOIN students s ON s.id = w.student_id AND s.school_id = w.school_id
    JOIN channel_identities ci ON ${actsAs(ctx.env)} = s.user_id AND ci.school_id = s.school_id AND ${personal(ctx.env)}
    WHERE w.assignment_id = ? AND w.school_id = ? AND w.state <> 'completed'`).bind(id, ctx.actor.schoolId).all<{ studentId: string; channel: string; cid: string }>()).results;
  // A "New work" message still held for the morning is rewritten with the new date.
  await ctx.env.DB.prepare(`UPDATE outbox SET payload = json_set(payload, '$.text', replace(json_extract(payload, '$.text'), ?, ?)) WHERE school_id = ? AND status = 'pending' AND idem_key LIKE ?`)
    .bind(`due ${when(fromIso, tz)}.`, `due ${when(toIso, tz)}.`, ctx.actor.schoolId, `assigned:${id}:%`).run();
  const notBefore = await quietNow(ctx.env, ctx.actor.schoolId);
  for (const k of kids) await enqueue(ctx.env, { idemKey: `due-moved:${id}:${toIso}:${k.studentId}`, schoolId: ctx.actor.schoolId, correlationId: ctx.envelope.correlationId, channel: k.channel, chatId: dest({ channel: k.channel, id: k.cid }).chatId, notBefore,
    payload: { kind: "text", text: `New date for "${title}": due ${when(toIso, tz)} (was ${when(fromIso, tz)}).` } });
  return kids.length;
}

// Who may draft and cancel in chat: staff who can create assignments.
export const drafts = (a: Actor) => a.role === "teacher" || a.role === "admin";
