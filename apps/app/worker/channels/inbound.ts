// Inbound consumer: claim -> resolve who and where (links only, never message text) -> link commands ->
// files to R2 -> classify -> handler. Unlinked people get onboarding only; their messages are redacted.
import { AppError, MIN_CONFIDENCE, can, isRetryable, UpstreamError, ValidationError, type Action, type Actor, type Envelope, type Role } from "@hallpass/core";
import { checkUpload, sha256Hex, MAX_UPLOAD_BYTES, ProviderError, type Inbound } from "@hallpass/channels";
import { deps, type IntentCtx, type Reply } from "./deps";
import { enqueue, tg, wa } from "./outbox";
import { setupGuild, syncRoles } from "./discord-guild";
import { actsAs, personaOn } from "./persona";
import { PERSONAS } from "../api/repo";
import { HINT, channelsMenu, myWork, onRoute, status } from "./commands";
import { briefingMenu, onBriefingButton } from "../jobs/briefing";
import { ackLatestInChat, digestForChat, onDigestButton, onEscalationButton, onQuietButton, quietMenu } from "../jobs/family-digest";
import { handIn, maybePendingHandIn, onHandInButton } from "./handin";
import { drafts, onDraftButton, onDraftReply, startCancel, startDraft, startMove, stripCommand } from "./drafts";
import { chatRepo, flagUnsafe, handleIntent, onLeaveButton } from "../api/intents";
import { db as makeDb } from "@hallpass/db";
import { LESSON_ASK, type AnsweredStatus } from "../jobs/lesson-prompt";

// rateOk: this message already passed the per-person cap; recorded so retries don't count it again.
type Meta = Omit<Inbound, "envelope"> & { rateOk?: boolean };
// Longer than the worst route: a 30 s download plus model calls with fallback. Finishing writes check the lease is still ours.
const LEASE_MS = 300_000;
export const MAX_INBOUND_ATTEMPTS = 5;
const LINK_ATTEMPTS_PER_HOUR = 5;

// What is kept of a message once it has been handled. The attempt counter still works (it matches "/start %"), but a
// code is never kept in plain text, and coordinates never are: a location is only used, while handling, to match a
// room (PLAN 5), so the stored row says "location" and nothing more.
const scrub = (e: Envelope, kept: boolean): Envelope => {
  const text = e.kind === "command" ? e.text?.replace(/^(\/(?:start|link))\s+\S+/, "$1 ***") : e.text;
  const { location: _drop, ...rest } = e;
  return kept ? { ...rest, text } : { ...rest, text: undefined, from: { channelUserId: e.from.channelUserId } };
};

export async function processInbound(env: Env, inboundId: string): Promise<"done" | "skipped" | "dead"> {
  const now = Date.now();
  const lease = now + LEASE_MS;
  const row = await env.DB.prepare(
    `UPDATE inbound_messages SET status = 'processing', attempts = attempts + 1, locked_until = ?
     WHERE id = ? AND (status IN ('received', 'failed') OR (status = 'processing' AND locked_until < ?))
     RETURNING envelope, meta, attempts`,
  ).bind(lease, inboundId, now).first<{ envelope: string; meta: string | null; attempts: number }>();
  if (!row) return "skipped"; // done, dead, or another delivery holds it

  const e = JSON.parse(row.envelope) as Envelope;
  const meta = JSON.parse(row.meta ?? "{}") as Meta;
  try {
    const kept = await route(env, e, meta, row.attempts >= MAX_INBOUND_ATTEMPTS);
    // Messages from people we do not know are not kept: drop text and name, keep ids for dedupe.
    // The Discord interaction token (a 15-minute credential) is not kept once the message is handled.
    await env.DB.prepare(`UPDATE inbound_messages SET status = 'done', school_id = ?, envelope = ?, error = NULL, locked_until = NULL,
        meta = json_remove(meta, '$.discord.token') WHERE id = ? AND locked_until = ?`)
      .bind(e.schoolId ?? null, JSON.stringify(scrub(e, kept)), inboundId, lease).run();
    return "done";
  } catch (err) {
    // A 4xx-type error will fail the same way again: park it as dead instead of looping.
    const permanent = !retryable(err);
    const status = permanent || row.attempts >= MAX_INBOUND_ATTEMPTS ? "dead" : "failed";
    // Dead rows of linked people keep their content so an admin can retry them from the dashboard (GET /ops/dead);
    // strangers' rows keep ids only. school_id makes them visible to that school. A twin that lost the lease writes nothing.
    await env.DB.prepare(`UPDATE inbound_messages SET status = ?, error = ?, locked_until = NULL, envelope = ?, school_id = ? WHERE id = ? AND locked_until = ?`)
      .bind(status, (err as Error)?.name ?? "Error", JSON.stringify(status === "dead" ? scrub(e, !!e.from.userId) : e), e.schoolId ?? null, inboundId, lease).run();
    // Discord shows "thinking..." until we answer; a dead row must not leave it spinning.
    if (status === "dead" && meta.discord?.token && !(err instanceof ModelGaveUp)) {
      await enqueue(env, { idemKey: `failed:${e.id}`, schoolId: e.schoolId ?? null, correlationId: e.correlationId, channel: "discord", chatId: e.chat.id,
        payload: { kind: "followup", token: meta.discord.token, text: "Something went wrong on our side. It's logged; please try again in a while." } }).catch(() => undefined);
    }
    // Telegram/WhatsApp have no spinner to clear, so a dead tap would look like a dead button: say so, once, in private chats.
    if (status === "dead" && !meta.discord && e.from.userId && e.chat.type === "private" && !(err instanceof ModelGaveUp)) {
      await enqueue(env, { idemKey: `failed:${e.id}`, schoolId: e.schoolId ?? null, correlationId: e.correlationId, channel: e.channel, chatId: e.chat.id,
        payload: { kind: "text", text: "That didn't go through on our side, and it's logged. Please send it again in a moment." } }).catch(() => undefined);
    }
    throw err; // the queue handler acks non-retryable errors and retries the rest
  }
}

// Provider errors know whether they are worth retrying (403 is not); everything else follows core's rule.
export const retryable = (err: unknown) => (err instanceof ProviderError ? err.retryable : isRetryable(err));

// Quick actions per role: the commands people use most, as one-tap buttons.
const QUICK: Partial<Record<Role, [cmd: string, label: string][]>> = {
  student: [["mywork", "My work"], ["stuck", "I'm stuck"], ["submit", "Submit"]],
  teacher: [["assign", "Set homework"], ["status", "Class status"], ["here", "Check in"], ["cover", "Report absence"]],
  guardian: [["digest", "This week"], ["quiet", "Pause messages"]],
  admin: [["status", "School status"]],
  coordinator: [["status", "School status"], ["cover", "Report absence"]],
};
const MENU_LABEL: Record<Role, string> = {
  student: "Student", teacher: "Teacher", guardian: "Family", coordinator: "Coordinator", admin: "School admin",
};
const menuButtons = (role: Role, includeHome = true) => [
  ...(QUICK[role] ?? []).map(([cmd, label]) => ({ id: `p:menu:${cmd}`, label })),
  ...(includeHome ? [{ id: "p:menu:menu", label: "Main menu" }] : []),
];
const menuRows = (role: Role, includeHome = true) => {
  const buttons = menuButtons(role, includeHome);
  return Array.from({ length: Math.ceil(buttons.length / 2) }, (_, i) => buttons.slice(i * 2, i * 2 + 2));
};

type Identity = { userId: string; schoolId: string; role: Role; personaUserId?: string | null };
type ClassChat = { schoolId: string; classId: string };

// Returns false when the message was ignored (unknown sender), so the caller redacts it.
// The model gave up for good (unreadable input, or still failing on the last attempt). The person has been told;
// the row goes dead so it is on the dashboard with a retry button, and the queue stops.
class ModelGaveUp extends AppError { readonly status = 503; readonly code = "model_failure"; }
export const MODEL_BUSY_REPLY = "I couldn't process that just now. Your message is saved and a teacher will see it.";
export const MODEL_UNREADABLE_REPLY = "I couldn't read that. Please send it again as plain text, a PDF or a clear photo.";

async function route(env: Env, e: Envelope, meta: Meta, lastTry = false): Promise<boolean> {
  const api = tg(env);
  let who = await env.DB.prepare(
    `SELECT u.id AS userId, u.school_id AS schoolId, u.role AS role, ci.persona_user_id AS personaUserId FROM channel_identities ci JOIN users u ON u.id = ${actsAs(env)}
     WHERE ci.channel = ? AND ci.channel_user_id = ?`,
  ).bind(e.channel, e.from.channelUserId).first<Identity>();
  const cc = e.chat.type === "group"
    ? await env.DB.prepare(`SELECT school_id AS schoolId, class_id AS classId FROM class_chats WHERE channel = ? AND chat_id = ?`).bind(e.channel, e.chat.id).first<ClassChat>()
    : null;
  // A Discord server belongs to one school once /hallpass setup has run; its non-class channels (staff room) count too.
  const dg = meta.discord?.guildId
    ? await env.DB.prepare(`SELECT school_id AS schoolId FROM discord_guilds WHERE guild_id = ?`).bind(meta.discord.guildId).first<{ schoolId: string }>()
    : null;
  const placeSchool = cc?.schoolId ?? dg?.schoolId;
  // A person linked at school A is a stranger in school B's group.
  if (who && placeSchool && who.schoolId !== placeSchool) who = null;
  if (placeSchool) e.schoolId = placeSchool;
  if (cc) e.chat.classId = cc.classId;
  if (who) { e.from.userId = who.userId; e.schoolId = who.schoolId; }

  let n = 0;
  // Telegram sends a live location again every few seconds: record each one, answer only the first.
  const liveEdit = e.kind === "location" && /:e\d+$/.test(e.providerMessageId);
  // Discord: every answer is an ephemeral follow-up to the interaction, so it is private wherever it was asked.
  const ixToken = meta.discord?.token;
  // Discord chat read from the Gateway: answers go to the person's DM unless a handler asks otherwise, since the
  // bot reads class channels and a personal answer must not land there.
  const dmByDefault = e.channel === "discord" && !ixToken && e.chat.type === "group";
  // While a tester acts as a persona (dev and staging only), every reply says so, so nobody mistakes whose view it is.
  const testingAs = personaOn(env) && who?.personaUserId ? (Object.values(PERSONAS).find((p) => p.userId === who!.personaUserId)?.label ?? "another user") : null;
  const plainReply: Reply = (text, o) => { const opts = dmByDefault && o?.dm === undefined ? { ...o, dm: true } : o; return liveEdit ? Promise.resolve() : enqueue(env, {
    idemKey: opts?.key ? `${opts.key}:${e.id}` : `reply:${e.id}:${n++}`, schoolId: e.schoolId ?? null, correlationId: e.correlationId, channel: e.channel,
    chatId: opts?.dm ? (e.channel === "discord" ? `dm:${e.from.channelUserId}` : e.from.channelUserId) : e.chat.id, topicId: opts?.dm ? undefined : e.chat.topicId,
    payload: ixToken ? { kind: "followup", token: ixToken, text, buttons: opts?.buttons } : { kind: "text", text, buttons: opts?.buttons },
  }).then(() => undefined); };
  const labelled: Reply = testingAs ? (text, o) => plainReply(`Testing as ${testingAs}\n${text}`, o) : plainReply;
  // In a private chat (or a Discord private answer), a reply with no buttons of its own ends with that person's quick
  // actions, so nobody has to remember a command. A tap is the same as typing it. Class groups stay quiet.
  const quick = who && (e.chat.type === "private" || ixToken) ? who.role : undefined;
  const reply: Reply = quick ? (text, o) => labelled(text, o?.buttons?.length ? o : { ...o, buttons: menuRows(quick) }) : labelled;

  if (meta.member) { await onMember(env, e, meta.member, cc, reply); return false; } // nothing to keep but the event
  // Each message can cost a reply, a file download or a model call: cap it per person (RATE_LIMIT, 20 a minute),
  // strangers included, before any of that. Over the cap a linked person's message is kept and audited; a
  // stranger's is dropped like any other stranger's.
  const limiter: RateLimit | undefined = env.RATE_LIMIT;
  // Counted once per message: a retry of a message that already passed is not a new message. The pass is stored on the
  // row, so a first try that failed before reaching this point still gets counted on its retry.
  if (limiter && !meta.rateOk && !(await limiter.limit({ key: `msg:${e.channel}:${e.from.channelUserId}` })).success) {
    if (who) await audit(env, e, who.userId, "message.rate_limited", "skipped");
    return !!who;
  }
  if (limiter && !meta.rateOk) await env.DB.prepare(`UPDATE inbound_messages SET meta = json_set(COALESCE(meta, '{}'), '$.rateOk', json('true')) WHERE id = ?`).bind(e.id).run();
  if (meta.callbackId) await api.answerCallback(meta.callbackId).catch(() => undefined); // stops the spinner; best effort

  if (e.kind === "button" && e.button?.proposalId === "menu" && e.button.choice === "menu" && who && (e.chat.type === "private" || ixToken)) {
    await onMenu(who.role, reply);
    return true;
  }
  // A student typing a menu button's exact label means that button; anything longer still goes to the classifier.
  if (e.kind === "text" && e.chat.type === "private" && who?.role === "student") {
    const said = e.text?.trim().toLowerCase().replace(/’/g, "'");
    const button = menuButtons("student").find((b) => b.label.toLowerCase() === said);
    if (button) { e.text = `/${button.id.slice("p:menu:".length)}`; e.kind = "command"; }
  }
  const [cmd, ...args] = e.kind === "command" ? (e.text ?? "").trim().split(/\s+/) : [];
  if (cmd === "/start" && e.chat.type === "private") { await onStart(env, e, who, args[0], reply); return true; }
  if (cmd === "/menu" && who && (e.chat.type === "private" || ixToken)) { await onMenu(who.role, reply); return true; }
  if (e.channel === "discord" && cmd === "/link") { await onStart(env, e, who, args[0], reply); return true; } // Discord /link = invite code
  if (cmd === "/link" && e.chat.type === "group") { await onLink(env, e, who, args[0], cc, reply); return true; }
  // /as and its buttons answer with their own "Testing as" line, so they use the reply without the prefix.
  if (cmd === "/as") { await onAs(env, e, args[0], meta, plainReply); return true; }
  if (e.kind === "button" && e.button?.proposalId === "persona") { await onAs(env, e, e.button.choice, meta, plainReply); return true; }
  // A quick-action button is the command it names: from here on it is handled exactly as if it had been typed.
  if (e.kind === "button" && e.button?.proposalId === "menu" && /^[a-z]{2,12}$/.test(e.button.choice)) { e.text = `/${e.button.choice}`; e.kind = "command"; e.button = undefined; }
  if (e.channel === "discord" && cmd === "/hallpass") { await onHallpass(env, e, who, args[0], meta, reply); return true; }

  if (!who) {
    if (e.chat.type === "private" || ixToken) await reply(`Hi! I'm the Hallpass school assistant. Open the invite link your teacher or school sent you to get started${ixToken ? ", or use /link <code>" : e.channel === "whatsapp" ? ", or send JOIN followed by your code" : ""}.`);
    return false;
  }
  if (e.chat.type === "group" && !placeSchool) { // group or server not linked to the school yet
    if (ixToken) await reply("This server isn't set up for Hallpass yet. A school admin runs /hallpass setup.");
    return false;
  }

  const actor = await loadActor(env, who);
  // Fixed commands answer privately (a work list never lands in a class group) and never go to the classifier.
  const fixed = e.kind === "command" ? (e.text ?? "").trim().split(/\s+/)[0] : undefined;
  if (fixed === "/briefing") {
    const m = await briefingMenu(env, actor);
    await reply(m.text, { dm: true, buttons: m.buttons.length ? m.buttons : undefined });
    return true;
  }
  if (e.kind === "button" && e.button?.proposalId === "brf") {
    await reply(await onBriefingButton(env, actor, e.button.choice), { dm: true });
    return true;
  }
  if (fixed === "/digest") {
    const arg = (e.text ?? "").trim().split(/\s+/)[1];
    const m = actor.role !== "guardian" ? { text: "/digest is for families. Send /status or /mywork." }
      : arg === "web" || arg === "weekly" ? await onDigestButton(env, actor, `cad:${arg === "web" ? "web_only" : "weekly"}`, e.correlationId) : await digestForChat(env, actor, e.correlationId);
    await reply(m.text, { dm: true, buttons: "buttons" in m ? m.buttons : undefined });
    return true;
  }
  if (e.kind === "button" && e.button?.proposalId === "dig") {
    const m = await onDigestButton(env, actor, e.button.choice, e.correlationId);
    await reply(m.text, { dm: true, buttons: m.buttons });
    return true;
  }
  if (fixed === "/quiet" || fixed === "/resume") {
    const arg = fixed === "/resume" ? "resume" : (e.text ?? "").trim().split(/\s+/)[1];
    const m = await quietMenu(env, actor, arg, e.correlationId);
    await reply(m.text, { dm: true, buttons: m.buttons });
    return true;
  }
  if (e.kind === "button" && e.button?.proposalId === "quiet") {
    const m = await onQuietButton(env, actor, e.button.choice, e.correlationId);
    await reply(m.text, { dm: true, buttons: m.buttons });
    return true;
  }
  if (e.kind === "button" && e.button?.proposalId === "esc") {
    const m = await onEscalationButton(env, actor, e.button.choice, e.correlationId);
    await reply(m.text, { dm: true, buttons: m.buttons });
    return true;
  }
  if (actor.role === "guardian" && e.chat.type === "private" && e.kind === "text" && /^(seen|ok seen|dekh liya|theek hai,? dekh liya)[.! ]*$/i.test((e.text ?? "").trim())) {
    const m = await ackLatestInChat(env, actor, e.correlationId);
    await reply(m.text, { dm: true, buttons: m.buttons });
    return true;
  }
  if (fixed === "/channels") {
    const m = await channelsMenu(env, actor, { channel: e.channel, id: e.from.channelUserId });
    await reply(m.text, { dm: true, buttons: m.buttons });
    return true;
  }
  if (e.kind === "button" && e.button?.proposalId === "route") {
    const r = await onRoute(env, actor, { channel: e.channel, id: e.from.channelUserId }, e.button.choice, e.correlationId);
    await reply(r.text, { dm: true, buttons: r.buttons });
    return true;
  }
  if (fixed === "/mywork" || fixed === "/status") {
    await reply(fixed === "/mywork" ? await myWork(env, actor) : await status(env, actor), { dm: true });
    return true;
  }
  // Spoken to directly: a private chat, a Discord command (its "thinking..." waits for an answer), or a Discord
  // message the Gateway passed on (only mentions of and replies to the bot are). Class chatter gets no "didn't catch that".
  let replied = false;
  const answer: Reply = (t, o) => { replied = true; return reply(t, o); };
  const addressed = e.chat.type === "private" || !!ixToken || e.channel === "discord";
  const ctx: IntentCtx = { env, envelope: e, actor, reply: answer, addressed };
  if (cc && e.chat.topicId) {
    const a = await env.DB.prepare(`SELECT id FROM assignments WHERE school_id = ? AND class_id = ? AND telegram_topic_id = ?`).bind(cc.schoolId, cc.classId, e.chat.topicId).first<{ id: string }>();
    if (a) ctx.topicAssignmentId = a.id;
  }
  if (e.kind === "button") { await onButton(env, ctx); return true; }
  // A reply to an assignment draft answers its question or changes it (channels/drafts.ts).
  if (drafts(actor) && (await onDraftReply(ctx))) return true;

  // Private work does not belong in the class group: take it out, receipt in DM, then handle it there.
  // Telegram group posts, and Discord channel messages read by the Gateway (interactions are already private).
  // Only in class chats, where the bot is allowed to delete; elsewhere it could not, and must not say it did.
  const movedToDm = !!cc && who.role === "student" && !!meta.media && (e.channel === "telegram" || !!meta.discord?.messageId);
  if (movedToDm) {
    const messageId = e.channel === "discord" ? meta.discord!.messageId! : e.providerMessageId.split(":")[1]!;
    await enqueue(env, { idemKey: `del:${e.id}`, schoolId: e.schoolId!, correlationId: e.correlationId, channel: e.channel,
      chatId: e.chat.topicId && e.channel === "discord" ? e.chat.topicId : e.chat.id,
      // The student hears the outcome once the delete has happened or failed for good (channels/outbox.ts).
      payload: { kind: "delete", messageId, notice: { chatId: e.channel === "discord" ? `dm:${e.from.channelUserId}` : e.from.channelUserId,
        done: "I took your file out of the class group so classmates can't see it.",
        failed: "I couldn't remove your file from the class group. Please delete it there yourself so classmates can't see it." } } });
    await audit(env, e, who.userId, "submission.moved_to_dm", "ok");
  }

  let briefFile: { bytes: ArrayBuffer } | undefined;
  if (meta.media) {
    const stored = await storeMedia(env, e, meta.media);
    if (!stored.ok) { await reply(`I couldn't accept that file (${stored.reason.replace(/_/g, " ")}). Send a PDF, photo, Word file or voice note under 20 MB.`, { dm: true }); return true; }
    const lessonId = who.role === "teacher" ? await lessonForReply(env, e) : null;
    if (lessonId) {
      try { await chatRepo(env, makeDb(env.DB), actor, e.correlationId).attachNotes(lessonId, { bytes: stored.bytes.slice().buffer }); }
      catch (err) {
        if (err instanceof AppError && !isRetryable(err)) { await reply("I couldn't share that file as notes. Send a PDF or a photo.", { dm: true }); return true; }
        throw err;
      }
      await reply("Notes shared with the class.", { dm: true });
      return true;
    }
    // A photo or PDF a teacher sends privately is a brief; with no caption there is nothing to classify.
    if (drafts(actor) && e.chat.type === "private" && (e.kind === "document" || e.kind === "image")) {
      briefFile = { bytes: stored.bytes.slice().buffer };
      if (!e.text?.trim()) { await startDraft(ctx, { intent: "create_assignment", confidence: 1, entities: {}, missing: [], rationale: "file" }, "", undefined, briefFile); return true; }
    }
  }

  const dmCtx: IntentCtx = movedToDm ? { ...ctx, reply: (t, o) => reply(t, { ...o, dm: true }) } : ctx;
  const studentRepo = actor.role === "student" ? chatRepo(env, makeDb(env.DB), actor, e.correlationId) : null;
  if (e.kind === "command" || movedToDm) await flagUnsafe(dmCtx);
  if (studentRepo && (await maybePendingHandIn(dmCtx, studentRepo))) return true;
  // A student's file taken out of a class group is a hand-in, captioned or not; sent privately, only without a caption.
  if (studentRepo && e.media && (movedToDm || (e.chat.type === "private" && !e.text?.trim()))) {
    const ir = { intent: "submission" as const, confidence: 1, entities: {}, missing: [], rationale: "file" };
    await deps.handle(dmCtx, ir, { result: ir, alternatives: [], decision: "act", warnings: [], promptVersion: "rule", model: "none" });
    return true;
  }

  const open = await openAssignments(env, actor, e);
  const school = await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(who.schoolId).first<{ timezone: string }>();
  const classLabel = cc ? (await env.DB.prepare(`SELECT name FROM classes WHERE id = ?`).bind(cc.classId).first<{ name: string }>())?.name : undefined;
  // Live location sends an update every few seconds: it is a check-in, no model needed.
  let c: Awaited<ReturnType<typeof deps.classify>>;
  try {
    c = e.kind === "location"
      ? { result: { intent: "teacher_checkin" as const, confidence: 1, entities: {}, missing: [], rationale: "location" }, alternatives: [], decision: "act" as const, warnings: [], promptVersion: "rule", model: "none" }
      : await deps.classify(env, e, { role: who.role, openAssignments: open, classLabel, timezone: school?.timezone });
  } catch (err) {
    // UpstreamError: the queue retries; only the last attempt gives up. ValidationError: no retry.
    const upstream = err instanceof UpstreamError, unreadable = err instanceof ValidationError;
    if (!(upstream || unreadable) || (upstream && !lastTry)) throw err;
    await audit(env, e, who.userId, "model_failure", "failed", { code: (err as AppError).code, retryable: upstream });
    await reply(upstream ? MODEL_BUSY_REPLY : MODEL_UNREADABLE_REPLY, { dm: movedToDm || undefined, key: "model_failure" });
    throw new ModelGaveUp((err as Error).message);
  }
  // Drafting and cancelling assignments is a conversation with its own records (channels/drafts.ts).
  if (drafts(actor) && c.result.confidence >= MIN_CONFIDENCE && c.result.intent === "create_assignment") await startDraft(dmCtx, c.result, stripCommand(e.text ?? ""), undefined, briefFile);
  else if (drafts(actor) && c.result.confidence >= MIN_CONFIDENCE && c.result.intent === "cancel_assignment") await startCancel(dmCtx, c.result);
  else if (drafts(actor) && c.result.confidence >= MIN_CONFIDENCE && c.result.intent === "update_assignment") await startMove(dmCtx, c.result);
  else await deps.handle(dmCtx, c.result, c);
  // A Discord command always gets an answer, or it stays on "thinking..." for good.
  if (ixToken && !replied) await reply(`Done. ${HINT[who.role]}`);
  return true;
}

async function storeMedia(env: Env, e: Envelope, m: NonNullable<Meta["media"]>) {
  if (m.bytes && m.bytes > MAX_UPLOAD_BYTES) return { ok: false as const, reason: "too_large" };
  if (e.channel === "discord" && !discordCdn(m.fileId)) {
    await audit(env, e, e.from.userId ?? null, "upload.rejected", "denied", { reason: "host_not_allowed" });
    return { ok: false as const, reason: "type_not_allowed" };
  }
  const bytes = await (e.channel === "discord" ? downloadDiscord(m.fileId, MAX_UPLOAD_BYTES)
    : e.channel === "whatsapp" ? wa(env).download(m.fileId, MAX_UPLOAD_BYTES)
    : tg(env).download(m.fileId, MAX_UPLOAD_BYTES)).catch((err) => {
    if (err?.status === 413) return null;
    throw err;
  });
  if (!bytes) return { ok: false as const, reason: "too_large" };
  const v = checkUpload(m.mime, bytes);
  if (!v.ok) { await audit(env, e, e.from.userId ?? null, "upload.rejected", "denied", { reason: v.reason, mime: m.mime }); return v; }
  const sha = await sha256Hex(bytes);
  const key = `${e.schoolId}/${sha}`; // content-addressed per school; the same file twice is one object
  if (!(await env.FILES.head(key))) await env.FILES.put(key, bytes, { httpMetadata: { contentType: v.mime } });
  e.media = { key, mime: v.mime, sha256: sha, bytes: bytes.byteLength };
  return { ok: true as const, bytes };
}

export async function loadActor(env: Env, who: Identity): Promise<Actor> {
  const actor: Actor = { userId: who.userId, schoolId: who.schoolId, role: who.role };
  if (who.role === "teacher") {
    const r = await env.DB.prepare(`SELECT DISTINCT class_id FROM teacher_classes WHERE teacher_id = ? AND school_id = ?`).bind(who.userId, who.schoolId).all<{ class_id: string }>();
    actor.classIds = r.results.map((x) => x.class_id);
  } else if (who.role === "student") {
    const s = await env.DB.prepare(`SELECT id FROM students WHERE user_id = ? AND school_id = ?`).bind(who.userId, who.schoolId).first<{ id: string }>();
    actor.studentId = s?.id;
  } else if (who.role === "guardian") {
    const r = await env.DB.prepare(`SELECT student_id FROM student_guardians WHERE guardian_id = ? AND school_id = ? AND opted_in_at IS NOT NULL`).bind(who.userId, who.schoolId).all<{ student_id: string }>();
    actor.childIds = r.results.map((x) => x.student_id);
  }
  return actor;
}

// What the message is probably about. In an assignment's forum topic, that assignment comes first.
async function openAssignments(env: Env, a: Actor, e: Envelope) {
  const rows = a.role === "student" && a.studentId
    ? await env.DB.prepare(`SELECT a.id, a.title, a.telegram_topic_id AS topic FROM work_items w JOIN assignments a ON a.id = w.assignment_id
        WHERE w.student_id = ? AND w.school_id = ? AND w.state != 'completed' AND a.state = 'published' ORDER BY a.due_at LIMIT 20`).bind(a.studentId, a.schoolId).all<{ id: string; title: string; topic: string | null }>()
    : a.role === "teacher" && a.classIds?.length
      ? await env.DB.prepare(`SELECT id, title, telegram_topic_id AS topic FROM assignments WHERE school_id = ? AND state = 'published'
          AND class_id IN (SELECT value FROM json_each(?)) ORDER BY due_at LIMIT 20`).bind(a.schoolId, JSON.stringify(a.classIds)).all<{ id: string; title: string; topic: string | null }>()
      : { results: [] as { id: string; title: string; topic: string | null }[] };
  const list = rows.results;
  const i = e.chat.topicId ? list.findIndex((x) => x.topic === e.chat.topicId) : -1;
  if (i > 0) list.unshift(...list.splice(i, 1));
  return list.map(({ id, title, topic }) => ({ id, title, topicId: topic ?? undefined }));
}

// Completed / Partly / Not held under the lesson prompt (jobs/lesson-prompt.ts): p:lesson:<id>:<status>.
// Backend's completeLesson checks the teacher has the class; a later tap changes the answer.
async function onLessonButton(env: Env, ctx: IntentCtx, choice: string) {
  const m = /^([\w-]{1,40}):(completed|partial|not_held)$/.exec(choice);
  if (!m) return;
  try { await chatRepo(env, makeDb(env.DB), ctx.actor, ctx.envelope.correlationId).completeLesson(m[1]!, { status: m[2] as AnsweredStatus }); }
  catch (err) {
    if (err instanceof AppError && !isRetryable(err)) return ctx.reply("I couldn't save that for this lesson.", { dm: true });
    throw err;
  }
  await ctx.reply(m[2] === "completed" ? "Saved. Reply to the question with your notes any time to share them." : "Saved. The topic carries over to the next lesson.", { dm: true });
}

// A file sent as a reply to the lesson prompt is that lesson's notes. Found by the prompt's provider message id in
// this private chat, so only the teacher who was asked, in their own chat, can attach to it.
async function lessonForReply(env: Env, e: Envelope) {
  if (e.chat.type !== "private" || !e.replyToMessageId) return null;
  const r = await env.DB.prepare(`SELECT idem_key FROM outbox WHERE channel = ? AND chat_id = ? AND provider_message_id = ? AND idem_key LIKE '${LESSON_ASK}%'`)
    .bind(e.channel, e.chat.id, e.replyToMessageId).first<{ idem_key: string }>();
  return r ? r.idem_key.slice(LESSON_ASK.length) : null;
}

// "Got it" / "Still stuck" under a teacher's reply (jobs/doubt-replies.ts): p:doubt:<id>:<resolve|reopen>.
// Backend's repo checks it is the student's own doubt and that the step is legal; a refusal is a plain reply.
async function onDoubtButton(env: Env, ctx: IntentCtx, choice: string) {
  const m = /^([\w-]{1,40}):(resolve|reopen)$/.exec(choice);
  if (!m) return;
  const r = chatRepo(env, makeDb(env.DB), ctx.actor, ctx.envelope.correlationId);
  try { await r.transitionDoubt(m[1]!, { event: m[2] as "resolve" | "reopen" }); }
  catch (err) {
    if (err instanceof AppError && !isRetryable(err)) {
      const d = await env.DB.prepare(`SELECT state FROM doubts WHERE id = ? AND school_id = ?`).bind(m[1], ctx.actor.schoolId).first<{ state: string }>();
      if (d && ((m[2] === "resolve" && d.state === "resolved") || (m[2] === "reopen" && d.state === "open"))) return; // a second tap
      return ctx.reply(m[2] === "reopen" ? "Your teacher already has this one. They'll get back to you." : "I couldn't close that doubt.", { dm: true });
    }
    throw err;
  }
  await ctx.reply(m[2] === "resolve" ? "Great. I've marked it as sorted." : "I've told your teacher it's still not clear. Add what's unclear on the doubt page, or send /stuck with details.", { dm: true });
}

// /start and /link are where codes get guessed. Count attempts from this Telegram user in the last hour.
async function tooManyAttempts(env: Env, e: Envelope) {
  const r = await env.DB.prepare(
    `SELECT count(*) AS n FROM inbound_messages WHERE channel = ? AND received_at > ?
     AND json_extract(envelope, '$.from.channelUserId') = ? AND json_extract(envelope, '$.kind') = 'command'
     AND (json_extract(envelope, '$.text') LIKE '/start %' OR json_extract(envelope, '$.text') LIKE '/link %')`,
  ).bind(e.channel, Date.now() - 3_600_000, e.from.channelUserId).first<{ n: number }>();
  return (r?.n ?? 0) > LINK_ATTEMPTS_PER_HOUR;
}

// Invite codes are stored as sha256 hex of the code, trimmed and upper-cased. Backend mints with the same rule.
export const hashCode = (code: string) => sha256Hex(new TextEncoder().encode(code.trim().toUpperCase()));

async function onStart(env: Env, e: Envelope, who: Identity | null, code: string | undefined, reply: Reply) {
  if (who && !(who.role === "guardian" && code)) return reply(`You're already linked as ${MENU_LABEL[who.role]}. Send /menu to see what you can do.`);
  if (!code) return reply(`Welcome to Hallpass. Open the invite link your teacher or school sent you, or send /start <code>.`);
  if (await tooManyAttempts(env, e)) return reply("Too many tries. Wait an hour and use the exact link you were sent.");
  const now = Date.now();
  const inv = await env.DB.prepare(`SELECT id, school_id AS schoolId, role, student_id AS studentId, class_id AS classId FROM invites
    WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`).bind(await hashCode(code), now)
    .first<{ id: string; schoolId: string; role: Role; studentId: string | null; classId: string | null }>();
  if (!inv || inv.role === "admin") return reply("That code doesn't work. It may be used or expired; ask for a new one.");
  // Linked at another school (who was cleared for this place): one account, one school per chat app.
  if (!who && (await env.DB.prepare(`SELECT 1 AS x FROM channel_identities WHERE channel = ? AND channel_user_id = ?`).bind(e.channel, e.from.channelUserId).first()))
    return reply("This account is already linked to another school. Ask that school to unlink it first.");

  const student = inv.studentId
    ? await env.DB.prepare(`SELECT id, user_id AS userId, name FROM students WHERE id = ? AND school_id = ?`).bind(inv.studentId, inv.schoolId).first<{ id: string; userId: string | null; name: string }>()
    : null;
  if (inv.role !== "teacher" && !student) return reply("That code doesn't work. Ask for a new one.");
  if (who && (inv.role !== "guardian" || who.schoolId !== inv.schoolId)) return reply(`You're already linked as ${MENU_LABEL[who.role]}. Send /menu to see what you can do.`);
  const userId = who?.userId ?? (inv.role === "student" && student?.userId ? student.userId : crypto.randomUUID());
  const newUser = !who && !(inv.role === "student" && student?.userId);
  const name = inv.role === "student" ? student!.name : (e.from.displayName ?? inv.role);
  // One transaction, each write runs only if the one before it changed exactly one row, starting from
  // the claim. Two people racing one code: the loser's claim changes nothing, so nothing else happens.
  const chained = "changes() = 1";
  const stmts = [env.DB.prepare(`UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL`).bind(now, inv.id)];
  if (newUser) stmts.push(env.DB.prepare(`INSERT INTO users (id, school_id, role, name, locale, created_at) SELECT ?, ?, ?, ?, 'en', ? WHERE ${chained}`).bind(userId, inv.schoolId, inv.role, name, now));
  if (!who) stmts.push(env.DB.prepare(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) SELECT ?, ?, ?, ?, ? WHERE ${chained}`).bind(e.channel, e.from.channelUserId, userId, inv.schoolId, now));
  if (inv.role === "student" && newUser) stmts.push(env.DB.prepare(`UPDATE students SET user_id = ? WHERE id = ? AND user_id IS NULL AND ${chained}`).bind(userId, student!.id));
  // Linking through the invite is the guardian's opt-in; /quiet pauses it.
  if (inv.role === "guardian") stmts.push(env.DB.prepare(`INSERT INTO student_guardians (school_id, student_id, guardian_id, relation, opted_in_at) SELECT ?, ?, ?, NULL, ? WHERE ${chained} ON CONFLICT DO NOTHING`).bind(inv.schoolId, student!.id, userId, now));
  if (inv.role === "teacher" && inv.classId) stmts.push(env.DB.prepare(`INSERT INTO teacher_classes (school_id, teacher_id, class_id, subject) SELECT ?, ?, ?, NULL WHERE ${chained}`).bind(inv.schoolId, userId, inv.classId));
  const res = await env.DB.batch(stmts);
  if (res[0]!.meta.changes !== 1) return reply("That code was just used. Ask for a new one.");
  e.schoolId = inv.schoolId; e.from.userId = userId;
  await audit(env, e, userId, "telegram.linked", "ok", { role: inv.role });
  const hello = {
    student: "You're linked. Choose an action below to check your work, ask for help, or submit it.",
    guardian: `You're linked to ${student?.name}. Choose an action below to see this week's update or pause messages.`,
    teacher: "You're linked as a teacher. Choose an action below, or add me as an admin to your class group and send /link with its class code.",
    coordinator: "You're linked as a coordinator. Choose an action below to check school status or report an absence.",
    admin: "You're linked as a school admin. Use the menu below to get started.",
  } as const;
  return reply(hello[inv.role], { buttons: menuRows(inv.role) });
}

async function onMenu(role: Role, reply: Reply) {
  const intro = {
    student: "Check your work, ask your teacher for help, or hand in an assignment.",
    teacher: "Set homework, check class progress, check in, or report an absence.",
    guardian: "See your child's weekly update or pause messages.",
    coordinator: "Check school status or report an absence.",
    admin: "Check school status or open Hallpass for admin tasks.",
  } as const;
  return reply(`Hallpass · ${MENU_LABEL[role]}\n\n${intro[role]}\nChoose an action:`, {
    buttons: menuRows(role, false),
  });
}

async function onLink(env: Env, e: Envelope, who: Identity | null, code: string | undefined, cc: ClassChat | null, reply: Reply) {
  if (!who || (who.role !== "teacher" && who.role !== "admin")) return reply("Only a linked teacher can link this group. Open your teacher invite link in a private chat with me first.");
  if (!code) return reply("Send /link <class join code>. You'll find the code on the class page.");
  if (await tooManyAttempts(env, e)) return reply("Too many tries. Wait an hour.");
  if (!(await tg(env).isChatAdmin(e.chat.id, e.from.channelUserId))) return reply("Only a group admin can link this group.");
  const cls = await env.DB.prepare(`SELECT id, name FROM classes WHERE join_code = ? AND school_id = ?`).bind(code.trim(), who.schoolId).first<{ id: string; name: string }>();
  const actor = await loadActor(env, who);
  const ok = cls && (who.role === "admin" || actor.classIds?.includes(cls.id));
  if (!ok) { await audit(env, e, who.userId, "class_chat.link", "denied", { reason: cls ? "not_your_class" : "bad_code" }); return reply("That code doesn't match a class you teach."); }
  if (cc) return reply(cc.classId === cls.id ? `Already linked to ${cls.name}.` : "This group is already linked to another class.");
  const chat = await tg(env).call<{ is_forum?: boolean }>("getChat", { chat_id: e.chat.id });
  await env.DB.prepare(`INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('telegram', ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .bind(e.chat.id, who.schoolId, cls.id, chat.is_forum ? 1 : 0, who.userId, Date.now()).run();
  e.schoolId = who.schoolId; e.chat.classId = cls.id;
  await audit(env, e, who.userId, "class_chat.link", "ok", { classId: cls.id });
  return reply(`This group is now ${cls.name}. Students: open the invite link your teacher sent you to get your work.`);
}

async function onMember(env: Env, e: Envelope, m: NonNullable<Meta["member"]>, cc: ClassChat | null, reply: Reply) {
  if (!cc || m.isBot || m.self) return;
  const joined = ["left", "kicked"].includes(m.from) && ["member", "restricted"].includes(m.to);
  if (!joined) return;
  const linked = await env.DB.prepare(`SELECT school_id AS schoolId FROM channel_identities WHERE channel = 'telegram' AND channel_user_id = ?`).bind(m.userId).first<{ schoolId: string }>();
  if (linked?.schoolId === cc.schoolId) return;
  // No list of names here: anyone in the group could pick one. Linking stays with the teacher's invite link.
  await audit(env, e, null, "class_chat.unknown_joiner", "ok", { classId: cc.classId });
  await reply(`Welcome${m.displayName ? `, ${m.displayName.split(" ")[0]}` : ""}! Open the invite link your teacher sent you so I can show you your work.`);
}

const APPROVE_ACTION: Record<string, Action> = {
  create_assignment: "assignment.approve", update_assignment: "assignment.approve", cancel_assignment: "assignment.cancel",
  roster_import: "roster.import", policy_upload: "policy.upload", admin_config_change: "school.configure", leave_request: "cover.assign",
};

async function onButton(env: Env, ctx: IntentCtx) {
  const b = ctx.envelope.button!;
  if (await onDraftButton(ctx, b.proposalId, b.choice)) return;
  if (b.proposalId === "hand" || b.proposalId === "hask") {
    return onHandInButton(ctx, chatRepo(env, makeDb(env.DB), ctx.actor, ctx.envelope.correlationId), b.choice, b.proposalId === "hand" ? undefined
      : (w, text) => handleIntent(ctx, { intent: "blocked_help", confidence: 1, entities: { assignmentRef: w.assignmentId, text }, missing: [], rationale: "picked" }));
  }
  if (b.proposalId === "leave") return onLeaveButton(ctx, b.choice);
  if (b.proposalId === "lesson") return onLessonButton(env, ctx, b.choice);
  if (b.proposalId === "doubt") return onDoubtButton(env, ctx, b.choice);
  const p = await env.DB.prepare(`SELECT id, school_id AS schoolId, intent, state, workflow_id AS workflowId, payload FROM proposals WHERE id = ?`).bind(b.proposalId)
    .first<{ id: string; schoolId: string; intent: string; state: string; workflowId: string | null; payload: string }>();
  if (!p || !["approve", "reject"].includes(b.choice)) return deps.button(ctx);
  const payload = JSON.parse(p.payload ?? "{}") as { classId?: string };
  const action = APPROVE_ACTION[p.intent] ?? "school.configure";
  const d = can(ctx.actor, action, { schoolId: p.schoolId, classId: payload.classId });
  if (!d.allow) {
    await audit(env, ctx.envelope, ctx.actor.userId, `proposal.${b.choice}`, "denied", { proposalId: p.id, reason: d.reason });
    return ctx.reply("You can't approve this one.", { dm: true });
  }
  const state = b.choice === "approve" ? "approved" : "rejected";
  const r = await env.DB.batch([
    env.DB.prepare(`UPDATE proposals SET state = ?, decided_by = ? WHERE id = ? AND state IN ('pending', 'needs_clarification')`).bind(state, ctx.actor.userId, p.id),
    auditStmt(env, ctx.envelope, ctx.actor.userId, `proposal.${b.choice}`, "ok", { proposalId: p.id }, true)!,
  ]);
  // Lost the race or a second tap: stop. If this very message already won (our audit row exists), this is a
  // retry after a crash between the batch and sendEvent: send it again; a workflow no longer waiting ignores it.
  const won = r[0]!.meta.changes === 1 || !!(await env.DB.prepare(`SELECT 1 AS x FROM audit_events WHERE correlation_id = ? AND action = ? AND outcome = 'ok'`)
    .bind(ctx.envelope.correlationId, `proposal.${b.choice}`).first());
  if (!won) return;
  if (p.workflowId) {
    try {
      await env.PARSE_DOC.get(p.workflowId).then((w) => w.sendEvent({ type: "approval", payload: { decision: state, by: ctx.actor.userId } }));
    } catch {
      // The workflow timed out or is gone: say so instead of leaving an approval nobody will carry out.
      await env.DB.batch([
        env.DB.prepare(`UPDATE proposals SET state = 'failed' WHERE id = ? AND state = ?`).bind(p.id, state),
        auditStmt(env, ctx.envelope, ctx.actor.userId, "proposal.expired", "failed", { proposalId: p.id })!,
      ]);
      return ctx.reply("This request expired before it was decided. Send the document again to start over.", { dm: ctx.envelope.chat.type === "group" });
    }
  }
  await ctx.reply(state === "approved" ? "Approved." : "Rejected.", { dm: ctx.envelope.chat.type === "group" });
}

type Outcome = "ok" | "denied" | "failed" | "skipped";
// ifChanged: in a batch, write only if the statement before it changed a row (D1 batches run in one transaction).
export function auditStmt(env: Env, e: Envelope, actorId: string | null, action: string, outcome: Outcome, detail?: unknown, ifChanged = false) {
  if (!e.schoolId) return null; // nothing to attach it to; the inbound row still has the correlation id
  return env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, outcome, detail, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${ifChanged ? "changes() = 1" : "1"}`)
    .bind(crypto.randomUUID(), e.schoolId, e.correlationId, actorId, actorId ? "user" : "system", action, outcome, detail ? JSON.stringify(detail) : null, Date.now());
}
// Attachments come as CDN URLs inside the interaction. Only Discord's own CDN is fetched (no SSRF through a forged URL).
const discordCdn = (url: string) => {
  try { const u = new URL(url); return u.protocol === "https:" && ["cdn.discordapp.com", "media.discordapp.net"].includes(u.hostname); } catch { return false; }
};
async function downloadDiscord(url: string, maxBytes: number): Promise<Uint8Array> {
  if (!discordCdn(url)) throw new ValidationError("attachment_host_not_allowed");
  const u = new URL(url);
  // "manual", not "error" (that mode needs a newer compatibility flag); a redirect is refused, not followed.
  const res = await fetch(u, { signal: AbortSignal.timeout(30_000), redirect: "manual" });
  if (res.status >= 300 && res.status < 400) throw new ValidationError("attachment_redirect_refused");
  if (!res.ok || !res.body) throw new UpstreamError(`discord cdn ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw Object.assign(new Error("too large"), { status: 413 });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.byteLength;
    if (size > maxBytes) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(c);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

// /as <persona>: dev-only role switch for testing with a few real accounts. On Discord, roles follow at once so
// channel visibility matches the persona.
async function onAs(env: Env, e: Envelope, persona: string | undefined, meta: Meta, reply: Reply) {
  if (!personaOn(env)) return reply("Persona switching is only available in development and staging.");
  // No name: one button per persona (WhatsApp shows 10 as a list; Telegram and Discord as rows of two).
  if (!persona) {
    const keys = Object.keys(PERSONAS).slice(0, 10);
    const buttons = Array.from({ length: Math.ceil(keys.length / 2) }, (_, i) => keys.slice(i * 2, i * 2 + 2).map((k) => ({ id: `p:persona:${k}`, label: PERSONAS[k]!.label.slice(0, 24) })));
    return reply("Who do you want to test as? Send /as me to switch back.", { buttons });
  }
  const r = await deps.switchPersona(env, { channel: e.channel, channelUserId: e.from.channelUserId, persona, correlationId: e.correlationId });
  if (!r.ok) return reply(`Can't switch: ${r.reason.replace(/_/g, " ")}.${r.personas ? ` Try: ${r.personas.join(", ")}.` : ""}`);
  if (meta.discord?.guildId) await syncRoles(env, meta.discord.guildId);
  return reply(r.testingAs ? `Testing as ${r.testingAs}. Send /as me to switch back.` : "Back to yourself.");
}

// /hallpass setup | sync: a linked Hallpass admin who is also a Discord server admin.
async function onHallpass(env: Env, e: Envelope, who: Identity | null, sub: string | undefined, meta: Meta, reply: Reply) {
  const guildId = meta.discord?.guildId;
  if (!guildId) return reply("Run this inside your school's Discord server.");
  if (!who || who.role !== "admin" || !meta.discord?.isAdmin) {
    // The action name is ours, never the word the person typed: audit actions feed the admin trace view and its model.
    if (who) await audit(env, e, who.userId, sub === "setup" || sub === "sync" ? `discord.${sub}` : "discord.hallpass", "denied", { guildId });
    return reply("Only a school admin who is also a server admin can do this.");
  }
  if (sub === "setup") {
    const r = await setupGuild(env, guildId, who.schoolId, who.userId);
    await syncRoles(env, guildId);
    return reply(`Server ready: ${r.classes} classes, ${r.created} new channels and roles. Run /hallpass sync after roster changes.`);
  }
  if (sub === "sync") {
    const r = await syncRoles(env, guildId);
    return reply(`Roles synced: ${r.added} added, ${r.removed} removed.`);
  }
  return reply("Use /hallpass setup or /hallpass sync.");
}

export async function audit(env: Env, e: Envelope, actorId: string | null, action: string, outcome: Outcome, detail?: unknown) {
  await auditStmt(env, e, actorId, action, outcome, detail)?.run();
}
