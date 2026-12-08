// Inbound consumer: claim -> resolve who and where (links only, never message text) -> link commands ->
// files to R2 -> classify -> handler. Unlinked people get onboarding only; their messages are redacted.
import { can, isRetryable, type Action, type Actor, type Envelope, type Role } from "@hallpass/core";
import { checkUpload, sha256Hex, MAX_UPLOAD_BYTES, type Inbound } from "@hallpass/channels";
import { deps, type IntentCtx, type Reply } from "./deps";
import { enqueue, tg } from "./outbox";

type Meta = Omit<Inbound, "envelope">;
// Longer than the worst route: a 30 s download plus model calls with fallback. Finishing writes check the lease is still ours.
const LEASE_MS = 300_000;
export const MAX_INBOUND_ATTEMPTS = 5;
const LINK_ATTEMPTS_PER_HOUR = 5;

// Keep the attempt counter working (it matches "/start %") but never keep a code in plain text.
const scrub = (e: Envelope, kept: boolean): Envelope => {
  const text = e.kind === "command" ? e.text?.replace(/^(\/(?:start|link))\s+\S+/, "$1 ***") : e.text;
  return kept ? { ...e, text } : { ...e, text: undefined, from: { channelUserId: e.from.channelUserId } };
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
  try {
    const kept = await route(env, e, JSON.parse(row.meta ?? "{}") as Meta);
    // Messages from people we do not know are not kept: drop text and name, keep ids for dedupe.
    await env.DB.prepare(`UPDATE inbound_messages SET status = 'done', school_id = ?, envelope = ?, error = NULL, locked_until = NULL WHERE id = ? AND locked_until = ?`)
      .bind(e.schoolId ?? null, JSON.stringify(scrub(e, kept)), inboundId, lease).run();
    return "done";
  } catch (err) {
    // A 4xx-type error will fail the same way again: park it as dead instead of looping.
    const permanent = !isRetryable(err);
    const status = permanent || row.attempts >= MAX_INBOUND_ATTEMPTS ? "dead" : "failed";
    // Dead rows of linked people keep their content so an admin can retry them from the dashboard (GET /ops/dead);
    // strangers' rows keep ids only. school_id makes them visible to that school. A twin that lost the lease writes nothing.
    await env.DB.prepare(`UPDATE inbound_messages SET status = ?, error = ?, locked_until = NULL, envelope = ?, school_id = ? WHERE id = ? AND locked_until = ?`)
      .bind(status, (err as Error)?.name ?? "Error", JSON.stringify(status === "dead" ? scrub(e, !!e.from.userId) : e), e.schoolId ?? null, inboundId, lease).run();
    throw err; // the queue handler acks non-retryable errors and retries the rest
  }
}

type Identity = { userId: string; schoolId: string; role: Role };
type ClassChat = { schoolId: string; classId: string };

// Returns false when the message was ignored (unknown sender), so the caller redacts it.
async function route(env: Env, e: Envelope, meta: Meta): Promise<boolean> {
  const api = tg(env);
  let who = await env.DB.prepare(
    `SELECT u.id AS userId, u.school_id AS schoolId, u.role AS role FROM channel_identities ci JOIN users u ON u.id = ci.user_id
     WHERE ci.channel = 'telegram' AND ci.channel_user_id = ?`,
  ).bind(e.from.channelUserId).first<Identity>();
  const cc = e.chat.type === "group"
    ? await env.DB.prepare(`SELECT school_id AS schoolId, class_id AS classId FROM class_chats WHERE channel = 'telegram' AND chat_id = ?`).bind(e.chat.id).first<ClassChat>()
    : null;
  // A person linked at school A is a stranger in school B's group.
  if (who && cc && who.schoolId !== cc.schoolId) who = null;
  if (cc) { e.chat.classId = cc.classId; e.schoolId = cc.schoolId; }
  if (who) { e.from.userId = who.userId; e.schoolId = who.schoolId; }

  let n = 0;
  const reply: Reply = (text, opts) => enqueue(env, {
    idemKey: `reply:${e.id}:${n++}`, schoolId: e.schoolId ?? null, correlationId: e.correlationId,
    chatId: opts?.dm ? e.from.channelUserId : e.chat.id, topicId: opts?.dm ? undefined : e.chat.topicId,
    payload: { kind: "text", text, buttons: opts?.buttons },
  }).then(() => undefined);

  if (meta.member) { await onMember(env, e, meta.member, cc, reply); return false; } // nothing to keep but the event
  if (meta.callbackId) await api.answerCallback(meta.callbackId).catch(() => undefined); // stops the spinner; best effort

  const [cmd, ...args] = e.kind === "command" ? (e.text ?? "").trim().split(/\s+/) : [];
  if (cmd === "/start" && e.chat.type === "private") { await onStart(env, e, who, args[0], reply); return true; }
  if (cmd === "/link" && e.chat.type === "group") { await onLink(env, e, who, args[0], cc, reply); return true; }

  if (!who) {
    if (e.chat.type === "private") await reply(`Hi! I'm the Hallpass school assistant. Open the invite link your teacher or school sent you to get started.`);
    return false;
  }
  if (e.chat.type === "group" && !cc) return false; // group not linked to a class yet

  const actor = await loadActor(env, who);
  const ctx: IntentCtx = { env, envelope: e, actor, reply };
  if (e.kind === "button") { await onButton(env, ctx); return true; }

  // Private work does not belong in the class group: take it out, receipt in DM, then handle it there.
  const movedToDm = e.chat.type === "group" && who.role === "student" && !!meta.media;
  if (movedToDm) {
    const [, messageId] = e.providerMessageId.split(":");
    await enqueue(env, { idemKey: `del:${e.id}`, schoolId: e.schoolId!, correlationId: e.correlationId, chatId: e.chat.id, payload: { kind: "delete", messageId: messageId! } });
    await reply("I took your file out of the class group so classmates can't see it. I have it here and will pass it on.", { dm: true });
    await audit(env, e, who.userId, "submission.moved_to_dm", "ok");
  }

  if (meta.media) {
    const stored = await storeMedia(env, e, meta.media);
    if (!stored.ok) { await reply(`I couldn't accept that file (${stored.reason.replace(/_/g, " ")}). Send a PDF, photo, Word file or voice note under 20 MB.`, { dm: true }); return true; }
  }

  const open = await openAssignments(env, actor, e);
  const school = await env.DB.prepare(`SELECT timezone FROM schools WHERE id = ?`).bind(who.schoolId).first<{ timezone: string }>();
  const classLabel = cc ? (await env.DB.prepare(`SELECT name FROM classes WHERE id = ?`).bind(cc.classId).first<{ name: string }>())?.name : undefined;
  // Live location sends an update every few seconds: it is a check-in, no model needed.
  const c = e.kind === "location"
    ? { result: { intent: "teacher_checkin" as const, confidence: 1, entities: {}, missing: [], rationale: "location" }, alternatives: [], decision: "act" as const, warnings: [], promptVersion: "rule", model: "none" }
    : await deps.classify(env, e, { role: who.role, openAssignments: open, classLabel, timezone: school?.timezone });
  const dmCtx: IntentCtx = movedToDm ? { ...ctx, reply: (t, o) => reply(t, { ...o, dm: true }) } : ctx;
  await deps.handle(dmCtx, c.result, c);
  return true;
}

async function storeMedia(env: Env, e: Envelope, m: NonNullable<Meta["media"]>) {
  if (m.bytes && m.bytes > MAX_UPLOAD_BYTES) return { ok: false as const, reason: "too_large" };
  const bytes = await tg(env).download(m.fileId, MAX_UPLOAD_BYTES).catch((err) => {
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
  return { ok: true as const };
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

// /start and /link are where codes get guessed. Count attempts from this Telegram user in the last hour.
async function tooManyAttempts(env: Env, e: Envelope) {
  const r = await env.DB.prepare(
    `SELECT count(*) AS n FROM inbound_messages WHERE channel = 'telegram' AND received_at > ?
     AND json_extract(envelope, '$.from.channelUserId') = ? AND json_extract(envelope, '$.kind') = 'command'
     AND (json_extract(envelope, '$.text') LIKE '/start %' OR json_extract(envelope, '$.text') LIKE '/link %')`,
  ).bind(Date.now() - 3_600_000, e.from.channelUserId).first<{ n: number }>();
  return (r?.n ?? 0) > LINK_ATTEMPTS_PER_HOUR;
}

// Invite codes are stored as sha256 hex of the code, trimmed and upper-cased. Backend mints with the same rule.
export const hashCode = (code: string) => sha256Hex(new TextEncoder().encode(code.trim().toUpperCase()));

async function onStart(env: Env, e: Envelope, who: Identity | null, code: string | undefined, reply: Reply) {
  if (who && !(who.role === "guardian" && code)) return reply(`You're already linked as a ${who.role}. Try /mywork.`);
  if (!code) return reply(`Welcome to Hallpass. Open the invite link your teacher or school sent you, or send /start <code>.`);
  if (await tooManyAttempts(env, e)) return reply("Too many tries. Wait an hour and use the exact link you were sent.");
  const now = Date.now();
  const inv = await env.DB.prepare(`SELECT id, school_id AS schoolId, role, student_id AS studentId, class_id AS classId FROM invites
    WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`).bind(await hashCode(code), now)
    .first<{ id: string; schoolId: string; role: Role; studentId: string | null; classId: string | null }>();
  if (!inv || inv.role === "admin") return reply("That code doesn't work. It may be used or expired; ask for a new one.");

  const student = inv.studentId
    ? await env.DB.prepare(`SELECT id, user_id AS userId, name FROM students WHERE id = ? AND school_id = ?`).bind(inv.studentId, inv.schoolId).first<{ id: string; userId: string | null; name: string }>()
    : null;
  if (inv.role !== "teacher" && !student) return reply("That code doesn't work. Ask for a new one.");
  if (who && (inv.role !== "guardian" || who.schoolId !== inv.schoolId)) return reply(`You're already linked as a ${who.role}. Try /mywork.`);
  const userId = who?.userId ?? (inv.role === "student" && student?.userId ? student.userId : crypto.randomUUID());
  const newUser = !who && !(inv.role === "student" && student?.userId);
  const name = inv.role === "student" ? student!.name : (e.from.displayName ?? inv.role);
  // One transaction, each write runs only if the one before it changed exactly one row, starting from
  // the claim. Two people racing one code: the loser's claim changes nothing, so nothing else happens.
  const chained = "changes() = 1";
  const stmts = [env.DB.prepare(`UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL`).bind(now, inv.id)];
  if (newUser) stmts.push(env.DB.prepare(`INSERT INTO users (id, school_id, role, name, locale, created_at) SELECT ?, ?, ?, ?, 'en', ? WHERE ${chained}`).bind(userId, inv.schoolId, inv.role, name, now));
  if (!who) stmts.push(env.DB.prepare(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) SELECT 'telegram', ?, ?, ?, ? WHERE ${chained}`).bind(e.from.channelUserId, userId, inv.schoolId, now));
  if (inv.role === "student" && newUser) stmts.push(env.DB.prepare(`UPDATE students SET user_id = ? WHERE id = ? AND user_id IS NULL AND ${chained}`).bind(userId, student!.id));
  // Linking through the invite is the guardian's opt-in; /quiet pauses it.
  if (inv.role === "guardian") stmts.push(env.DB.prepare(`INSERT INTO student_guardians (school_id, student_id, guardian_id, relation, opted_in_at) SELECT ?, ?, ?, NULL, ? WHERE ${chained} ON CONFLICT DO NOTHING`).bind(inv.schoolId, student!.id, userId, now));
  if (inv.role === "teacher" && inv.classId) stmts.push(env.DB.prepare(`INSERT INTO teacher_classes (school_id, teacher_id, class_id, subject) SELECT ?, ?, ?, NULL WHERE ${chained}`).bind(inv.schoolId, userId, inv.classId));
  const res = await env.DB.batch(stmts);
  if (res[0]!.meta.changes !== 1) return reply("That code was just used. Ask for a new one.");
  e.schoolId = inv.schoolId; e.from.userId = userId;
  await audit(env, e, userId, "telegram.linked", "ok", { role: inv.role });
  const hello = { student: "You're linked. I'll show your work with /mywork; tell me if you're stuck with /stuck.", guardian: `You're linked to ${student?.name}. You'll get a short weekly digest; send /quiet to pause.`, teacher: "You're linked as a teacher. Add me to your class group as admin and send /link <class join code> there.", admin: "" } as const;
  return reply(hello[inv.role]);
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
export async function audit(env: Env, e: Envelope, actorId: string | null, action: string, outcome: Outcome, detail?: unknown) {
  await auditStmt(env, e, actorId, action, outcome, detail)?.run();
}
