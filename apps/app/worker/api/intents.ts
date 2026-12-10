// Owner: Backend. Chat intents -> repo calls, with the same scoping as the web API.
// The inbound consumer resolves who and where; this file only decides what to do and what to say.
import { ruleClassify } from "@hallpass/ai";
import { AppError, ForbiddenError, MIN_CONFIDENCE, type Actor, type Envelope, type IntentResult } from "@hallpass/core";
import { heldNote } from "../channels/announce";
import { HINT, myWork } from "../channels/commands";
import { askWhich, handIn } from "../channels/handin";
import { audit } from "../channels/inbound";
import { enqueue } from "../channels/outbox";
import { actsAs, dest, personal } from "../channels/persona";
import { ackLatestInChat, digestForChat, quietMenu } from "../jobs/family-digest";
import { db as makeDb, type DB } from "@hallpass/db";
import { localParts } from "./tracker";
import { normName, repo, type Repo } from "./repo";
import type { Whereabouts } from "./types";

type Reply = (text: string, opts?: { dm?: boolean; buttons?: ({ id: string; label: string } | { url: string; label: string })[][] }) => Promise<void>;
// topicAssignmentId: the assignment whose forum topic or thread the message came from, set by the channel layer.
export type ChatCtx = { env: Env; envelope: Envelope; actor: Actor; reply: Reply; topicAssignmentId?: string; addressed?: boolean };
type Handler = (r: Repo, ctx: ChatCtx, ir: IntentResult) => Promise<void>;

const STATUS: Record<Whereabouts["status"], string> = { in_class: "teaching", free: "free", on_duty: "on duty", off_campus: "off campus", on_leave: "on leave", unknown: "not known right now" };

// Which of the student's open items "it" means: explicit ref, then the forum topic, then the only one.
async function pickWork(r: Repo, ctx: ChatCtx, ir: IntentResult, ask = true) {
  const open = await r.myOpenWork();
  const ref = ir.entities.assignmentRef;
  const byRef = ref ?? ctx.topicAssignmentId;
  const named = namedWorkCommand(ctx);
  let hits = named
    ? open.filter((w) => w.assignmentId === named[1]!.trim() || normName(w.title) === normName(named[1]!))
    : byRef ? open.filter((w) => w.assignmentId === byRef || normName(w.title).includes(normName(byRef))) : open;
  if (!named && !ref && ctx.envelope.chat.topicId) {
    const inTopic = open.filter((w) => w.topic === ctx.envelope.chat.topicId);
    if (inTopic.length) hits = inTopic;
  }
  if (hits.length === 1) return hits[0]!;
  if (!ask) return null;
  await ctx.reply(open.length ? `Which one do you mean? ${open.slice(0, 5).map((w) => `"${w.title}"`).join(", ")}` : "You have no open work right now.", { dm: true });
  return null;
}

const namedWorkCommand = (ctx: ChatCtx) => ctx.envelope.kind === "command"
  ? /^\/(?:stuck|submit)(?:@\w+)?\s+([^:\n]+):\s*([\s\S]+)$/i.exec(ctx.envelope.text?.trim() ?? "") : null;
const text = (ctx: ChatCtx, ir: IntentResult) => {
  const named = namedWorkCommand(ctx)?.[2]?.trim();
  if (named) return named;
  if (ir.entities.text !== undefined) return ir.entities.text;
  const raw = ctx.envelope.text ?? "";
  return ctx.envelope.kind === "command" ? raw.replace(/^\/\w+(@\w+)?\s*/, "").trim() : raw;
};

function feedback(decision: "revision" | "complete" | "comment"): Handler {
  return async (r, ctx, ir) => {
    const { assignmentRef, studentRef } = ir.entities;
    if (!assignmentRef || !studentRef) return ctx.reply("Tell me the student and the assignment, e.g. \"Riya, fractions: show working for Q3\".", { dm: true });
    const hits = await r.findWork(assignmentRef, studentRef);
    if (hits.length !== 1) return ctx.reply(hits.length ? "That matches more than one student or assignment; be more specific." : "I couldn't find that student's work in your classes.", { dm: true });
    const sub = await r.latestSubmission(hits[0]!.id);
    if (!sub) return ctx.reply(`${hits[0]!.name} hasn't submitted "${hits[0]!.title}" yet.`, { dm: true });
    await r.giveFeedback(sub.id, { decision, body: text(ctx, ir) || (decision === "complete" ? "Marked complete." : "Please revise.") });
    const held = await heldNote(ctx.env, ctx.actor.schoolId);
    await ctx.reply(`Sent to ${hits[0]!.name}: ${decision === "revision" ? "revision requested" : decision === "complete" ? "marked complete" : "comment added"}.${held ? ` ${held}` : ""}`, { dm: true });
  };
}

const HANDLERS: Partial<Record<IntentResult["intent"], Handler>> = {
  progress_update: async (r, ctx, ir) => {
    const w = await pickWork(r, ctx, ir);
    if (w) { await r.transitionWork(w.id, "progress"); await ctx.reply(`Noted: you're working on "${w.title}".`, { dm: true }); }
  },
  blocked_help: async (r, ctx, ir) => {
    const w = await pickWork(r, ctx, ir, false);
    if (!w) {
      const open = await r.myOpenWork();
      return open.length ? askWhich(ctx, open, { id: "hask", question: "Which one are you stuck on?" }) : ctx.reply("You have no open work right now.", { dm: true });
    }
    // A doubt is the one record of being stuck: the teacher's inbox, the student's home and chat all read it.
    const body = text(ctx, ir) || "I'm stuck.";
    // A second tap on the same picker button must not ask the teacher twice.
    const sent = await ctx.env.DB.prepare(`SELECT 1 AS x FROM doubts d JOIN doubt_messages m ON m.doubt_id = d.id AND m.school_id = d.school_id
        WHERE d.school_id = ? AND d.assignment_id = ? AND d.state = 'open' AND m.author_id = ? AND m.body = ?`)
      .bind(ctx.actor.schoolId, w.assignmentId, ctx.actor.userId, body).first();
    if (!sent) await r.createDoubt({ assignmentId: w.assignmentId, body }, "chat");
    await ctx.reply(`I've told your teacher you're stuck on "${w.title}". You won't get reminders for it until they reply.`, { dm: true });
  },
  // Receipts, the "which work?" choice and the once-per-file rule live in channels/handin.ts (#75).
  submission: async (r, ctx, ir) => {
    const w = await pickWork(r, ctx, ir, false);
    if (!w) return askWhich(ctx, await r.myOpenWork());
    const m = ctx.envelope.media;
    await handIn(ctx, r, w, { text: text(ctx, ir) || undefined, fileKey: m?.key, mime: m?.mime });
  },
  teacher_checkin: async (r, ctx, ir) => {
    // A typed command carries the room in its text; no model fills roomRef for it.
    const ref = ir.entities.roomRef ?? (ctx.envelope.kind === "command" ? ir.entities.text : undefined);
    if (!ref && ctx.envelope.location) {
      const res = await r.checkin({ status: "on_duty" }, "telegram_location");
      if (!("ignored" in res)) return ctx.reply("Checked in on campus.");
      if (res.ignored === "outside_duty_hours") return ctx.reply("Tracking is off outside duty hours, so I didn't record that.");
      // Told once; later location shares are dropped quietly.
      if (res.firstTime) {
        await ctx.reply("I didn't use your location: location sharing is off for you. Turn it on in Hallpass on the web, or check in by room with /here Lab 2.", { dm: true })
          .catch(async (err) => { await r.resetLocationNotice(); throw err; });
      }
      return;
    }
    const room = ref ? (await r.listRooms()).find((x) => normName(x.name) === normName(ref)) : undefined;
    if (!room) return ctx.reply(ref ? `I don't know a room called "${ref}".` : "Which room? e.g. /here Lab 2");
    const res = await r.checkin({ roomId: room.id, status: "in_room" }, "telegram_text");
    await ctx.reply("ignored" in res ? "Tracking is off outside duty hours, so I didn't record that." : `Checked in at ${room.name}.`);
  },
  where_is_teacher: async (r, ctx, ir) => {
    const ref = ir.entities.teacherRef;
    const t = ref ? (await r.listTeachers()).filter((x) => normName(x.name).includes(normName(ref.replace(/^(mr|mrs|ms|dr|sir|madam)\.?\s+/i, "")))) : [];
    if (t.length !== 1) return ctx.reply(t.length ? "More than one teacher matches; use their full name." : "Which teacher?");
    const w = await r.whereIs(t[0]!.id, new Date());
    if (!w) return ctx.reply("Teachers aren't tracked outside duty hours.");
    const rooms = await r.listRooms();
    const room = w.roomId ? rooms.find((x) => x.id === w.roomId)?.name : null;
    const src = w.source === "checkin" ? `checked in ${w.ageMinutes} min ago` : w.source === "timetable" ? "per timetable" : w.source === "leave" ? "leave reported" : "no check-in or timetable entry";
    await ctx.reply(`${w.name} is ${STATUS[w.status]}${room ? ` in ${room}` : ""}${w.until ? ` until ${w.until}` : ""} (${src}).`);
  },
  leave_request: async (r, ctx, ir) => {
    const tz = (await r.me()).school.timezone;
    // Leave is filed at once, so a day nobody named is asked for, never assumed.
    if (!ir.entities.dueAt) {
      const day = (n: number) => localParts(new Date(Date.now() + n * 86_400_000), tz).date;
      return ctx.reply("Which day will you be away?", { dm: true, buttons: [[{ id: `p:leave:${day(0)}`, label: "Today" }, { id: `p:leave:${day(1)}`, label: "Tomorrow" }]] });
    }
    const date = localParts(new Date(ir.entities.dueAt), tz).date;
    const covers = await r.requestLeave({ date });
    await ctx.reply(covers.length ? `Logged your leave for ${date}. ${covers.length} period(s) need cover; the coordinator will confirm.` : `Logged your leave for ${date}. You have no periods that day.`, { dm: true });
  },
  parent_digest_request: async (_r, ctx) => {
    if (ctx.actor.role !== "guardian") return ctx.reply("/digest is for families. Send /status or /mywork.", { dm: true });
    const m = await digestForChat(ctx.env, ctx.actor, ctx.envelope.correlationId);
    await ctx.reply(m.text, { dm: true, buttons: m.buttons });
  },
  escalation_ack: async (_r, ctx) => {
    if (ctx.actor.role !== "guardian") {
      if (ctx.addressed ?? ctx.envelope.chat.type === "private") await ctx.reply(`Noted. ${HINT[ctx.actor.role]}`, { dm: true });
      return;
    }
    const m = await ackLatestInChat(ctx.env, ctx.actor, ctx.envelope.correlationId);
    await ctx.reply(m.text, { dm: true, buttons: m.buttons });
  },
  parent_opt_in: async (_r, ctx) => {
    if (ctx.actor.role !== "guardian") return ctx.reply("Parents get updates through the invite link from their school.", { dm: true });
    const m = await quietMenu(ctx.env, ctx.actor, "status", ctx.envelope.correlationId);
    await ctx.reply(m.text, { dm: true, buttons: m.buttons });
  },
};
HANDLERS.resubmission = HANDLERS.submission;
HANDLERS.teacher_feedback = feedback("comment");
HANDLERS.revision_request = feedback("revision");
HANDLERS.completion_decision = feedback("complete");

export function chatRepo(env: Env, db: DB, actor: Actor, correlationId: string) {
  return repo(db, actor, {
    correlationId, actorKind: "agent", files: env.FILES,
    live: (e) => env.SCHOOL_LIVE.get(env.SCHOOL_LIVE.idFromName(actor.schoolId)).broadcast(e),
  });
}

// Self-harm, abuse, threats and the like: support first, never a command hint. A student's class teacher (or, with none
// linked, an admin) is told to check in. The message itself is not passed on.
async function onUnsafe(ctx: ChatCtx) {
  const { env, actor, envelope: e } = ctx;
  const to = actor.role === "student" ? await env.DB.prepare(`SELECT ci.channel, ci.channel_user_id AS id, s.name, c.name AS className, u.role
      FROM students s JOIN classes c ON c.id = s.class_id AND c.school_id = s.school_id
      JOIN users u ON u.school_id = s.school_id
      LEFT JOIN teacher_classes tc ON tc.teacher_id = u.id AND tc.class_id = s.class_id AND tc.school_id = s.school_id
      JOIN channel_identities ci ON ${actsAs(env)} = u.id AND ci.school_id = s.school_id AND ${personal(env)}
      WHERE s.id = ? AND s.school_id = ? AND (u.role = 'admin' OR (u.role = 'teacher' AND tc.teacher_id IS NOT NULL))
      ORDER BY u.role = 'admin', tc.subject IS NOT NULL, tc.rowid LIMIT 1`)
    .bind(actor.studentId ?? "", actor.schoolId).first<{ channel: string; id: string; name: string; className: string; role: string }>() : null;
  if (to) {
    await enqueue(env, { idemKey: `unsafe:${e.id}`, schoolId: actor.schoolId, correlationId: e.correlationId, channel: to.channel, chatId: dest(to).chatId,
      payload: { kind: "text", text: `Please check in with ${to.name} (${to.className}) today. They sent the Hallpass assistant a message that may be about their safety or someone else's. The message is not included here. If anyone is in immediate danger, call 112.` } });
  }
  await audit(env, e, actor.userId, "safety.concern", actor.role !== "student" ? "skipped" : to ? "ok" : "failed", { alerted: to?.role ?? null });
  const told = to ? `\nI've asked ${to.role === "admin" ? "a member of staff" : "your class teacher"} to check in with you.` : "";
  await ctx.reply(`I'm sorry, this sounds serious, and you don't have to handle it alone. Please talk to a trusted adult or a teacher now.\nTele-MANAS (free, India): 14416. Emergency: 112.${told}`, { dm: true });
}

// A student's text that never reaches the classifier (a command's text, an answer after Submit, a moved file's
// caption) gets the same support and alert, from the keyword rules alone. The caller still saves the work or doubt.
export async function flagUnsafe(ctx: ChatCtx) {
  if (ctx.actor.role === "student" && ruleClassify(ctx.envelope.text ?? "").intent === "unsafe") await onUnsafe(ctx);
}

// "Today" / "Tomorrow" under the leave question: p:leave:<date>. An old question never files a past day.
export async function onLeaveButton(ctx: ChatCtx, date: string) {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10); // a day's slack for the school's time zone
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= yesterday) return ctx.reply("That choice is out of date. Send /cover again.", { dm: true });
  await handleIntent(ctx, { intent: "leave_request", confidence: 1, entities: { dueAt: `${date}T12:00:00Z` }, missing: [], rationale: "date chosen" });
}

// Entry point for the inbound consumer. Permanent errors become a plain reply; retryable ones are rethrown.
export async function handleIntent(ctx: ChatCtx, ir: IntentResult) {
  if (ir.intent === "unsafe") return onUnsafe(ctx);
  const h = HANDLERS[ir.intent];
  if (!h || ir.confidence < MIN_CONFIDENCE) {
    // A student asking about their work in their own words gets the list, in their private chat only.
    if (ctx.actor.role === "student" && ctx.envelope.chat.type === "private" && /\b(home ?work|assignments?|due|pending)\b/i.test(ctx.envelope.text ?? ""))
      return ctx.reply(await myWork(ctx.env, ctx.actor), { dm: true });
    if (ctx.addressed ?? ctx.envelope.chat.type === "private") await ctx.reply(`I didn't catch that. ${HINT[ctx.actor.role]}`);
    return;
  }
  const r = chatRepo(ctx.env, makeDb(ctx.env.DB), ctx.actor, ctx.envelope.correlationId);
  try {
    await h(r, ctx, ir);
  } catch (err) {
    if (!(err instanceof AppError) || err.retryable) throw err;
    if (err instanceof ForbiddenError && err.message === "not_your_class") {
      const mine = (await r.listClasses()).filter((c) => ctx.actor.classIds?.includes(c.id)).map((c) => c.name);
      return ctx.reply(`That's not one of your classes. You teach ${mine.join(", ") || "no classes yet"}.`, { dm: true });
    }
    await ctx.reply(err instanceof ForbiddenError ? "You can't do that here." : `That didn't work: ${err.message.replace(/_/g, " ")}.`, { dm: true });
  }
}
