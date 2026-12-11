// Owner: Backend. The only code that reads or writes school data in D1.
// repo(db, actor) pins every query to actor.schoolId and calls can() before every write and scoped read.
// Every denial writes an audit_events row with ids and a reason, never names or message bodies.
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { previewDelivery, reminderSettings } from "../jobs/reminders";
import { CLEANABLE, EXPORT_TTL_MS, PREVIEW_TTL_MS, RETENTION, type RetentionKey } from "./privacy";
import { ASSIGNMENT, WORK, AppError, AudienceChanged, ConflictError, ForbiddenError, NotFoundError, ValidationError, can, isOverdue, next, type Action, type Actor, type AssignmentEvent, type AssignmentState, type WorkEvent, type WorkState } from "@hallpass/core";
import { waLink } from "@hallpass/channels";
import { schema as t, type DB } from "@hallpass/db";
import type * as T from "./types";
import { classKey, coverFacts, coverTemplate, insightEvidenceHash, insightInputFromEvidence, type InsightGroup, type TeachingInput, normalizePhone, parseRoster, type TraceEvent } from "@hallpass/ai";
import { CHECKIN_TTL_MS, buildingNear, endOfDay, localParts, parseTimetableCsv, rankCover, weekOf, weekdayOf, whereIs, type Slot } from "./tracker";


export type RepoCtx = {
  correlationId: string;
  dropLive?: (userId: string) => Promise<unknown>; // close a person's live sockets so they reconnect with their new scope
  actorKind?: "user" | "agent"; // "agent" when the queue consumer acts on a message
  live?: (e: T.LiveEvent) => unknown; // SchoolLive.broadcast for this school
  files?: R2Bucket;
  now?: () => Date; // tests pin the clock
};

export type AttendanceQuery = { kind: "student" | "teacher"; from?: string; to?: string; gradeId?: string; classId?: string; teacherId?: string; studentId?: string; status?: T.AttendanceStatus };
export const uid = () => crypto.randomUUID();
// Same defaults as the policies columns, for a school with no policy row yet.
// A malformed or inverted policy ("9:30", "25:00", start after end) falls back to the defaults instead of failing open.
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const dutyHours = (p?: { dutyStart: string; dutyEnd: string }) =>
  p && HHMM.test(p.dutyStart) && HHMM.test(p.dutyEnd) && p.dutyStart < p.dutyEnd ? { dutyStart: p.dutyStart, dutyEnd: p.dutyEnd } : { dutyStart: "07:30", dutyEnd: "15:30" };
export const sha256Hex = async (data: ArrayBuffer | Uint8Array | string) => {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf as BufferSource))].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
// D1 batch needs a non-empty tuple; every caller passes at least the audit row.
const batch = (db: DB, items: BatchItem<"sqlite">[]) => db.batch(items as unknown as Batch);
const WORK_STATES: WorkState[] = ["assigned", "in_progress", "blocked", "submitted", "revision_requested", "completed"];
const MAX_UPLOAD = 20 * 1024 * 1024;
// Doubt lifecycle. "answer" happens on a teacher's reply; the others are explicit transitions.
type DoubtStep = T.DoubtEvent | "answer";
const DOUBT: Record<T.DoubtState, Partial<Record<DoubtStep, T.DoubtState>>> = {
  open: { acknowledge: "acknowledged", answer: "answered", schedule: "scheduled", resolve: "resolved" },
  acknowledged: { answer: "answered", schedule: "scheduled", resolve: "resolved" },
  answered: { schedule: "scheduled", resolve: "resolved", reopen: "open" },
  scheduled: { answer: "answered", schedule: "scheduled", resolve: "resolved" }, // schedule again: move to another lesson, e.g. after a postponed one
  resolved: { reopen: "open" },
};

// INSERT ... SELECT <values> WHERE changes() = 1. Chained after a guarded UPDATE inside one batch, the row only
// lands if the statement before it touched exactly one row, so a lost race writes nothing at all.
function insertIfChanged(db: DB, table: SQLiteTable, values: Record<string, unknown>, when: SQL = sql`changes() = 1`) {
  // Drizzle inserts every column in table order for INSERT ... SELECT, so fill defaults here.
  const v = Object.entries(getTableColumns(table)).map(([k, c]) => {
    const x = values[k] !== undefined ? values[k] : (c.defaultFn?.() ?? c.default ?? null);
    return x === null ? sql`NULL` : sql.param(x, c);
  });
  return db.insert(table).select(sql`SELECT ${sql.join(v, sql`, `)} WHERE ${when}`).onConflictDoNothing();
}
const changed = (r: unknown) => ((r as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;

// ---------- unscoped bootstrap: resolving who is calling, before an Actor exists ----------

export async function loadActor(db: DB, userId: string): Promise<Actor | null> {
  const u = await db.query.users.findFirst({ where: eq(t.users.id, userId) });
  if (!u) return null;
  const actor: Actor = { userId: u.id, schoolId: u.schoolId, role: u.role };
  if (u.role === "teacher") {
    const rows = await db.select({ c: t.teacherClasses.classId }).from(t.teacherClasses).where(and(eq(t.teacherClasses.schoolId, u.schoolId), eq(t.teacherClasses.teacherId, u.id)));
    actor.classIds = [...new Set(rows.map((r) => r.c))];
  } else if (u.role === "coordinator") {
    // Classes in the coordinator's grades, and every teacher who teaches one of them.
    const cls = await db.select({ c: t.classes.id }).from(t.classes).innerJoin(t.coordinatorScopes, and(eq(t.coordinatorScopes.gradeId, t.classes.gradeId), eq(t.coordinatorScopes.schoolId, u.schoolId)))
      .where(and(eq(t.classes.schoolId, u.schoolId), eq(t.coordinatorScopes.userId, u.id)));
    actor.classIds = cls.map((r) => r.c);
    const tch = actor.classIds.length ? await db.select({ t: t.teacherClasses.teacherId }).from(t.teacherClasses).where(and(eq(t.teacherClasses.schoolId, u.schoolId), inArray(t.teacherClasses.classId, actor.classIds))) : [];
    actor.teacherIds = [...new Set(tch.map((r) => r.t))];
  } else if (u.role === "student") {
    const s = await db.query.students.findFirst({ where: and(eq(t.students.schoolId, u.schoolId), eq(t.students.userId, u.id)) });
    actor.studentId = s?.id;
    actor.classIds = s ? [s.classId] : [];
  } else if (u.role === "guardian") {
    const rows = await db.select({ s: t.studentGuardians.studentId }).from(t.studentGuardians)
      .where(and(eq(t.studentGuardians.schoolId, u.schoolId), eq(t.studentGuardians.guardianId, u.id), sql`${t.studentGuardians.optedInAt} is not null`));
    actor.childIds = rows.map((r) => r.s);
  }
  return actor;
}

const authRows = (userId: string, name: string, email: string, passwordHash: string, now: string) => ({
  user: { id: userId, name, email, emailVerified: 0, createdAt: now, updatedAt: now },
  account: { id: uid(), userId, accountId: userId, providerId: "credential", password: passwordHash, createdAt: now, updatedAt: now },
});

// School + admin domain row + Better Auth user and credential, all in one batch.
export async function registerSchool(db: DB, r: { schoolName: string; timezone?: string; adminName: string; email: string; passwordHash: string; correlationId: string }) {
  const email = r.email.trim().toLowerCase();
  if (await db.query.authUser.findFirst({ where: eq(t.authUser.email, email) })) throw new ConflictError("email_taken");
  const schoolId = uid(), userId = uid(), now = new Date();
  const a = authRows(userId, r.adminName, email, r.passwordHash, now.toISOString());
  await batch(db, [
    db.insert(t.schools).values({ id: schoolId, name: r.schoolName, timezone: r.timezone ?? "Asia/Kolkata" }),
    db.insert(t.users).values({ id: userId, schoolId, role: "admin", name: r.adminName, email }),
    db.insert(t.authUser).values(a.user),
    db.insert(t.authAccount).values(a.account),
    db.insert(t.policies).values({ id: uid(), schoolId, version: 1, ladder: [], channels: ["telegram"], approvals: ["create_assignment", "roster_import", "leave_request"] }),
    db.insert(t.auditEvents).values({ id: uid(), schoolId, correlationId: r.correlationId, actorId: userId, actorKind: "user", action: "school.register", resourceKind: "school", resourceId: schoolId, outcome: "ok" }),
  ]);
  return { schoolId, userId };
}

async function claimInvite(db: DB, code: string, now: Date) {
  const codeHash = await sha256Hex(code.trim().toUpperCase());
  const inv = await db.query.invites.findFirst({ where: eq(t.invites.codeHash, codeHash) });
  if (!inv || inv.usedAt || inv.revokedAt || inv.expiresAt < now) throw new NotFoundError("invalid_code");
  // Single use: only one caller can flip used_at from null, and never once the invite is revoked or expired.
  const r = await db.update(t.invites).set({ usedAt: now }).where(and(eq(t.invites.id, inv.id), isNull(t.invites.usedAt), isNull(t.invites.revokedAt), gte(t.invites.expiresAt, now))).run();
  if (!changed(r)) throw new NotFoundError("invalid_code");
  return inv;
}

// What a link is for, shown before sign-in: the school, the role and the class, never a person's name. Any invalid
// code gets the same answer, so the preview can't be used to learn which codes exist.
export async function previewInvite(db: DB, code: string, now = new Date(), whatsappNumber?: string): Promise<T.InvitePreview> {
  const clean = code.trim().toUpperCase();
  const inv = await db.query.invites.findFirst({ where: eq(t.invites.codeHash, await sha256Hex(clean)) });
  if (!inv || inv.usedAt || inv.revokedAt || inv.expiresAt < now) return { valid: false, message: "This link no longer works. Ask your school for a new one." };
  const sch = await db.query.schools.findFirst({ where: eq(t.schools.id, inv.schoolId) });
  const cls = inv.classId ? await db.query.classes.findFirst({ where: and(eq(t.classes.schoolId, inv.schoolId), eq(t.classes.id, inv.classId)) }) : undefined;
  return { valid: true, school: sch?.name ?? "", role: inv.role as T.Role, className: cls?.name ?? null, expiresAt: inv.expiresAt.toISOString(), ...(whatsappNumber ? { whatsappLink: waLink(whatsappNumber, clean) } : {}) };
}

// Domain rows an invite creates or links for a user, shared by web redeem and Telegram /start.
function inviteLinks(db: DB, inv: typeof t.invites.$inferSelect, userId: string, now: Date): BatchItem<"sqlite">[] {
  const out: BatchItem<"sqlite">[] = [];
  if (inv.role === "teacher" && inv.classId) out.push(db.insert(t.teacherClasses).values({ schoolId: inv.schoolId, teacherId: userId, classId: inv.classId }).onConflictDoNothing());
  if (inv.role === "student" && inv.studentId) out.push(db.update(t.students).set({ userId }).where(and(eq(t.students.schoolId, inv.schoolId), eq(t.students.id, inv.studentId))));
  if (inv.role === "guardian" && inv.studentId) {
    out.push(db.insert(t.studentGuardians).values({ schoolId: inv.schoolId, studentId: inv.studentId, guardianId: userId, optedInAt: now })
      .onConflictDoUpdate({ target: [t.studentGuardians.studentId, t.studentGuardians.guardianId], set: { optedInAt: now } }));
  }
  return out;
}

// Web redeem: invite code -> new web account bound to the invite's school, role and record.
export async function redeemInvite(db: DB, r: { code: string; name: string; email: string; passwordHash: string; correlationId: string; now?: Date }) {
  const now = r.now ?? new Date();
  const email = r.email.trim().toLowerCase();
  if (await db.query.authUser.findFirst({ where: eq(t.authUser.email, email) })) throw new ConflictError("email_taken");
  const inv = await claimInvite(db, r.code, now);
  const userId = uid();
  const a = authRows(userId, r.name, email, r.passwordHash, now.toISOString());
  try {
    await batch(db, [
      db.insert(t.users).values({ id: userId, schoolId: inv.schoolId, role: inv.role as T.Role, name: r.name, email }),
      db.insert(t.authUser).values(a.user),
      db.insert(t.authAccount).values(a.account),
      ...inviteLinks(db, inv, userId, now),
      db.insert(t.auditEvents).values({ id: uid(), schoolId: inv.schoolId, correlationId: r.correlationId, actorId: userId, actorKind: "user", action: "invite.redeem", resourceKind: "invite", resourceId: inv.id, outcome: "ok", detail: { role: inv.role } }),
    ]);
  } catch (e) {
    await db.update(t.invites).set({ usedAt: null }).where(eq(t.invites.id, inv.id)); // give the code back
    throw e;
  }
  return { userId, role: inv.role as T.Role };
}

// Who approved a proposal (falls back to who asked). The commit runs as that person.
export async function proposalApprover(db: DB, schoolId: string, proposalId: string) {
  const p = await db.query.proposals.findFirst({ where: and(eq(t.proposals.schoolId, schoolId), eq(t.proposals.id, proposalId)) });
  if (!p) throw new NotFoundError("proposal");
  return p.decidedBy ?? p.requestedBy;
}

// ---------- dev-only test personas ----------
// Seeded users a linked chat identity can act as on dev or staging, so one tester covers every role.
// Exactly ten, so the list fits a WhatsApp list message (10 rows at most).
export const PERSONAS: Record<string, { userId: string; label: string }> = {
  riya: { userId: "usr_riya", label: "Student Riya (7-B)" },
  aarav: { userId: "usr_aarav", label: "Student Aarav (7-B)" },
  meera: { userId: "usr_meera", label: "Student Meera (8-A)" },
  kabir: { userId: "usr_kabir", label: "Student Kabir (8-A)" },
  rao: { userId: "usr_rao", label: "Teacher Ms. Rao (7-B Maths)" },
  das: { userId: "usr_das", label: "Teacher Mr. Das (8-A Science)" },
  khan: { userId: "usr_khan", label: "Teacher Mr. Khan (Maths, 7-B and 8-A)" },
  coord: { userId: "usr_coord", label: "Coordinator Priya Nair" },
  admin: { userId: "usr_admin", label: "Admin Anita Menon" },
  sunita: { userId: "usr_g_riya", label: "Parent Sunita (Riya and Meera)" },
};
// Older and looser names still land on a persona: "student" -> riya, "parent of riya" -> sunita, and so on.
const ALIASES: Record<string, string> = { "": "riya", teacher: "rao", teacher7b: "rao", teacher8a: "das", parent: "sunita", parentriya: "sunita", coordinator: "coord" };
const personaKey = (s: string) => {
  const k = s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^student/, "").replace(/^parentof/, "parent");
  return ALIASES[k] ?? k;
};
// Exact values only: production, unset, or anything else ("Dev", "prod") keeps personas off.
export const personaEnabled = (env: { ENVIRONMENT?: string }) => env.ENVIRONMENT === "dev" || env.ENVIRONMENT === "staging";

export type PersonaResult =
  | { ok: true; testingAs: string | null; userId: string; schoolId: string } // testingAs null = back to the real link
  | { ok: false; reason: "unknown_command" | "not_linked" | "unknown_persona" | "other_school"; personas?: string[] };

// `/as <persona>` and `/as me` for any channel. user_id stays the real link; the persona lives in its own
// column that only counts in dev (see channelUser). In prod `/as` is an unknown command and the attempt is audited.
export async function switchPersona(db: DB, env: { ENVIRONMENT?: string }, r: { channel: string; channelUserId: string; persona: string; correlationId: string }): Promise<PersonaResult> {
  const where = and(eq(t.channelIdentities.channel, r.channel), eq(t.channelIdentities.channelUserId, r.channelUserId));
  const ci = await db.query.channelIdentities.findFirst({ where });
  // shortcut: an unlinked sender has no school to file an audit row under, so that attempt is not audited.
  if (!ci) return { ok: false, reason: personaEnabled(env) ? "not_linked" : "unknown_command" };
  const row = (outcome: "ok" | "denied", detail: Record<string, unknown>) => db.insert(t.auditEvents).values({
    id: uid(), schoolId: ci.schoolId, correlationId: r.correlationId, actorId: ci.userId, actorKind: "user", action: "persona.switch",
    resourceKind: "channel_identity", resourceId: `${r.channel}:${r.channelUserId}`, outcome, detail: { channel: r.channel, ...detail },
  });
  const deny = async (reason: "unknown_command" | "unknown_persona" | "other_school", extra: Record<string, unknown> = {}) => {
    await row("denied", { reason, ...extra });
    return { ok: false as const, reason, ...(reason === "unknown_persona" ? { personas: Object.keys(PERSONAS) } : {}) };
  };
  if (!personaEnabled(env)) return deny("unknown_command");
  const key = personaKey(r.persona);
  if (key === "me") {
    if (ci.personaUserId) await db.batch([db.update(t.channelIdentities).set({ personaUserId: null }).where(where), row("ok", { persona: "me", to: ci.userId })]);
    return { ok: true, testingAs: null, userId: ci.userId, schoolId: ci.schoolId };
  }
  const p = PERSONAS[key];
  if (!p) return deny("unknown_persona");
  const u = await db.query.users.findFirst({ where: eq(t.users.id, p.userId) });
  if (!u || u.schoolId !== ci.schoolId) return deny("other_school", { persona: key }); // personas never cross schools
  await db.batch([db.update(t.channelIdentities).set({ personaUserId: p.userId }).where(where), row("ok", { persona: key, to: p.userId })]);
  return { ok: true, testingAs: p.label, userId: p.userId, schoolId: ci.schoolId };
}

// The user a chat identity acts as, plus the "Testing as: ..." label while a persona is active.
// The channel layer should resolve identities through this; outside dev the persona column is ignored.
export async function channelUser(db: DB, env: { ENVIRONMENT?: string }, channel: string, channelUserId: string) {
  const ci = await db.query.channelIdentities.findFirst({ where: and(eq(t.channelIdentities.channel, channel), eq(t.channelIdentities.channelUserId, channelUserId)) });
  if (!ci) return null;
  const persona = personaEnabled(env) && ci.personaUserId ? ci.personaUserId : null;
  return {
    userId: persona ?? ci.userId, realUserId: ci.userId, schoolId: ci.schoolId,
    testingAs: persona ? (Object.values(PERSONAS).find((p) => p.userId === persona)?.label ?? "another user") : null,
  };
}

// Landing page form. Audit carries the role only, never the name or phone.
export async function submitDemoRequest(db: DB, r: { name: string; school: string; role: string; phone: string; email?: string }, correlationId: string) {
  const id = uid();
  await db.batch([
    db.insert(t.demoRequests).values({ id, ...r, email: r.email ?? null }),
    db.insert(t.auditEvents).values({ id: uid(), schoolId: "public", correlationId, actorId: null, actorKind: "system", action: "demo.request", resourceKind: "demo_request", resourceId: id, outcome: "ok", detail: { role: r.role } }),
  ]);
  return { id };
}

// ---------- Idempotency-Key store ----------
// Not tenant data in itself, but responses hold school data, so a row is only ever read back by the same
// caller (scope), route and key.
export const IDEM_TTL_MS = 24 * 3600_000;
const IDEM_PENDING_MS = 10 * 60_000; // a claim with no result after this is treated as abandoned (isolate died mid-request)
type IdemRef = { scope: string; route: string; key: string };
const idemWhere = (r: IdemRef) => and(eq(t.idempotencyKeys.scope, r.scope), eq(t.idempotencyKeys.route, r.route), eq(t.idempotencyKeys.key, r.key));
export type IdemClaim = { kind: "new"; token: string } | { kind: "replay"; status: number; contentType: string | null; response: string } | { kind: "mismatch" } | { kind: "in_progress" };

export async function claimIdempotency(db: DB, r: IdemRef & { bodyHash: string; now: Date }): Promise<IdemClaim> {
  await db.delete(t.idempotencyKeys).where(and(idemWhere(r), or(
    lt(t.idempotencyKeys.createdAt, new Date(r.now.getTime() - IDEM_TTL_MS)),
    and(isNull(t.idempotencyKeys.status), lt(t.idempotencyKeys.createdAt, new Date(r.now.getTime() - IDEM_PENDING_MS))),
  )));
  const token = uid();
  const ins = await db.insert(t.idempotencyKeys).values({ scope: r.scope, route: r.route, key: r.key, bodyHash: r.bodyHash, token, createdAt: r.now }).onConflictDoNothing().run();
  if (changed(ins)) return { kind: "new", token };
  const row = await db.query.idempotencyKeys.findFirst({ where: idemWhere(r) });
  if (!row || row.status === null) return { kind: "in_progress" };
  if (row.bodyHash !== r.bodyHash) return { kind: "mismatch" };
  return { kind: "replay", status: row.status, contentType: row.contentType, response: row.response ?? "" };
}

// For the cron: drop rows past the 24 h window, at most `limit` per call so one run stays short. Returns rows removed.
export async function purgeIdempotency(db: DB, now = new Date(), limit = 1000) {
  const r = await db.run(sql`DELETE FROM idempotency_keys WHERE rowid IN (SELECT rowid FROM idempotency_keys WHERE created_at < ${now.getTime() - IDEM_TTL_MS} LIMIT ${limit})`);
  return (r as { meta?: { changes?: number } }).meta?.changes ?? 0;
}

// Stores the outcome, or frees the key (res null) so a retry after a server error runs again.
// Matched on the claim token, so a request that outlived its claim never overwrites a later one.
export async function finishIdempotency(db: DB, r: IdemRef & { token: string }, res: { status: number; contentType: string | null; response: string } | null) {
  const mine = and(idemWhere(r), eq(t.idempotencyKeys.token, r.token));
  if (!res) await db.delete(t.idempotencyKeys).where(mine);
  else await db.update(t.idempotencyKeys).set(res).where(mine);
}

// The step that decided a chain, by the rule traceFacts uses: the last denied or failed event, else the last
// skipped, else the last. traceFacts keeps every recent non-ok event and the latest one, so the full list and its
// cut agree; this returns the event's id, which the cut only gives as a position.
export function decidingEvent(events: TraceEvent[]) {
  const sorted = events.filter((e) => !Number.isNaN(Date.parse(e.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.id ?? "").localeCompare(b.id ?? ""));
  const last = (pred: (o: string) => boolean) => [...sorted].reverse().find((e) => pred(e.outcome));
  return last((o) => o === "denied" || o === "failed") ?? last((o) => o === "skipped") ?? sorted.at(-1);
}

// ---------- document sections (pure) ----------
export const EXTRACTOR_VERSION = "md-v1";
const SECTION_TARGET = 3000; // characters; long sections are cut at paragraph breaks near this size
// Markdown -> numbered sections: one per heading (#, ##, ###); text before the first heading is "Introduction".
// A document with no headings is cut into paragraph runs, so the model still gets small pieces.
export function splitSections(md: string): { id: number; heading: string; text: string }[] {
  const lines = md.replace(/\r/g, "").split("\n");
  const raw: { heading: string; text: string[] }[] = [{ heading: "Introduction", text: [] }];
  for (const line of lines) {
    const h = /^#{1,3}\s+(.+?)\s*#*$/.exec(line);
    if (h) raw.push({ heading: h[1]!.trim().slice(0, 120), text: [] });
    else raw.at(-1)!.text.push(line);
  }
  const out: { heading: string; text: string }[] = [];
  for (const r of raw) {
    const body = r.text.join("\n").trim();
    if (!body && r.heading === "Introduction") continue;
    if (body.length <= SECTION_TARGET) { out.push({ heading: r.heading, text: body }); continue; }
    let chunk = "", part = 1;
    for (const para of body.split(/\n\s*\n/)) {
      if (chunk && chunk.length + para.length > SECTION_TARGET) { out.push({ heading: `${r.heading} (part ${part++})`, text: chunk.trim() }); chunk = ""; }
      chunk += para + "\n\n";
    }
    if (chunk.trim()) out.push({ heading: part > 1 ? `${r.heading} (part ${part})` : r.heading, text: chunk.trim() });
  }
  return out.map((x, id) => ({ id, ...x }));
}

// ---------- roster matching (pure) ----------
export const normName = (s: string) => s.normalize("NFKD").replace(/[^\p{L}\p{N} ]/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
export const normPhone = (s?: string | null) => (s ?? "").replace(/\D/g, "").slice(-10);
export const rosterClassLabel = (name: string) => classKey(name) || name.normalize("NFKC").toLowerCase().trim();
export const rosterKey = (name: string, classId: string, phone?: string | null) => `${normName(name)}|${classId}|${normPhone(phone)}`;
export function editDistance(a: string, b: string) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length]!;
}

// ---------- the scoped repository ----------

export function repo(db: DB, actor: Actor, ctx: RepoCtx) {
  const S = actor.schoolId;
  const now = () => ctx.now?.() ?? new Date();
  const actorKind = ctx.actorKind ?? "user";

  const auditRow = (action: string, kind: string | null, id: string | null, outcome: "ok" | "denied" | "failed" | "skipped", detail?: unknown) =>
    ({ id: uid(), schoolId: S, correlationId: ctx.correlationId, actorId: actor.userId, actorKind, action, resourceKind: kind, resourceId: id, outcome, detail: detail ?? null, at: now() });
  const audit = (...a: Parameters<typeof auditRow>) => db.insert(t.auditEvents).values(auditRow(...a));

  async function guard(action: Action, res: { classId?: string; studentId?: string; teacherId?: string; schoolId?: string }, ref: [string, string | null] = ["school", S]) {
    const d = can(actor, action, { schoolId: res.schoolId ?? S, classId: res.classId, studentId: res.studentId, teacherId: res.teacherId });
    if (d.allow) return;
    await audit(action, ref[0], ref[1], "denied", { reason: d.reason, classId: res.classId, studentId: res.studentId, teacherId: res.teacherId });
    throw new ForbiddenError(d.reason);
  }
  async function found<R>(row: R | undefined, kind: string, id: string, action: string): Promise<R> {
    if (row) return row;
    await audit(action, kind, id, "denied", { reason: "not_found" }); // includes ids from other schools
    throw new NotFoundError(kind);
  }
  const live = (e: T.LiveEvent) => { try { void ctx.live?.(e); } catch { /* dashboards are best effort */ } };
  const staff = actor.role === "admin" || actor.role === "coordinator" || actor.role === "teacher";

  // --- loaders, always pinned to the school ---
  const getClass = async (id: string, action: string) => found(await db.query.classes.findFirst({ where: and(eq(t.classes.schoolId, S), eq(t.classes.id, id)) }), "class", id, action);
  const getStudent = async (id: string, action: string) => found(await db.query.students.findFirst({ where: and(eq(t.students.schoolId, S), eq(t.students.id, id)) }), "student", id, action);
  const getAssignment = async (id: string, action: string) => found(await db.query.assignments.findFirst({ where: and(eq(t.assignments.schoolId, S), eq(t.assignments.id, id)) }), "assignment", id, action);
  async function getWork(id: string, action: string) {
    const [row] = await db.select({ w: t.workItems, classId: t.assignments.classId, dueAt: t.assignments.dueAt, assignmentState: t.assignments.state, studentName: t.students.name })
      .from(t.workItems).innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId)).innerJoin(t.students, eq(t.students.id, t.workItems.studentId))
      .where(and(eq(t.workItems.schoolId, S), eq(t.workItems.id, id)));
    return found(row, "work_item", id, action);
  }
  const mustBeOpen = (w: { assignmentState: string }) => { if (w.assignmentState !== "published") throw new ConflictError(`assignment is ${w.assignmentState}`); };
  const getTeacher = async (id: string, action: string) => found(await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, id), eq(t.users.role, "teacher")) }), "teacher", id, action);
  const getRoom = async (id: string, action: string) => found(await db.query.rooms.findFirst({ where: and(eq(t.rooms.schoolId, S), eq(t.rooms.id, id)) }), "room", id, action);
  const school = async () => (await db.query.schools.findFirst({ where: eq(t.schools.id, S) }))!;
  // Duty hours from the newest policy version; tracking is served only inside them.
  async function onDuty(at: Date) {
    const [s, p] = await Promise.all([school(), db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) })]);
    const { hhmm } = localParts(at, s.timezone);
    const duty = dutyHours(p);
    return { s, on: hhmm >= duty.dutyStart && hhmm < duty.dutyEnd };
  }

  const toWorkItem = (r: Awaited<ReturnType<typeof getWork>>): T.WorkItem => ({
    view: "full", id: r.w.id, assignmentId: r.w.assignmentId, studentId: r.w.studentId, studentName: r.studentName, state: r.w.state,
    blockedReason: r.w.blockedReason, lastActivityAt: iso(r.w.lastActivityAt), overdue: isOverdue(r.dueAt, r.w.state, now()),
  });

  async function summaries(rows: (typeof t.assignments.$inferSelect)[]): Promise<T.AssignmentSummary[]> {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const authors = await db.select({ id: t.users.id, name: t.users.name }).from(t.users).where(and(eq(t.users.schoolId, S), inArray(t.users.id, [...new Set(rows.map((r) => r.createdBy))])));
    const counts = await db.select({ a: t.workItems.assignmentId, s: t.workItems.state, n: sql<number>`count(*)` }).from(t.workItems)
      .where(and(eq(t.workItems.schoolId, S), inArray(t.workItems.assignmentId, ids))).groupBy(t.workItems.assignmentId, t.workItems.state);
    return rows.map((a) => {
      const c = Object.fromEntries(WORK_STATES.map((s) => [s, 0])) as T.WorkCounts;
      for (const x of counts) if (x.a === a.id) c[x.s] = Number(x.n);
      const open = WORK_STATES.filter((s) => s !== "submitted" && s !== "completed").reduce((n, s) => n + c[s], 0);
      return { id: a.id, classId: a.classId, title: a.title, subject: a.subject, dueAt: a.dueAt.toISOString(), state: a.state,
        createdBy: { id: a.createdBy, name: authors.find((u) => u.id === a.createdBy)?.name ?? "Unknown" }, counts: c, overdue: a.dueAt < now() ? open : 0 };
    });
  }

  // Guarded state change + audit in one batch. Throws Conflict if someone else moved it first.
  async function moveWork(w: Awaited<ReturnType<typeof getWork>>, event: WorkEvent, action: Action, extra: { blockedReason?: string | null; blockedDoubtId?: string | null } = {}, then: (db: DB) => BatchItem<"sqlite">[] = () => []) {
    let to: WorkState;
    try { to = next(WORK, w.w.state, event); } catch { await audit(action, "work_item", w.w.id, "denied", { reason: "illegal_transition", from: w.w.state, event }); throw new ConflictError(`cannot ${event} from ${w.w.state}`); }
    const res = await batch(db, [
      db.update(t.workItems).set({ state: to, lastActivityAt: now(), blockedReason: to === "blocked" ? (extra.blockedReason ?? null) : null, blockedDoubtId: to === "blocked" ? (extra.blockedDoubtId ?? null) : null })
        .where(and(eq(t.workItems.schoolId, S), eq(t.workItems.id, w.w.id), eq(t.workItems.state, w.w.state))),
      insertIfChanged(db, t.auditEvents, auditRow(action, "work_item", w.w.id, "ok", { event, from: w.w.state, to })),
      ...then(db),
    ]);
    if (!changed(res[0])) throw new ConflictError("work item changed, reload");
    live({ type: "work.changed", workItemId: w.w.id, assignmentId: w.w.assignmentId, classId: w.classId, state: to });
    return toWorkItem({ ...w, w: { ...w.w, state: to, lastActivityAt: now(), blockedReason: to === "blocked" ? (extra.blockedReason ?? null) : null } });
  }

  async function slotsFor(teacherIds?: string[]) {
    return db.select().from(t.timetableSlots).where(and(eq(t.timetableSlots.schoolId, S), teacherIds ? inArray(t.timetableSlots.teacherId, teacherIds) : undefined));
  }
  async function roomBuildings() {
    const rows = await db.select({ id: t.rooms.id, b: t.rooms.buildingId }).from(t.rooms).where(eq(t.rooms.schoolId, S));
    const m = new Map(rows.map((r) => [r.id, r.b]));
    return (roomId: string) => m.get(roomId) ?? null;
  }

  const checkDate = (d: string) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw new ValidationError("date must be YYYY-MM-DD"); return d; };
  const currentRow = sql`not exists (select 1 from attendance b where b.supersedes_id = ${t.attendance.id})`;
  async function currentFor(kind: "student" | "teacher", date: string, subjectIds: string[]) {
    if (!subjectIds.length) return new Map<string, typeof t.attendance.$inferSelect>();
    const rows = await db.select().from(t.attendance).where(and(eq(t.attendance.schoolId, S), eq(t.attendance.subjectKind, kind), eq(t.attendance.date, date), inArray(t.attendance.subjectId, subjectIds), currentRow));
    return new Map(rows.map((r) => [r.subjectId, r]));
  }
  // Appends a row only where the status or note changes, pointing at the row it corrects. A concurrent mark makes
  // one of the unique indexes fail and the whole batch roll back, reported as a conflict.
  async function writeMarks(kind: "student" | "teacher", date: string, source: "web" | "chat" | "import",
    entries: { subjectId: string; classId: string | null; status: T.AttendanceStatus; note: string | null }[], ref: { action: string; kind: string; id: string }) {
    const cur = await currentFor(kind, date, entries.map((e) => e.subjectId));
    const rows = entries.filter((e) => { const c = cur.get(e.subjectId); return !c || c.status !== e.status || (c.note ?? null) !== e.note; })
      .map((e) => ({ id: uid(), schoolId: S, subjectKind: kind, subjectId: e.subjectId, classId: e.classId, date, status: e.status, note: e.note?.slice(0, 300) ?? null, markedBy: actor.userId, source, supersedesId: cur.get(e.subjectId)?.id ?? null, createdAt: now() }));
    if (rows.length) {
      try {
        await batch(db, [...rows.map((r) => db.insert(t.attendance).values(r)), audit(ref.action, ref.kind, ref.id, "ok", { date, written: rows.length, corrected: rows.filter((r) => r.supersedesId).length })]);
      } catch (e) {
        if (String(e).includes("UNIQUE")) throw new ConflictError("attendance changed, reload");
        throw e;
      }
    }
    return { written: rows.length, unchanged: entries.length - rows.length };
  }
  async function openCover(teacherId: string, date: string) {
    const slots = (await slotsFor([teacherId])).filter((x) => x.weekday === weekdayOf(date));
    if (!slots.length) { await audit("cover.request", "teacher", teacherId, "skipped", { date, reason: "no_slots" }); return 0; }
    await batch(db, [
      ...slots.map((x) => db.insert(t.coverRequests).values({ id: uid(), schoolId: S, absentTeacherId: teacherId, slotId: x.id, date, state: "open" })
        .onConflictDoUpdate({ target: [t.coverRequests.slotId, t.coverRequests.date], set: { state: "open", coverTeacherId: null }, setWhere: sql`${t.coverRequests.state} = 'cancelled'` })),
      audit("cover.request", "teacher", teacherId, "ok", { date, slots: slots.length }),
    ]);
    const reqs = await db.select({ id: t.coverRequests.id, state: t.coverRequests.state }).from(t.coverRequests).where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.absentTeacherId, teacherId), eq(t.coverRequests.date, date)));
    for (const c of reqs) live({ type: "cover.changed", coverRequestId: c.id, state: c.state });
    return slots.length;
  }
  // A corrected absence takes its cover back: open requests always, assigned cover only for lessons not started yet,
  // so the record of who covered what already stays.
  async function cancelCover(teacherId: string, date: string) {
    const { date: today, hhmm } = localParts(now(), (await school()).timezone);
    const reqs = await db.select({ id: t.coverRequests.id, state: t.coverRequests.state, start: t.timetableSlots.start }).from(t.coverRequests)
      .innerJoin(t.timetableSlots, eq(t.timetableSlots.id, t.coverRequests.slotId))
      .where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.absentTeacherId, teacherId), eq(t.coverRequests.date, date), inArray(t.coverRequests.state, ["open", "proposed", "assigned"])));
    const future = (start: string) => date > today || (date === today && start > hhmm);
    const ids = reqs.filter((r) => r.state !== "assigned" || future(r.start)).map((r) => r.id);
    await batch(db, [
      ...(ids.length ? [db.update(t.coverRequests).set({ state: "cancelled" }).where(and(eq(t.coverRequests.schoolId, S), inArray(t.coverRequests.id, ids)))] : []),
      audit("cover.cancel", "teacher", teacherId, "ok", { date, reason: "attendance_corrected", cancelled: ids.length, kept: reqs.length - ids.length }),
    ]);
    for (const id of ids) live({ type: "cover.changed", coverRequestId: id, state: "cancelled" });
  }
  async function subjectNames(kind: "student" | "teacher", ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = kind === "student"
      ? await db.select({ id: t.students.id, name: t.students.name }).from(t.students).where(and(eq(t.students.schoolId, S), inArray(t.students.id, ids)))
      : await db.select({ id: t.users.id, name: t.users.name }).from(t.users).where(and(eq(t.users.schoolId, S), inArray(t.users.id, ids)));
    return new Map(rows.map((r) => [r.id, r.name]));
  }
  // Who may see which attendance rows, as one SQL condition (always current rows in the date range); null = none.
  async function attendanceScope(q: AttendanceQuery): Promise<SQL | null> {
    const to = q.to ? checkDate(q.to) : localParts(now(), (await school()).timezone).date;
    const from = q.from ? checkDate(q.from) : new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
    const base = and(eq(t.attendance.schoolId, S), eq(t.attendance.subjectKind, q.kind), gte(t.attendance.date, from), lte(t.attendance.date, to), currentRow);
    const gradeClasses = q.gradeId ? (await db.select({ id: t.classes.id }).from(t.classes).where(and(eq(t.classes.schoolId, S), eq(t.classes.gradeId, q.gradeId)))).map((x) => x.id) : null;
    if (q.kind === "student") {
      const action = "attendance.student.view" as const;
      let cond: SQL | undefined;
      if (q.studentId) { const st = await getStudent(q.studentId, action); await guard(action, { classId: st.classId, studentId: st.id }, ["student", st.id]); cond = eq(t.attendance.subjectId, st.id); }
      else if (q.classId) { await getClass(q.classId, action); await guard(action, { classId: q.classId }, ["class", q.classId]); cond = eq(t.attendance.classId, q.classId); }
      else if (actor.role === "admin") { await guard(action, {}); }
      else if (actor.role === "teacher" || actor.role === "coordinator") { if (!actor.classIds?.length) return null; cond = inArray(t.attendance.classId, actor.classIds); }
      else if (actor.role === "student") { await guard(action, { studentId: actor.studentId }); cond = eq(t.attendance.subjectId, actor.studentId!); }
      else if (actor.role === "guardian") { if (!actor.childIds?.length) return null; cond = inArray(t.attendance.subjectId, actor.childIds); }
      else await guard(action, {});
      return and(base, cond, gradeClasses ? inArray(t.attendance.classId, gradeClasses.length ? gradeClasses : ["-"]) : undefined)!;
    }
    const action = "attendance.teacher.view" as const;
    let cond: SQL | undefined;
    if (q.teacherId) { await getTeacher(q.teacherId, action); await guard(action, { teacherId: q.teacherId }, ["teacher", q.teacherId]); cond = eq(t.attendance.subjectId, q.teacherId); }
    else if (actor.role === "admin") { await guard(action, {}); }
    else if (actor.role === "coordinator") { if (!actor.teacherIds?.length) return null; cond = inArray(t.attendance.subjectId, actor.teacherIds); }
    else if (actor.role === "teacher") { await guard(action, { teacherId: actor.userId }); cond = eq(t.attendance.subjectId, actor.userId); }
    else await guard(action, {});
    const gradeTeachers = gradeClasses ? (gradeClasses.length ? (await db.select({ t: t.teacherClasses.teacherId }).from(t.teacherClasses).where(and(eq(t.teacherClasses.schoolId, S), inArray(t.teacherClasses.classId, gradeClasses)))).map((x) => x.t) : []) : null;
    return and(base, cond, gradeTeachers ? inArray(t.attendance.subjectId, gradeTeachers.length ? gradeTeachers : ["-"]) : undefined)!;
  }

  // ----- doubts -----
  const getDoubtRow = async (id: string, action: string) => found(await db.query.doubts.findFirst({ where: and(eq(t.doubts.schoolId, S), eq(t.doubts.id, id)) }), "doubt", id, action);
  const isOwner = (d: { studentId: string }) => actor.role === "student" && actor.studentId === d.studentId;
  async function doubtViews(rows: (typeof t.doubts.$inferSelect)[]): Promise<T.Doubt[]> {
    if (!rows.length) return [];
    const ids = rows.map((d) => d.id);
    const hideInternal = actor.role === "student" || actor.role === "guardian";
    const msgs = await db.select({ doubtId: t.doubtMessages.doubtId, body: t.doubtMessages.body, at: t.doubtMessages.createdAt }).from(t.doubtMessages)
      .where(and(eq(t.doubtMessages.schoolId, S), inArray(t.doubtMessages.doubtId, ids), hideInternal ? eq(t.doubtMessages.internal, false) : undefined)).orderBy(asc(t.doubtMessages.createdAt));
    const studs = await db.select({ id: t.students.id, name: t.students.name, userId: t.students.userId }).from(t.students)
      .where(and(eq(t.students.schoolId, S), inArray(t.students.id, [...new Set(rows.map((d) => d.studentId))])));
    const stud = new Map(studs.map((x) => [x.id, x]));
    const aIds = [...new Set(rows.map((d) => d.assignmentId).filter((x): x is string => !!x))];
    const titles = new Map(aIds.length ? (await db.select({ id: t.assignments.id, title: t.assignments.title }).from(t.assignments).where(and(eq(t.assignments.schoolId, S), inArray(t.assignments.id, aIds)))).map((a) => [a.id, a.title]) : []);
    return rows.map((d) => {
      const mine = msgs.filter((m) => m.doubtId === d.id);
      return { id: d.id, classId: d.classId, studentId: d.studentId, studentName: stud.get(d.studentId)?.name ?? "", studentUserId: stud.get(d.studentId)?.userId ?? null, assignmentId: d.assignmentId, assignmentTitle: d.assignmentId ? (titles.get(d.assignmentId) ?? null) : null,
        questionRef: d.questionRef, chapterRef: d.chapterRef, documentId: d.documentId, state: d.state, scheduledFor: d.scheduledFor, scheduledLessonId: d.scheduledLessonId, groupId: d.groupId,
        createdAt: d.createdAt.toISOString(), updatedAt: d.updatedAt.toISOString(), lastMessage: mine.at(-1)?.body ?? null, messageCount: mine.length };
    });
  }
  // Guarded state change for a doubt, audit row and any dependent rows in one batch; nothing lands on a lost race.
  async function moveDoubt(d: typeof t.doubts.$inferSelect, event: DoubtStep, action: Action, set: Partial<typeof t.doubts.$inferInsert> = {}, then: BatchItem<"sqlite">[] = []) {
    let to: T.DoubtState;
    try { to = next(DOUBT, d.state, event); } catch { await audit(action, "doubt", d.id, "denied", { reason: "illegal_transition", from: d.state, event }); throw new ConflictError(`cannot ${event} from ${d.state}`); }
    const res = await batch(db, [
      db.update(t.doubts).set({ ...set, state: to, updatedAt: now() }).where(and(eq(t.doubts.schoolId, S), eq(t.doubts.id, d.id), eq(t.doubts.state, d.state))),
      insertIfChanged(db, t.auditEvents, auditRow(action, "doubt", d.id, "ok", { event, from: d.state, to })),
      ...then,
    ]);
    if (!changed(res[0])) throw new ConflictError("doubt changed, reload");
    live({ type: "doubt.changed", doubtId: d.id, classId: d.classId, studentId: d.studentId, state: to });
    return to;
  }

  // ----- lessons -----
  const getLessonRow = async (id: string, action: string) => found(await db.query.lessons.findFirst({ where: and(eq(t.lessons.schoolId, S), eq(t.lessons.id, id)) }), "lesson", id, action);
  async function lessonViews(rows: (typeof t.lessons.$inferSelect)[]): Promise<T.Lesson[]> {
    if (!rows.length) return [];
    const slots = new Map((await db.select().from(t.timetableSlots).where(and(eq(t.timetableSlots.schoolId, S), inArray(t.timetableSlots.id, rows.map((l) => l.slotId))))).map((x) => [x.id, x]));
    const ds = await db.select({ id: t.doubts.id, lessonId: t.doubts.scheduledLessonId }).from(t.doubts)
      .where(and(eq(t.doubts.schoolId, S), inArray(t.doubts.scheduledLessonId, rows.map((l) => l.id)), sql`${t.doubts.state} <> 'resolved'`));
    return rows.map((l) => {
      const sl = slots.get(l.slotId);
      return { id: l.id, classId: l.classId, slotId: l.slotId, date: l.date, teacherId: l.teacherId, start: sl?.start ?? "", end: sl?.end ?? "", subject: sl?.subject ?? null,
        status: l.status, topic: l.topic, notesDocumentId: l.notesDocumentId, answeredAt: iso(l.answeredAt), scheduledDoubtIds: ds.filter((d) => d.lessonId === l.id).map((d) => d.id) };
    });
  }

  // ----- classroom understanding -----
  // Everything that shows how a class is getting on with one assignment, by record id. Sorted, so the hash only
  // changes when the evidence does.
  async function evidenceFor(a: typeof t.assignments.$inferSelect): Promise<T.AssignmentEvidence> {
    const ds = await db.select().from(t.doubts).where(and(eq(t.doubts.schoolId, S), eq(t.doubts.assignmentId, a.id)));
    const msgs = ds.length ? await db.select().from(t.doubtMessages).where(and(eq(t.doubtMessages.schoolId, S), inArray(t.doubtMessages.doubtId, ds.map((d) => d.id)), eq(t.doubtMessages.internal, false))).orderBy(asc(t.doubtMessages.createdAt)) : [];
    const work = await db.select().from(t.workItems).where(and(eq(t.workItems.schoolId, S), eq(t.workItems.assignmentId, a.id)));
    const subs = work.length ? await db.select().from(t.submissions).where(and(eq(t.submissions.schoolId, S), inArray(t.submissions.workItemId, work.map((w) => w.id)))) : [];
    const revs = subs.length ? await db.select().from(t.feedback).where(and(eq(t.feedback.schoolId, S), inArray(t.feedback.submissionId, subs.map((x) => x.id)), eq(t.feedback.decision, "revision"))) : [];
    const studentOf = new Map(work.map((w) => [w.id, w.studentId]));
    const subOf = new Map(subs.map((x) => [x.id, x]));
    const items: T.EvidenceItem[] = [
      ...ds.map((d) => {
        const mine = msgs.filter((m) => m.doubtId === d.id);
        return { kind: "doubt" as const, by: "student" as const, id: d.id, studentId: d.studentId, state: d.state, questionRef: d.questionRef, text: mine[0]?.body ?? "", messageIds: mine.map((m) => m.id) };
      }),
      ...work.filter((w) => w.state === "blocked").map((w) => ({ kind: "blocked" as const, by: "student" as const, id: w.id, studentId: w.studentId, doubtId: w.blockedDoubtId })),
      ...revs.map((f) => ({ kind: "revision" as const, by: "teacher" as const, id: f.id, studentId: studentOf.get(subOf.get(f.submissionId)!.workItemId) ?? "", submissionId: f.submissionId, text: f.body })),
      ...subs.filter((x) => x.attempt === 1 && x.createdAt > a.dueAt)
        .map((x) => ({ kind: "late" as const, by: "student" as const, id: x.id, studentId: studentOf.get(x.workItemId) ?? "", workItemId: x.workItemId, minutesLate: Math.round((x.createdAt.getTime() - a.dueAt.getTime()) / 60_000) })),
      ...work.filter((w) => a.dueAt < now() && !subs.some((x) => x.workItemId === w.id)).map((w) => ({ kind: "missing" as const, by: "student" as const, id: w.id, studentId: w.studentId })),
    ].sort((x, y) => x.kind.localeCompare(y.kind) || x.id.localeCompare(y.id));
    // The same hash the insight generator stores (packages/ai), so "stale" compares like with like.
    const roster = await db.select({ id: t.students.id, name: t.students.name }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, a.classId)));
    const evidenceHash = await insightEvidenceHash({ assignmentId: a.id, schoolId: S, assignmentTitle: a.title, students: roster, items });
    return { assignmentId: a.id, classId: a.classId, evidenceHash, items };
  }

  // ----- documents -----
  // R2 first, then the documents row; the same bytes in a school are one document (sha256), so a re-upload reuses it.
  async function storeDocument(bytes: ArrayBuffer, type: "notes" | "assignment_brief", classId: string) {
    if (bytes.byteLength > MAX_UPLOAD) throw new ValidationError("too_large", { maxBytes: MAX_UPLOAD });
    const mime = sniffMime(new Uint8Array(bytes));
    if (!mime) throw new ValidationError("unsupported file type");
    if (!ctx.files) throw new Error("R2 binding missing");
    const sha = await sha256Hex(bytes);
    const fileKey = `${S}/${sha}`;
    await ctx.files.put(fileKey, bytes, { httpMetadata: { contentType: mime } });
    await db.insert(t.documents).values({ id: uid(), schoolId: S, sha256: sha, fileKey, mime, bytes: bytes.byteLength, type, ownerKind: "class", ownerId: classId, uploadedBy: actor.userId }).onConflictDoNothing();
    return (await db.query.documents.findFirst({ where: and(eq(t.documents.schoolId, S), eq(t.documents.sha256, sha)) }))!;
  }
  // A document is the class's work material: its teachers, the uploader and admins may extract or read it.
  async function getReadableDocument(id: string) {
    const d = await found(await db.query.documents.findFirst({ where: and(eq(t.documents.schoolId, S), eq(t.documents.id, id)) }), "document", id, "assignment.create");
    if (d.uploadedBy === actor.userId) return d;
    await guard("assignment.create", { classId: d.ownerKind === "class" ? d.ownerId : undefined }, ["document", id]);
    return d;
  }

  // ----- roster across classes -----
  // Students in this school outside one class, by normalised name and phone: the same child listed under a new class.
  async function studentsElsewhere(classId: string) {
    const rows = await db.select({ id: t.students.id, name: t.students.name, classId: t.students.classId, key: t.students.rosterKey, userId: t.students.userId })
      .from(t.students).where(and(eq(t.students.schoolId, S), ne(t.students.classId, classId)));
    return rows.map((s) => { const [n, , p] = s.key.split("|"); return { ...s, n: n!, p: p ?? "" }; });
  }
  // What a move would touch, so staff decide with it in view. Never applied here.
  async function describeElsewhere(hits: Awaited<ReturnType<typeof studentsElsewhere>>, phone: string): Promise<T.RosterElsewhere[]> {
    const ids = hits.map((h) => h.id);
    const open = await db.select({ id: t.workItems.studentId, n: sql<number>`count(*)` }).from(t.workItems)
      .where(and(eq(t.workItems.schoolId, S), inArray(t.workItems.studentId, ids), ne(t.workItems.state, "completed"))).groupBy(t.workItems.studentId);
    const gs = await db.select({ id: t.studentGuardians.studentId, n: sql<number>`count(*)` }).from(t.studentGuardians)
      .where(and(eq(t.studentGuardians.schoolId, S), inArray(t.studentGuardians.studentId, ids))).groupBy(t.studentGuardians.studentId);
    const cls = new Map((await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S))).map((c) => [c.id, c.name]));
    return hits.map((h) => ({ studentId: h.id, name: h.name, classId: h.classId, className: cls.get(h.classId) ?? "", samePhone: !!phone && h.p === phone,
      openWork: Number(open.find((o) => o.id === h.id)?.n ?? 0), guardians: Number(gs.find((g) => g.id === h.id)?.n ?? 0), linked: !!h.userId }));
  }

  // ----- invitations and access changes -----
  const inviteState = (i: typeof t.invites.$inferSelect): T.InviteState => (i.usedAt ? "accepted" : i.revokedAt ? "revoked" : i.expiresAt < now() ? "expired" : "pending");
  const dropLive = (userIds: (string | null | undefined)[]) => Promise.all(userIds.filter((x): x is string => !!x).map((u) => ctx.dropLive?.(u).catch(() => undefined)));
  async function namesOf(ids: string[]) {
    if (!ids.length) return [];
    return db.select({ userId: t.users.id, name: t.users.name, role: t.users.role }).from(t.users).where(and(eq(t.users.schoolId, S), inArray(t.users.id, ids)));
  }
  const classStaff = async (classId: string) => (await db.select({ t: t.teacherClasses.teacherId }).from(t.teacherClasses).where(and(eq(t.teacherClasses.schoolId, S), eq(t.teacherClasses.classId, classId)))).map((x) => x.t);
  const classCoordinators = async (classId: string) => (await db.select({ u: t.coordinatorScopes.userId }).from(t.coordinatorScopes)
    .innerJoin(t.classes, eq(t.classes.gradeId, t.coordinatorScopes.gradeId)).where(and(eq(t.coordinatorScopes.schoolId, S), eq(t.classes.id, classId)))).map((x) => x.u);

  // ----- data & privacy (#89) -----
  const activeHolds = () => db.select().from(t.retentionHolds).where(and(eq(t.retentionHolds.schoolId, S), isNull(t.retentionHolds.releasedAt)));
  const cutoff = (k: RetentionKey) => new Date(now().getTime() - (RETENTION.find((r) => r.key === k)!.windowDays ?? 0) * 86_400_000);
  // What each cleanable category would change now, as one SQL condition per category (school-scoped, past its window).
  const dueWhere = (k: RetentionKey): SQL => {
    const cut = cutoff(k).getTime();
    switch (k) {
      case "chat_messages": return sql`school_id = ${S} AND status IN ('done', 'failed', 'dead') AND received_at < ${cut}
        AND (json_extract(envelope, '$.text') IS NOT NULL OR json_extract(envelope, '$.from.displayName') IS NOT NULL OR json_extract(envelope, '$.location') IS NOT NULL)`;
      case "sent_messages": return sql`school_id = ${S} AND status IN ('sent', 'failed', 'dead', 'cancelled') AND created_at < ${cut} AND coalesce(json_extract(payload, '$.text'), '') <> ''`;
      case "staff_locations": return sql`school_id = ${S} AND at < ${cut}`;
      case "model_telemetry": return sql`school_id = ${S} AND at < ${cut}`;
      case "exports": return sql`school_id = ${S} AND kind = 'export' AND file_key IS NOT NULL AND expires_at < ${now().getTime()}`;
      default: return sql`0`;
    }
  };
  const TABLE: Partial<Record<RetentionKey, string>> = { chat_messages: "inbound_messages", sent_messages: "outbox", staff_locations: "teacher_checkins", model_telemetry: "ai_runs", exports: "data_jobs" };
  async function dueCounts(): Promise<Partial<Record<RetentionKey, number>>> {
    const out: Partial<Record<RetentionKey, number>> = {};
    for (const k of CLEANABLE) out[k] = Number((await db.get<{ n: number }>(sql`SELECT count(*) AS n FROM ${sql.identifier(TABLE[k]!)} WHERE ${dueWhere(k)}`))?.n ?? 0);
    return out;
  }
  /** Cleans one category and returns how many rows changed. Safe to repeat: the condition excludes what is already done. */
  async function cleanCategory(k: RetentionKey): Promise<number> {
    const before = (await dueCounts())[k] ?? 0;
    if (!before) return 0;
    if (k === "chat_messages") await db.run(sql`UPDATE inbound_messages SET envelope = json_remove(envelope, '$.text', '$.from.displayName', '$.location') WHERE ${dueWhere(k)}`);
    else if (k === "sent_messages") await db.run(sql`UPDATE outbox SET payload = json_set(payload, '$.text', '', '$.redacted', json('true')) WHERE ${dueWhere(k)}`);
    else if (k === "staff_locations" || k === "model_telemetry") await db.run(sql`DELETE FROM ${sql.identifier(TABLE[k]!)} WHERE ${dueWhere(k)}`);
    else if (k === "exports") {
      const rows = await db.all<{ id: string; file_key: string }>(sql`SELECT id, file_key FROM data_jobs WHERE ${dueWhere(k)}`);
      for (const r of rows) { await ctx.files?.delete(r.file_key); await db.update(t.dataJobs).set({ fileKey: null }).where(and(eq(t.dataJobs.schoolId, S), eq(t.dataJobs.id, r.id))); }
    }
    return before;
  }
  async function newJob(kind: "cleanup" | "export" | "offboard", scope: Record<string, unknown>, plan: Record<string, unknown>, ttl: number): Promise<T.DataJob> {
    const job = { id: uid(), schoolId: S, kind, state: "previewed" as const, scope, plan, requestedBy: actor.userId, createdAt: now(), expiresAt: new Date(now().getTime() + ttl) };
    await batch(db, [db.insert(t.dataJobs).values(job), audit("privacy.preview", "data_job", job.id, "ok", { kind })]);
    return jobView({ ...job, result: null, fileKey: null, runBy: null, ranAt: null });
  }
  function jobView(j: typeof t.dataJobs.$inferSelect): T.DataJob {
    return { id: j.id, kind: j.kind, state: j.state, scope: j.scope, plan: j.plan, result: j.result ?? null, requestedBy: j.requestedBy, runBy: j.runBy,
      createdAt: j.createdAt.toISOString(), ranAt: j.ranAt?.toISOString() ?? null, expiresAt: j.expiresAt.toISOString(),
      downloadable: j.kind === "export" && j.state === "done" && !!j.fileKey && j.expiresAt > now() };
  }
  /** One student's records, and nobody else's: no other students, no staff-only notes, no AI prompts. */
  async function exportStudent(studentId: string) {
    const st = await getStudent(studentId, "school.configure");
    const cls = await db.query.classes.findFirst({ where: and(eq(t.classes.schoolId, S), eq(t.classes.id, st.classId)) });
    const attendance = await db.select({ date: t.attendance.date, status: t.attendance.status, note: t.attendance.note }).from(t.attendance)
      .where(and(eq(t.attendance.schoolId, S), eq(t.attendance.subjectKind, "student"), eq(t.attendance.subjectId, st.id))).orderBy(asc(t.attendance.date), asc(t.attendance.createdAt));
    const items = await db.select({ id: t.workItems.id, state: t.workItems.state, title: t.assignments.title, subject: t.assignments.subject, dueAt: t.assignments.dueAt })
      .from(t.workItems).innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId)).where(and(eq(t.workItems.schoolId, S), eq(t.workItems.studentId, st.id)));
    const subs = items.length ? await db.select().from(t.submissions).where(and(eq(t.submissions.schoolId, S), inArray(t.submissions.workItemId, items.map((i) => i.id)))) : [];
    const fb = subs.length ? await db.select({ submissionId: t.feedback.submissionId, decision: t.feedback.decision, body: t.feedback.body, createdAt: t.feedback.createdAt }).from(t.feedback)
      .where(and(eq(t.feedback.schoolId, S), inArray(t.feedback.submissionId, subs.map((x) => x.id)))) : [];
    const doubts = await db.select({ id: t.doubts.id, state: t.doubts.state, createdAt: t.doubts.createdAt }).from(t.doubts).where(and(eq(t.doubts.schoolId, S), eq(t.doubts.studentId, st.id)));
    const msgs = doubts.length ? await db.select({ doubtId: t.doubtMessages.doubtId, body: t.doubtMessages.body, createdAt: t.doubtMessages.createdAt }).from(t.doubtMessages)
      .where(and(eq(t.doubtMessages.schoolId, S), inArray(t.doubtMessages.doubtId, doubts.map((d) => d.id)), eq(t.doubtMessages.internal, false))).orderBy(asc(t.doubtMessages.createdAt)) : [];
    const guardians = await db.select({ name: t.users.name }).from(t.studentGuardians).innerJoin(t.users, eq(t.users.id, t.studentGuardians.guardianId))
      .where(and(eq(t.studentGuardians.schoolId, S), eq(t.studentGuardians.studentId, st.id)));
    const iso = (d: Date | null) => d?.toISOString() ?? null;
    return {
      exportedAt: now().toISOString(), school: (await school()).name, student: { name: st.name, class: cls?.name ?? null }, guardians: guardians.map((g) => g.name),
      attendance,
      work: items.map((i) => ({ title: i.title, subject: i.subject, dueAt: iso(i.dueAt), state: i.state,
        submissions: subs.filter((x) => x.workItemId === i.id).map((x) => ({ attempt: x.attempt, text: x.text, hasFile: !!x.fileKey, at: iso(x.createdAt),
          feedback: fb.filter((f) => f.submissionId === x.id).map((f) => ({ decision: f.decision, body: f.body, at: iso(f.createdAt) })) })) })),
      doubts: doubts.map((d) => ({ state: d.state, at: iso(d.createdAt), messages: msgs.filter((m) => m.doubtId === d.id).map((m) => ({ body: m.body, at: iso(m.createdAt) })) })),
    };
  }

  // ----- briefs -----
  type BriefReadInput = { text: string; pasted: boolean; original?: { name: string; mime: string; bytes: ArrayBuffer }; classLabel: string };
  type BriefRead = { fields: unknown; ambiguities: unknown[]; injection: unknown[]; promptVersion: string; model: string;
    text?: string; dueAt?: { iso: string } | null; quality?: { poorScan: boolean } };
  const BRIEF_FIELDS = ["title", "subject", "dueAt", "instructions"] as const;
  const REQUIRED: readonly T.BriefField[] = ["title", "dueAt", "instructions"];
  const BRIEF_EXPIRY_MS = 14 * 86_400_000;
  const ASK: Record<T.BriefField, string> = { title: "What should the assignment be called?", subject: "Which subject is this?", dueAt: "When is it due?", instructions: "What should students do?" };
  type BriefRow = typeof t.briefs.$inferSelect;
  type Parsed = { fields?: Record<string, { value: unknown; confidence: number; sourceQuote: string }>; injection?: { text?: string; quote?: string }[]; promptVersion?: string; model?: string };
  // Briefs left untouched for two weeks can no longer be published; marked lazily whenever briefs are read.
  const expireBriefs = () => db.update(t.briefs).set({ state: "expired" })
    .where(and(eq(t.briefs.schoolId, S), inArray(t.briefs.state, ["needs_input", "ready", "failed"]), lt(t.briefs.updatedAt, new Date(now().getTime() - BRIEF_EXPIRY_MS))));
  async function getBrief(id: string, action: Action = "assignment.create") {
    await expireBriefs();
    const b = await found(await db.query.briefs.findFirst({ where: and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id)) }), "brief", id, action);
    await guard(action, { classId: b.classId }, ["brief", id]);
    return b;
  }
  const effective = (b: BriefRow, f: T.BriefField) => {
    const v = b.values[f];
    return v !== undefined && v !== null && v !== "" ? v : ((b.parsed as Parsed | null)?.fields?.[f]?.value ?? null);
  };
  // Open questions: the model's ambiguities on fields the teacher edits, plus any required field still empty. A field
  // the teacher has set answers its questions. Class questions are dropped: the teacher chose the class.
  function briefQuestions(b: BriefRow): T.BriefQuestion[] {
    const qs: T.BriefQuestion[] = (b.ambiguities ?? []).filter((a) => (BRIEF_FIELDS as readonly string[]).includes(a.field))
      .map((a) => ({ ...a, answered: b.values[a.field] !== undefined && b.values[a.field] !== null && b.values[a.field] !== "" }));
    for (const f of REQUIRED) if (effective(b, f) === null && !qs.some((q) => q.field === f)) qs.push({ field: f, reason: "missing", question: ASK[f], answered: false });
    return qs;
  }
  const nextState = (b: BriefRow) => (briefQuestions(b).some((q) => !q.answered) ? "needs_input" : "ready") as T.BriefState;
  async function briefView(b: BriefRow): Promise<T.Brief> {
    const p = (b.parsed as Parsed | null) ?? {};
    const fields = Object.fromEntries(BRIEF_FIELDS.map((f) => [f, { suggested: p.fields?.[f]?.value ?? null, confidence: p.fields?.[f]?.confidence ?? null, sourceQuote: p.fields?.[f]?.sourceQuote ?? null, value: b.values[f] ?? null }])) as T.Brief["fields"];
    return { id: b.id, classId: b.classId, authorId: b.authorId, documentId: b.documentId, hasPastedText: !!b.pastedText, state: b.state, failure: b.failure ?? null, fields,
      questions: briefQuestions(b), warnings: (p.injection ?? []).map((x) => x.quote ?? x.text ?? "Instruction-like text was found and ignored."),
      timezone: (await school()).timezone, version: b.version, assignmentId: b.assignmentId, createdAt: b.createdAt.toISOString(), updatedAt: b.updatedAt.toISOString() };
  }
  // Same checks as the manual form, plus a due date in the future.
  function checkBriefValues(v: Partial<Record<T.BriefField, string | null>>) {
    if (v.title !== undefined && v.title !== null && !(v.title.trim() && v.title.length <= 200)) throw new ValidationError("title must be 1 to 200 characters");
    if (v.subject !== undefined && v.subject !== null && v.subject.length > 60) throw new ValidationError("subject is at most 60 characters");
    if (v.instructions !== undefined && v.instructions !== null && v.instructions.length > 20_000) throw new ValidationError("instructions are at most 20,000 characters");
    if (v.dueAt !== undefined && v.dueAt !== null) {
      const d = Date.parse(v.dueAt);
      if (Number.isNaN(d) || !/[zZ]|[+-]\d\d:\d\d$/.test(v.dueAt)) throw new ValidationError("dueAt must be an ISO date with a time zone");
      if (d <= now().getTime()) throw new ValidationError("dueAt must be in the future");
    }
  }

  const self = {
    actor,

    // ===== identity and structure =====
    async me(): Promise<T.Me> {
      const u = (await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId)) }))!;
      const [s, p] = await Promise.all([school(), db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) })]);
      return { user: { id: u.id, name: u.name, email: u.email, role: u.role, locale: u.locale, locationOptIn: u.locationOptIn }, school: { id: s.id, name: s.name, timezone: s.timezone, ...dutyHours(p) }, classIds: actor.classIds ?? [], teacherIds: actor.teacherIds ?? [], studentId: actor.studentId, childIds: actor.childIds ?? [] };
    },

    async listGrades(): Promise<T.Grade[]> {
      return db.select({ id: t.grades.id, name: t.grades.name }).from(t.grades).where(eq(t.grades.schoolId, S)).orderBy(asc(t.grades.name));
    },
    async createGrade(name: string): Promise<T.Grade> {
      await guard("school.configure", {});
      const g = { id: uid(), schoolId: S, name: name.trim() };
      await batch(db, [db.insert(t.grades).values(g), audit("grade.create", "grade", g.id, "ok")]);
      return { id: g.id, name: g.name };
    },

    async search(q: string): Promise<T.SearchResult[]> {
      if (actor.role !== "admin" && actor.role !== "teacher" && actor.role !== "coordinator") { await audit("search", "school", S, "denied", { reason: "role_lacks_action" }); throw new ForbiddenError("role_lacks_action"); }
      const term = q.trim().toLowerCase();
      if (term.length < 2) return [];
      const like = `%${term.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
      const scope = actor.role === "admin" ? null : actor.classIds ?? [];
      if (scope && !scope.length) return [];
      const inScope = (col: Parameters<typeof inArray>[0]) => (scope ? inArray(col, scope) : undefined);
      const has = (col: Parameters<typeof eq>[0]) => sql`lower(${col}) LIKE ${like} ESCAPE '\\'`;
      const classNames = new Map((await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S))).map((c) => [c.id, c.name]));
      const [students, classes, assignments, teachers] = await Promise.all([
        db.select({ id: t.students.id, name: t.students.name, classId: t.students.classId }).from(t.students).where(and(eq(t.students.schoolId, S), inScope(t.students.classId), has(t.students.name))).orderBy(asc(t.students.name)).limit(5),
        db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(and(eq(t.classes.schoolId, S), inScope(t.classes.id), has(t.classes.name))).orderBy(asc(t.classes.name)).limit(5),
        db.select({ id: t.assignments.id, title: t.assignments.title, subject: t.assignments.subject, classId: t.assignments.classId }).from(t.assignments)
          .where(and(eq(t.assignments.schoolId, S), inScope(t.assignments.classId), inArray(t.assignments.state, ["pending_approval", "published"]), has(t.assignments.title))).orderBy(desc(t.assignments.dueAt)).limit(5),
        actor.role === "teacher" ? Promise.resolve([]) : db.select({ id: t.users.id, name: t.users.name }).from(t.users).where(and(eq(t.users.schoolId, S), eq(t.users.role, "teacher"), has(t.users.name))).orderBy(asc(t.users.name)).limit(5),
      ]);
      return [
        ...classes.map((c) => ({ kind: "class" as const, id: c.id, title: c.name, detail: null, classId: c.id })),
        ...students.map((x) => ({ kind: "student" as const, id: x.id, title: x.name, detail: classNames.get(x.classId) ?? null, classId: x.classId })),
        ...assignments.map((a) => ({ kind: "assignment" as const, id: a.id, title: a.title, detail: [classNames.get(a.classId), a.subject].filter(Boolean).join(" · ") || null, classId: a.classId })),
        ...teachers.map((x) => ({ kind: "teacher" as const, id: x.id, title: x.name, detail: null, classId: null })),
      ];
    },
    async listClasses(): Promise<T.ClassSummary[]> {
      let visible: string[] | null = null; // null = all classes in school
      if (actor.role === "student") visible = actor.studentId ? [(await getStudent(actor.studentId, "class.list")).classId] : [];
      if (actor.role === "guardian") visible = actor.childIds?.length ? (await db.select({ c: t.students.classId }).from(t.students).where(and(eq(t.students.schoolId, S), inArray(t.students.id, actor.childIds)))).map((r) => r.c) : [];
      if (visible && !visible.length) return [];
      const cls = await db.select().from(t.classes).where(and(eq(t.classes.schoolId, S), visible ? inArray(t.classes.id, visible) : undefined)).orderBy(asc(t.classes.name));
      const counts = await db.select({ c: t.students.classId, n: sql<number>`count(*)` }).from(t.students).where(eq(t.students.schoolId, S)).groupBy(t.students.classId);
      const tc = await db.select({ c: t.teacherClasses.classId, id: t.users.id, name: t.users.name, subject: t.teacherClasses.subject })
        .from(t.teacherClasses).innerJoin(t.users, eq(t.users.id, t.teacherClasses.teacherId)).where(eq(t.teacherClasses.schoolId, S));
      return cls.map((c) => ({
        id: c.id, name: c.name, gradeId: c.gradeId,
        // Staff of the class only; students and guardians never see the code that links a chat group.
        joinCode: actor.role === "admin" || ((actor.role === "teacher" || actor.role === "coordinator") && actor.classIds?.includes(c.id)) ? c.joinCode : null,
        studentCount: Number(counts.find((x) => x.c === c.id)?.n ?? 0),
        teachers: staff ? tc.filter((x) => x.c === c.id).map(({ id, name, subject }) => ({ id, name, subject })) : [],
      }));
    },
    async createClass(r: T.CreateClassReq): Promise<T.ClassSummary> {
      await guard("school.configure", {});
      await found(await db.query.grades.findFirst({ where: and(eq(t.grades.schoolId, S), eq(t.grades.id, r.gradeId)) }), "grade", r.gradeId, "class.create");
      const c = { id: uid(), schoolId: S, gradeId: r.gradeId, name: r.name.trim(), joinCode: randomCode(6) };
      await batch(db, [db.insert(t.classes).values(c), audit("class.create", "class", c.id, "ok")]);
      return { id: c.id, name: c.name, gradeId: c.gradeId, joinCode: c.joinCode, studentCount: 0, teachers: [] };
    },
    async addTeacher(classId: string, r: T.AddTeacherReq) {
      await guard("school.configure", {});
      await getClass(classId, "class.add_teacher");
      await getTeacher(r.teacherId, "class.add_teacher");
      await batch(db, [
        db.insert(t.teacherClasses).values({ schoolId: S, teacherId: r.teacherId, classId, subject: r.subject ?? null }).onConflictDoNothing(),
        audit("class.add_teacher", "class", classId, "ok", { teacherId: r.teacherId }),
      ]);
    },
    async listStudents(classId: string): Promise<T.Student[]> {
      await getClass(classId, "progress.view");
      await guard("progress.view", { classId }, ["class", classId]);
      const rows = await db.select().from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, classId))).orderBy(asc(t.students.name));
      // linked = reachable in a chat app, not merely signed up on the web.
      const chat = await chatReachable(rows.map((x) => x.id));
      return rows.map((s) => ({ id: s.id, name: s.name, classId: s.classId, linked: chat.has(s.id) }));
    },
    async listTeachers(): Promise<T.Teacher[]> {
      await guard("tracker.view", {});
      return db.select({ id: t.users.id, name: t.users.name, email: t.users.email }).from(t.users).where(and(eq(t.users.schoolId, S), eq(t.users.role, "teacher"))).orderBy(asc(t.users.name));
    },

    // ===== invites =====
    async createInvite(r: T.CreateInviteReq, botUsername?: string, whatsappNumber?: string): Promise<T.CreateInviteRes> {
      let classId: string | undefined, studentId: string | undefined;
      if (r.role === "teacher") {
        await guard("teacher.invite", {});
        if (r.classId) classId = (await getClass(r.classId, "teacher.invite")).id;
      } else {
        const s = await getStudent(r.studentId, "student.invite");
        await guard("student.invite", { classId: s.classId }, ["student", s.id]);
        studentId = s.id; classId = s.classId;
      }
      const code = randomCode(8);
      const inv = { id: uid(), schoolId: S, role: r.role, codeHash: await sha256Hex(code), studentId: studentId ?? null, classId: classId ?? null,
        expiresAt: new Date(now().getTime() + 72 * 3600_000), createdBy: actor.userId, createdAt: now() };
      // Sending again replaces the earlier pending link for the same person and class.
      const sameTarget = and(eq(t.invites.schoolId, S), eq(t.invites.role, r.role), isNull(t.invites.usedAt), isNull(t.invites.revokedAt),
        studentId ? eq(t.invites.studentId, studentId) : isNull(t.invites.studentId), classId ? eq(t.invites.classId, classId) : isNull(t.invites.classId));
      await batch(db, [
        db.update(t.invites).set({ revokedAt: now(), expiresAt: now() }).where(sameTarget),
        db.insert(t.invites).values(inv), audit("invite.create", "invite", inv.id, "ok", { role: r.role, classId, studentId }),
      ]);
      return {
        code, expiresAt: inv.expiresAt.toISOString(),
        telegramLink: botUsername ? `https://t.me/${botUsername}?start=${code}` : null,
        whatsappLink: whatsappNumber ? waLink(whatsappNumber, code) : null,
      };
    },

    // ===== setup, invitations and access changes =====
    async setupStatus(): Promise<T.SetupStatus> {
      await guard("school.configure", {});
      const cls = await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S));
      const staffed = new Set((await db.select({ c: t.teacherClasses.classId }).from(t.teacherClasses).where(eq(t.teacherClasses.schoolId, S))).map((x) => x.c));
      const students = await db.select({ c: t.students.classId, linked: t.students.userId }).from(t.students).where(eq(t.students.schoolId, S));
      const accepted = (await db.select({ role: t.invites.role }).from(t.invites).where(and(eq(t.invites.schoolId, S), sql`${t.invites.usedAt} is not null`))).map((x) => x.role);
      const steps: T.SetupStep[] = [
        { key: "classes", done: cls.length > 0, count: cls.length, missing: cls.length ? [] : ["Create your first class"] },
        { key: "staff", done: cls.length > 0 && cls.every((c) => staffed.has(c.id)), count: staffed.size, missing: cls.filter((c) => !staffed.has(c.id)).map((c) => `${c.name} has no teacher`) },
        { key: "students", done: cls.length > 0 && cls.every((c) => students.some((x) => x.c === c.id)), count: students.length, missing: cls.filter((c) => !students.some((x) => x.c === c.id)).map((c) => `${c.name} has no students`) },
        { key: "invites", done: accepted.includes("teacher") && students.some((x) => x.linked), count: accepted.length,
          missing: [...(accepted.includes("teacher") ? [] : ["No teacher has joined yet"]), ...(students.some((x) => x.linked) ? [] : ["No student has joined yet"])] },
      ];
      return { steps, complete: steps.every((x) => x.done) };
    },
    async listInvites(q: { state?: T.InviteState }): Promise<T.InviteRow[]> {
      let cond: SQL | undefined;
      if (actor.role === "admin") await guard("teacher.invite", {});
      else if (actor.role === "teacher") { if (!actor.classIds?.length) return []; cond = and(inArray(t.invites.classId, actor.classIds), inArray(t.invites.role, ["student", "guardian"])); }
      else await guard("teacher.invite", {});
      const rows = await db.select({ i: t.invites, className: t.classes.name, studentName: t.students.name }).from(t.invites)
        .leftJoin(t.classes, eq(t.classes.id, t.invites.classId)).leftJoin(t.students, eq(t.students.id, t.invites.studentId))
        .where(and(eq(t.invites.schoolId, S), cond)).orderBy(desc(t.invites.expiresAt)).limit(500);
      return rows.map(({ i, className, studentName }) => ({ id: i.id, role: i.role as T.Role, state: inviteState(i), classId: i.classId, className, studentId: i.studentId, studentName,
        createdAt: iso(i.createdAt), expiresAt: i.expiresAt.toISOString(), usedAt: iso(i.usedAt) })).filter((r) => !q.state || r.state === q.state);
    },
    async revokeInvite(id: string): Promise<T.InviteRow> {
      const i = await found(await db.query.invites.findFirst({ where: and(eq(t.invites.schoolId, S), eq(t.invites.id, id)) }), "invite", id, "teacher.invite");
      if (i.role === "teacher") await guard("teacher.invite", {}, ["invite", id]);
      else await guard("student.invite", { classId: i.classId ?? undefined }, ["invite", id]);
      if (inviteState(i) !== "pending") throw new ConflictError(`invite is ${inviteState(i)}`);
      await batch(db, [db.update(t.invites).set({ revokedAt: now(), expiresAt: now() }).where(and(eq(t.invites.schoolId, S), eq(t.invites.id, id), isNull(t.invites.usedAt))),
        audit("invite.revoke", "invite", id, "ok", { role: i.role })]);
      return (await self.listInvites({})).find((r) => r.id === id)!;
    },
    // A signed-in person takes up a link: same school and same role as their account, never someone else's record.
    async acceptInvite(code: string): Promise<T.AcceptInviteRes> {
      const codeHash = await sha256Hex(code.trim().toUpperCase());
      const peek = await db.query.invites.findFirst({ where: eq(t.invites.codeHash, codeHash) });
      if (!peek || peek.schoolId !== S || peek.role !== actor.role) {
        await audit("invite.accept", "invite", null, "denied", { reason: !peek ? "invalid_code" : peek.schoolId !== S ? "other_school" : "role_mismatch" });
        throw new ValidationError("This link is for a different account. Ask your school for a new one.");
      }
      const inv = await claimInvite(db, code, now());
      await batch(db, [...inviteLinks(db, inv, actor.userId, now()), audit("invite.accept", "invite", inv.id, "ok", { role: inv.role })] as unknown as Parameters<typeof batch>[1]);
      await dropLive([actor.userId]);
      return { role: inv.role as T.Role, classId: inv.classId, studentId: inv.studentId };
    },
    async moveStudent(studentId: string, r: T.MoveStudentReq): Promise<T.AccessPreview> {
      await guard("school.configure", {});
      const st = await getStudent(studentId, "school.configure");
      const to = await getClass(r.classId, "school.configure");
      if (to.id === st.classId) throw new ValidationError("student is already in that class");
      const [oldStaff, newStaff] = [[...await classStaff(st.classId), ...await classCoordinators(st.classId)], [...await classStaff(to.id), ...await classCoordinators(to.id)]];
      const preview: T.AccessPreview = { loses: await namesOf(oldStaff.filter((x) => !newStaff.includes(x))), gains: await namesOf(newStaff.filter((x) => !oldStaff.includes(x))), pending: [] };
      if (r.preview) return preview;
      await batch(db, [db.update(t.students).set({ classId: to.id }).where(and(eq(t.students.schoolId, S), eq(t.students.id, studentId))),
        audit("student.move", "student", studentId, "ok", { from: st.classId, to: to.id })]);
      const guardians = (await db.select({ g: t.studentGuardians.guardianId }).from(t.studentGuardians).where(and(eq(t.studentGuardians.schoolId, S), eq(t.studentGuardians.studentId, studentId)))).map((x) => x.g);
      await dropLive([st.userId, ...guardians]);
      live({ type: "roster.changed", classId: st.classId }); live({ type: "roster.changed", classId: to.id });
      return preview;
    },
    // Drafts and approvals waiting in the class stay with the class: its other teachers, else the admins (class scope).
    async removeTeacher(classId: string, teacherId: string, r: { preview?: boolean }): Promise<T.AccessPreview> {
      await guard("school.configure", {});
      await getClass(classId, "school.configure");
      await getTeacher(teacherId, "school.configure");
      const others = (await classStaff(classId)).filter((x) => x !== teacherId);
      const goesTo = others.length ? `the class's other teachers` : "the school admins";
      const drafts = await db.select({ id: t.assignments.id, title: t.assignments.title }).from(t.assignments)
        .where(and(eq(t.assignments.schoolId, S), eq(t.assignments.classId, classId), eq(t.assignments.createdBy, teacherId), inArray(t.assignments.state, ["draft", "pending_approval"])));
      const preview: T.AccessPreview = { loses: await namesOf([teacherId]), gains: [], pending: drafts.map((d) => ({ kind: "assignment" as const, id: d.id, title: d.title, goesTo })) };
      if (r.preview) return preview;
      await batch(db, [db.delete(t.teacherClasses).where(and(eq(t.teacherClasses.schoolId, S), eq(t.teacherClasses.classId, classId), eq(t.teacherClasses.teacherId, teacherId))),
        audit("class.remove_teacher", "class", classId, "ok", { teacherId, pending: drafts.length })]);
      await dropLive([teacherId]);
      return preview;
    },
    async setCoordinatorGrades(userId: string, gradeIds: string[]) {
      await guard("school.configure", {});
      const u = await found(await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, userId), eq(t.users.role, "coordinator")) }), "coordinator", userId, "school.configure");
      const grades = gradeIds.length ? await db.select({ id: t.grades.id }).from(t.grades).where(and(eq(t.grades.schoolId, S), inArray(t.grades.id, gradeIds))) : [];
      if (grades.length !== new Set(gradeIds).size) throw new ValidationError("unknown grade");
      await batch(db, [db.delete(t.coordinatorScopes).where(and(eq(t.coordinatorScopes.schoolId, S), eq(t.coordinatorScopes.userId, u.id))),
        ...grades.map((g) => db.insert(t.coordinatorScopes).values({ schoolId: S, userId: u.id, gradeId: g.id })),
        audit("coordinator.grades", "user", u.id, "ok", { grades: grades.length })] as unknown as Parameters<typeof batch>[1]);
      await dropLive([u.id]);
    },
    async setRole(userId: string, role: T.SetRoleReq["role"]) {
      await guard("school.configure", {});
      const u = await found(await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, userId)) }), "user", userId, "school.configure");
      if (!["admin", "coordinator", "teacher"].includes(u.role)) throw new ValidationError("only staff roles can change");
      if (u.role === "admin" && role !== "admin") {
        const admins = await db.select({ id: t.users.id }).from(t.users).where(and(eq(t.users.schoolId, S), eq(t.users.role, "admin")));
        if (admins.length <= 1) throw new ConflictError("the school needs another admin first");
      }
      await batch(db, [db.update(t.users).set({ role }).where(and(eq(t.users.schoolId, S), eq(t.users.id, userId))), audit("user.role", "user", userId, "ok", { from: u.role, to: role })]);
      await dropLive([userId]);
    },

    // ===== roster =====
    async rosterClass(classId: string) {
      const cls = await getClass(classId, "roster.import");
      await guard("roster.import", { classId }, ["class", classId]);
      return cls;
    },
    async rosterReview(classId: string, rows: T.RosterReviewRow[]): Promise<T.RosterFilePreview> {
      const cls = await self.rosterClass(classId);
      const issues: T.RosterFilePreview["issues"] = [];
      const seen = new Set<string>();
      const checked = rows.map((row, i) => {
        const line = i + 1;
        const name = row.name.trim();
        const guardianName = row.guardianName?.trim() || undefined;
        const phone = row.guardianPhone?.trim();
        const guardianPhone = phone ? normalizePhone(phone) ?? undefined : undefined;
        if (!/\p{L}/u.test(name) || name.length > 120) issues.push({ line, question: "Enter a student name of up to 120 characters." });
        if (row.className?.trim() && rosterClassLabel(row.className) !== rosterClassLabel(cls.name)) {
          issues.push({ line, question: `This row belongs to a different class. Check the class name before importing to ${cls.name}.` });
        }
        if ((guardianName?.length ?? 0) > 120) issues.push({ line, question: "Keep the guardian name to 120 characters or fewer." });
        if (phone && !/^\+91[6-9]\d{9}$/.test(guardianPhone ?? "")) issues.push({ line, question: "Enter an Indian mobile number or leave the phone blank." });
        const key = rosterKey(name, classId, guardianPhone);
        if (seen.has(key)) issues.push({ line, question: "This student appears twice in this table. Skip the extra row or correct it." });
        seen.add(key);
        return { name, guardianName, guardianPhone };
      });
      return issues.length ? { rows: [], issues } : { rows: await self.rosterPreview(classId, checked), issues: [] };
    },
    async rosterFile(classId: string, csv: string): Promise<T.RosterFilePreview> {
      const cls = await self.rosterClass(classId);
      const parsed = await parseRoster(csv, { knownClasses: [cls.name], correlationId: ctx.correlationId });
      const issues = [...parsed.issues];
      if (!parsed.rows.length && !issues.length) issues.push({ line: 1, field: "row", question: "There are no students in this file." });
      if (parsed.rows.length > 500) issues.push({ line: 1, field: "row", question: "Upload at most 500 students at a time." });
      for (const row of parsed.rows) {
        if (row.name.length > 120 || (row.guardianName?.length ?? 0) > 120) {
          issues.push({ line: row.line, field: "row", question: "Student and guardian names must be 120 characters or fewer." });
        }
        if (row.guardianPhone && !row.guardianPhone.startsWith("+91")) {
          issues.push({ line: row.line, field: "guardianPhone", question: `Line ${row.line}: enter an Indian mobile number or leave the phone blank.` });
        }
      }
      if (issues.length) return { rows: [], issues };
      const rows = parsed.rows.map(({ name, guardianName, guardianPhone }) => ({ name, guardianName, guardianPhone }));
      return { rows: await self.rosterPreview(classId, rows), issues: [] };
    },
    async rosterPreview(classId: string, rows: T.RosterRow[]): Promise<T.RosterPreviewRow[]> {
      await getClass(classId, "roster.import");
      await guard("roster.import", { classId }, ["class", classId]);
      const existing = await db.select({ id: t.students.id, name: t.students.name, key: t.students.rosterKey }).from(t.students)
        .where(and(eq(t.students.schoolId, S), eq(t.students.classId, classId))).orderBy(asc(t.students.name), asc(t.students.id));
      return rows.map((row) => {
        const key = rosterKey(row.name, classId, row.guardianPhone);
        const exact = existing.find((e) => e.key === key);
        if (exact) return { ...row, match: "exact" as const, candidate: { id: exact.id, name: exact.name } };
        const phone = normPhone(row.guardianPhone);
        const near = existing.filter((e) => {
          const [n, , p] = e.key.split("|");
          return editDistance(n!, normName(row.name)) <= (phone && p === phone ? 4 : 2);
        }).map(({ id, name }) => ({ id, name }));
        return near.length ? { ...row, match: "near" as const, candidate: near[0], candidates: near } : { ...row, match: "none" as const };
      });
    },
    async rosterCommit(classId: string, rows: T.RosterCommitReq["rows"]): Promise<T.RosterCommitRes> {
      await getClass(classId, "roster.import");
      await guard("roster.import", { classId }, ["class", classId]);
      const ops: BatchItem<"sqlite">[] = [];
      const roster = await db.select({ id: t.students.id, key: t.students.rosterKey }).from(t.students)
        .where(and(eq(t.students.schoolId, S), eq(t.students.classId, classId)));
      const rosterIds = new Set(roster.map((student) => student.id));
      const rosterKeys = new Set(roster.map((student) => student.key));
      const elsewhere = await studentsElsewhere(classId);
      let blocked = 0;
      const createdIds: string[] = [];
      const insertPositions: number[] = [];
      let merged = 0;
      for (const row of rows) {
        if (row.decision === "skip") continue;
        let studentId: string;
        if (typeof row.decision === "object") {
          studentId = row.decision.mergeInto;
          if (!rosterIds.has(studentId)) {
            await getStudent(studentId, "roster.import");
            throw new ValidationError("Merge target is in another class.");
          }
          merged++;
        } else {
          const key = rosterKey(row.name, classId, row.guardianPhone);
          if (rosterKeys.has(key)) continue;
          const phone = normPhone(row.guardianPhone);
          if (phone && elsewhere.some((e) => e.n === normName(row.name) && e.p === phone)) { blocked++; continue; }
          rosterKeys.add(key);
          studentId = uid();
          const existing = db.select({ id: t.students.id }).from(t.students)
            .where(and(eq(t.students.schoolId, S), eq(t.students.classId, classId), eq(t.students.rosterKey, key)));
          createdIds.push(studentId);
          insertPositions.push(ops.length);
          ops.push(insertIfChanged(db, t.students, { id: studentId, schoolId: S, classId, name: row.name.trim(), rosterKey: key }, sql`NOT EXISTS ${existing}`));
        }
        if (row.guardianPhone || row.guardianName) {
          const phone = normPhone(row.guardianPhone);
          const gid = uid();
          const student = db.select({ id: t.students.id }).from(t.students)
            .where(and(eq(t.students.id, studentId), eq(t.students.schoolId, S), eq(t.students.classId, classId)));
          const studentExists = sql`EXISTS ${student}`;
          const guardian = db.select({ id: t.users.id }).from(t.users)
            .where(and(eq(t.users.schoolId, S), eq(t.users.role, "guardian"), phone ? eq(t.users.phone, phone) : eq(t.users.id, gid)))
            .orderBy(asc(t.users.id)).limit(1);
          ops.push(insertIfChanged(db, t.users, { id: gid, schoolId: S, role: "guardian", name: row.guardianName?.trim() || "Guardian", phone: phone || null },
            sql`${studentExists} AND NOT EXISTS ${guardian}`));
          ops.push(db.insert(t.studentGuardians).select(
            sql`SELECT ${S}, ${studentId}, ${guardian}, NULL, NULL, NULL WHERE ${studentExists}`, // relation, opted in, messages paused
          ).onConflictDoNothing());
        }
      }
      // Count the new IDs inside the same transaction, so a concurrent import is recorded as skipped.
      const newCount = sql`(SELECT count(*) FROM ${t.students} WHERE ${t.students.id} IN (SELECT value FROM json_each(${JSON.stringify(createdIds)})))`;
      ops.push(db.insert(t.auditEvents).values({ ...auditRow("roster.import", "class", classId, "ok"), detail:
        sql`json_object('created', ${newCount}, 'skipped', ${rows.length - merged - blocked} - ${newCount}, 'merged', ${merged}, 'blocked', ${blocked})` }));

      const results = await batch(db, ops);
      const created = insertPositions.filter((position) => changed(results[position])).length;
      const skipped = rows.length - merged - created - blocked;
      live({ type: "roster.changed", classId });
      return { created, skipped, merged, blocked, correlationId: ctx.correlationId };
    },
    async rosterSchoolReview(rows: T.RosterSchoolRow[]): Promise<T.RosterSchoolReview> {
      const classes = await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S));
      const byLabel = new Map(classes.map((c) => [rosterClassLabel(c.name), c]));
      const groups = new Map<string, { cls?: { id: string; name: string }; label: string; rows: T.RosterSchoolRow[] }>();
      for (const row of rows) {
        const label = row.className?.trim() || "No class given";
        const k = rosterClassLabel(label);
        const g = groups.get(k) ?? { cls: byLabel.get(k), label, rows: [] };
        g.rows.push(row);
        groups.set(k, g);
      }
      const out: T.RosterSchoolReview = { classes: [], unmatched: [], summary: { new: 0, existing: 0, possible: 0, decide: 0, unmatchedClasses: 0, unmatchedRows: 0 } };
      for (const g of groups.values()) {
        const allowed = g.cls && can(actor, "roster.import", { schoolId: S, classId: g.cls.id }).allow;
        if (!g.cls || !allowed) { // a class this person can't import to looks the same as one that doesn't exist
          out.unmatched.push({ className: g.label, rows: g.rows.flatMap((r) => (r.source ? [r.source] : [])), count: g.rows.length });
          continue;
        }
        const cls = g.cls;
        const review = await self.rosterReview(cls.id, g.rows.map(({ source: _s, ...r }) => ({ ...r, className: cls.name })));
        const issues = review.issues.map((x) => ({ ...x, source: g.rows[x.line - 1]?.source }));
        const others = await studentsElsewhere(cls.id);
        const rowsOut = await Promise.all(review.rows.map(async (r, i) => {
          const source = g.rows[i]!.source;
          const n = normName(r.name), p = normPhone(r.guardianPhone);
          const hits = r.match === "exact" ? [] : others.filter((e) => e.n === n);
          const elsewhere = hits.length ? await describeElsewhere(hits, p) : undefined;
          const group: T.RosterGroup = r.match === "exact" ? "existing" : source?.unclear || hits.length ? "decide" : r.match === "near" ? "possible" : "new";
          out.summary[group]++;
          return { ...r, source, group, ...(elsewhere ? { elsewhere } : {}) };
        }));
        out.classes.push({ classId: cls.id, className: cls.name, rows: rowsOut, issues });
      }
      out.summary.unmatchedClasses = out.unmatched.length;
      out.summary.unmatchedRows = out.unmatched.reduce((a, u) => a + u.count, 0);
      return out;
    },
    async rosterSchoolCommit(r: T.RosterSchoolCommitReq): Promise<T.RosterSchoolCommitRes> {
      const names = new Map((await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S))).map((c) => [c.id, c.name]));
      const classes: T.RosterSchoolCommitRes["classes"] = [];
      for (const c of r.classes) {
        try {
          const { correlationId: _c, ...res } = await self.rosterCommit(c.classId, c.rows);
          classes.push({ classId: c.classId, className: names.get(c.classId) ?? null, ok: true, ...res });
        } catch (err) {
          const error = err instanceof ForbiddenError || err instanceof NotFoundError ? "You can't import to this class." : err instanceof AppError ? err.message : "Something went wrong. Try this class again.";
          classes.push({ classId: c.classId, className: err instanceof ForbiddenError || err instanceof NotFoundError ? null : names.get(c.classId) ?? null, ok: false, error });
        }
      }
      return { classes, correlationId: ctx.correlationId };
    },

    async authorizePolicyEdit() {
      await guard("policy.upload", {});
    },
    async reminderPolicies(): Promise<T.ReminderPolicy[]> {
      await self.authorizePolicyEdit();
      const rows = await db.select().from(t.policies).where(eq(t.policies.schoolId, S)).orderBy(desc(t.policies.version)).limit(50);
      if (!rows.length) return [{ version: 0, ...reminderSettings(), createdAt: null }];
      return rows.map((row) => ({ version: row.version,
        ...reminderSettings(row.quietStart, row.quietEnd, row.ladder), createdAt: iso(row.createdAt),
        restoredFrom: (row.ladder as { restoredFrom?: number } | null)?.restoredFrom ?? null,
      }));
    },
    // Made-up learners under a draft, in school time, plus whom publishing it would reach. Nothing is written or sent.
    async simulatePolicy(settings: T.ReminderSettings): Promise<T.PolicySimulation> {
      await self.authorizePolicyEdit();
      const tz = (await school()).timezone;
      const latest = await db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) });
      const n = async (q: SQL) => Number((await db.get<{ n: number }>(q))?.n ?? 0);
      const open = sql`FROM work_items w JOIN assignments a ON a.id = w.assignment_id AND a.school_id = w.school_id WHERE w.school_id = ${S} AND a.state = 'published' AND w.state NOT IN ('submitted', 'completed')`;
      const impact = {
        effectiveBy: new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(now().getTime() + 15 * 60_000)),
        openWork: await n(sql`SELECT count(*) AS n ${open}`),
        students: await n(sql`SELECT count(DISTINCT w.student_id) AS n ${open}`),
        guardiansOptedIn: await n(sql`SELECT count(DISTINCT g.guardian_id) AS n FROM student_guardians g WHERE g.school_id = ${S} AND g.opted_in_at IS NOT NULL`),
        queuedReminders: await n(sql`SELECT count(*) AS n FROM outbox WHERE school_id = ${S} AND status = 'pending' AND (idem_key LIKE 'remind:%' OR idem_key LIKE 'digest:%')`),
      };
      return { ...previewDelivery(settings, tz, now().getTime()), baseVersion: latest?.version ?? 0, impact };
    },
    async restoreReminderPolicy(version: number, baseVersion: number): Promise<T.ReminderPolicy> {
      await self.authorizePolicyEdit();
      const row = await found(await db.query.policies.findFirst({ where: and(eq(t.policies.schoolId, S), eq(t.policies.version, version)) }), "policy", String(version), "policy.upload");
      const old = reminderSettings(row.quietStart, row.quietEnd, row.ladder);
      return self.publishReminderPolicy({ ...old, baseVersion }, version);
    },
    async publishReminderPolicy(input: T.ReminderPolicyInput, restoredFrom?: number): Promise<T.ReminderPolicy> {
      await self.authorizePolicyEdit();
      const latest = await db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) });
      const stale = "Someone published a newer version while you were editing. Reload it, check what changed, then publish again.";
      if ((latest?.version ?? 0) !== input.baseVersion) throw new ConflictError(stale);
      const { baseVersion, telegramReminders, ...settings } = input;
      const ladder = { guardianApproval: reminderSettings(latest?.quietStart, latest?.quietEnd, latest?.ladder).ladder.guardianApproval, ...settings.ladder };
      const policy = { id: uid(), schoolId: S, version: baseVersion + 1, ...settings,
        ladder: { ...ladder, telegramReminders, ...(restoredFrom ? { restoredFrom } : {}) }, channels: latest?.channels ?? ["telegram"],
        approvals: latest?.approvals ?? ["create_assignment", "roster_import", "leave_request"], createdAt: now() };
      const result = await batch(db, [
        db.insert(t.policies).values(policy).onConflictDoNothing({ target: [t.policies.schoolId, t.policies.version] }),
        insertIfChanged(db, t.auditEvents, restoredFrom ? auditRow("policy.restored", "policy", policy.id, "ok", { version: policy.version, fromVersion: restoredFrom })
          : auditRow("policy.published", "policy", policy.id, "ok", { version: policy.version })),
      ]);
      if (!changed(result[0])) throw new ConflictError(stale);
      return { ...settings, ladder, telegramReminders, version: policy.version, createdAt: policy.createdAt.toISOString(), restoredFrom: restoredFrom ?? null };
    },

    // ===== assignments =====
    async listAssignments(classId?: string): Promise<T.AssignmentSummary[]> {
      if (classId) { await getClass(classId, "progress.view"); await guard("progress.view", { classId }, ["class", classId]); }
      else if (actor.role !== "admin") {
        if (actor.role !== "teacher" && actor.role !== "coordinator") { await guard("assignment.create", {}); }
      }
      const scope = classId ? [classId] : actor.role === "admin" ? null : (actor.classIds ?? []);
      if (scope && !scope.length) return [];
      const rows = await db.select().from(t.assignments).where(and(eq(t.assignments.schoolId, S), scope ? inArray(t.assignments.classId, scope) : undefined)).orderBy(asc(t.assignments.dueAt));
      return summaries(rows);
    },
    // id: a caller-chosen id (proposal commits) makes a replay return the existing row.
    async createAssignment(r: T.CreateAssignmentReq, id?: string): Promise<T.AssignmentSummary> {
      await getClass(r.classId, "assignment.create");
      await guard("assignment.create", { classId: r.classId }, ["class", r.classId]);
      if (id) { const prev = await db.query.assignments.findFirst({ where: and(eq(t.assignments.schoolId, S), eq(t.assignments.id, id)) }); if (prev) return (await summaries([prev]))[0]!; }
      const dueAt = new Date(r.dueAt);
      if (Number.isNaN(dueAt.getTime())) throw new ValidationError("dueAt must be an ISO date");
      const given = r.targets?.length ? r.targets : [{ kind: "class" as const, id: r.classId }];
      const aud = await audience(r.classId, given);
      if (r.audienceHash && r.audienceHash !== aud.audienceHash) throw new AudienceChanged({ before: r.audienceHash, after: aud });
      // Snapshot: a group or individual audience is stored as its resolved students, so a later group edit
      // can't add or remove work. The group rows stay for "where is this group used". A class stays a class.
      const classWide = given.some((tg) => tg.kind === "class");
      const targets = classWide ? given : [...given.filter((tg) => tg.kind === "group"), ...aud.studentIds.map((sid) => ({ kind: "student" as const, id: sid }))];
      const a = { id: id ?? uid(), schoolId: S, classId: r.classId, createdBy: actor.userId, title: r.title.trim(), subject: r.subject ?? null, instructions: r.instructions, dueAt, state: "draft" as const };
      await batch(db, [
        db.insert(t.assignments).values(a),
        ...[...new Map(targets.map((tg) => [`${tg.kind}:${tg.id}`, tg])).values()].map((tg) => db.insert(t.assignmentTargets).values({ assignmentId: a.id, kind: tg.kind, targetId: tg.id })),
        audit("assignment.create", "assignment", a.id, "ok", { classId: r.classId, targets: given.length, recipients: aud.recipients }),
      ]);
      live({ type: "assignment.changed", assignmentId: a.id, classId: a.classId, state: "draft" });
      return (await summaries([{ ...a, sourceDocumentId: null, telegramTopicId: null, createdAt: now() }]))[0]!;
    },
    async previewAudience(r: T.AudiencePreviewReq): Promise<T.AudiencePreview> {
      await getClass(r.classId, "assignment.create");
      await guard("assignment.create", { classId: r.classId }, ["class", r.classId]);
      const { studentIds: _, ...p } = await audience(r.classId, r.targets);
      return p;
    },
    async listGroups(classId: string): Promise<T.StudentGroup[]> {
      await getClass(classId, "assignment.create");
      await guard("assignment.create", { classId }, ["class", classId]);
      const groups = await db.select().from(t.studentGroups).where(and(eq(t.studentGroups.schoolId, S), eq(t.studentGroups.classId, classId))).orderBy(asc(t.studentGroups.name));
      if (!groups.length) return [];
      const ids = groups.map((g) => g.id);
      const members = await db.select({ g: t.studentGroupMembers.groupId, s: t.studentGroupMembers.studentId }).from(t.studentGroupMembers)
        .innerJoin(t.students, eq(t.students.id, t.studentGroupMembers.studentId)).where(and(inArray(t.studentGroupMembers.groupId, ids), eq(t.students.schoolId, S), eq(t.students.classId, classId)));
      const uses = await db.select({ g: t.assignmentTargets.targetId, n: sql<number>`count(*)` }).from(t.assignmentTargets).innerJoin(t.assignments, eq(t.assignments.id, t.assignmentTargets.assignmentId))
        .where(and(eq(t.assignments.schoolId, S), eq(t.assignmentTargets.kind, "group"), inArray(t.assignmentTargets.targetId, ids), inArray(t.assignments.state, ["pending_approval", "published"]))).groupBy(t.assignmentTargets.targetId);
      return groups.map((g) => ({ id: g.id, name: g.name, studentIds: members.filter((m) => m.g === g.id).map((m) => m.s), inUse: Number(uses.find((u) => u.g === g.id)?.n ?? 0) }));
    },
    async saveGroup(classId: string | null, groupId: string | null, r: T.SaveGroupReq): Promise<{ id: string }> {
      const g = groupId ? await found(await db.query.studentGroups.findFirst({ where: and(eq(t.studentGroups.schoolId, S), eq(t.studentGroups.id, groupId)) }), "group", groupId, "group.save") : null;
      const cid = g?.classId ?? classId!;
      await getClass(cid, "group.save");
      await guard("assignment.create", { classId: cid }, ["class", cid]);
      const name = r.name.trim(), studentIds = [...new Set(r.studentIds)];
      if (!name) throw new ValidationError("a group needs a name");
      if (!studentIds.length) throw new ValidationError("a group needs at least one student");
      const ok = await db.select({ id: t.students.id }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, cid), inArray(t.students.id, studentIds)));
      if (ok.length !== studentIds.length) throw new ValidationError("every member must be a student of this class");
      const id = g?.id ?? uid();
      await batch(db, [
        g ? db.update(t.studentGroups).set({ name }).where(and(eq(t.studentGroups.schoolId, S), eq(t.studentGroups.id, id))) : db.insert(t.studentGroups).values({ id, schoolId: S, classId: cid, name }),
        db.delete(t.studentGroupMembers).where(eq(t.studentGroupMembers.groupId, id)),
        ...studentIds.map((sid) => db.insert(t.studentGroupMembers).values({ groupId: id, studentId: sid })),
        audit("group.save", "group", id, "ok", { classId: cid, members: studentIds.length }),
      ]);
      return { id };
    },
    async getAssignment(id: string): Promise<T.AssignmentDetail> {
      const a = await getAssignment(id, "progress.view");
      // Students and parents only reach work set for them; anyone else gets the same answer as a wrong id.
      if (actor.role === "student" || actor.role === "guardian") {
        const mine = actor.role === "student" ? (actor.studentId ? [actor.studentId] : []) : (actor.childIds ?? []);
        const w = mine.length ? await db.query.workItems.findFirst({ where: and(eq(t.workItems.schoolId, S), eq(t.workItems.assignmentId, id), inArray(t.workItems.studentId, mine)) }) : undefined;
        if (!w) { await audit("progress.view", "assignment", id, "denied", { reason: "not_a_recipient" }); throw new NotFoundError("assignment"); }
        await guard("progress.view", { studentId: w.studentId }, ["assignment", id]);
      } else await guard("progress.view", { classId: a.classId }, ["assignment", id]);
      const own = actor.role === "student" ? [actor.studentId!] : actor.role === "guardian" ? (actor.childIds ?? []) : null;
      // Who else got targeted work is staff-only: students and parents see no targets and only their own work.
      const targets = own ? [] : await db.select({ kind: t.assignmentTargets.kind, id: t.assignmentTargets.targetId }).from(t.assignmentTargets).where(eq(t.assignmentTargets.assignmentId, id));
      const work = await db.select({ w: t.workItems, classId: t.assignments.classId, dueAt: t.assignments.dueAt, assignmentState: t.assignments.state, studentName: t.students.name }).from(t.workItems)
        .innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId)).innerJoin(t.students, eq(t.students.id, t.workItems.studentId))
        .where(and(eq(t.workItems.schoolId, S), eq(t.workItems.assignmentId, id), own ? inArray(t.workItems.studentId, own) : undefined)).orderBy(asc(t.students.name));
      return { ...(await summaries([a]))[0]!, instructions: a.instructions, targets, work: work.map(toWorkItem) };
    },
    async transitionAssignment(id: string, event: AssignmentEvent): Promise<T.AssignmentSummary> {
      const a = await getAssignment(id, "assignment.transition");
      const action: Action = event === "approve" ? "assignment.approve" : event === "cancel" ? "assignment.cancel" : "assignment.create";
      await guard(action, { classId: a.classId }, ["assignment", id]);
      let to: AssignmentState;
      try { to = next(ASSIGNMENT, a.state, event); } catch { await audit(action, "assignment", id, "denied", { reason: "illegal_transition", from: a.state, event }); throw new ConflictError(`cannot ${event} from ${a.state}`); }
      const fanout: BatchItem<"sqlite">[] = [];
      if (to === "published") {
        // Work items are created on publish: one per targeted student, idempotent on (assignment, student).
        // Gated on the publish having landed, so a lost race (e.g. a concurrent cancel) creates nothing.
        const published = sql`EXISTS (SELECT 1 FROM assignments WHERE id = ${id} AND school_id = ${S} AND state = 'published')`;
        for (const sid of await targetStudents(id, a.classId)) fanout.push(insertIfChanged(db, t.workItems, { id: uid(), schoolId: S, assignmentId: id, studentId: sid, state: "assigned" }, published));
      }
      const res = await batch(db, [
        db.update(t.assignments).set({ state: to }).where(and(eq(t.assignments.schoolId, S), eq(t.assignments.id, id), eq(t.assignments.state, a.state))),
        insertIfChanged(db, t.auditEvents, auditRow(action, "assignment", id, "ok", { event, from: a.state, to, workItems: fanout.length })),
        ...fanout,
      ]);
      if (!changed(res[0])) throw new ConflictError("assignment changed, reload");
      live({ type: "assignment.changed", assignmentId: id, classId: a.classId, state: to });
      return (await summaries([{ ...a, state: to }]))[0]!;
    },
    // A new due date for a published assignment: guarded on the date it replaces, audited with both. Reminders follow
    // it on their own: their decisions are keyed by due date, and a queued reminder for the old date is dropped when
    // it is rechecked before sending (jobs/reminder-check.ts).
    async rescheduleAssignment(id: string, dueAt: string): Promise<T.AssignmentSummary & { previousDueAt: string }> {
      const a = await getAssignment(id, "assignment.create");
      await guard("assignment.create", { classId: a.classId }, ["assignment", id]);
      if (a.state !== "published") throw new ConflictError(`assignment is ${a.state}`);
      const d = Date.parse(dueAt);
      if (Number.isNaN(d) || !/[zZ]|[+-]\d\d:\d\d$/.test(dueAt)) throw new ValidationError("dueAt must be an ISO date with a time zone");
      if (d <= now().getTime()) throw new ValidationError("dueAt must be in the future");
      const to = new Date(d);
      const res = await batch(db, [
        db.update(t.assignments).set({ dueAt: to }).where(and(eq(t.assignments.schoolId, S), eq(t.assignments.id, id), eq(t.assignments.state, "published"), eq(t.assignments.dueAt, a.dueAt))),
        insertIfChanged(db, t.auditEvents, auditRow("assignment.reschedule", "assignment", id, "ok", { from: a.dueAt.toISOString(), to: to.toISOString() })),
      ]);
      if (!changed(res[0])) throw new ConflictError("assignment changed, reload");
      live({ type: "assignment.changed", assignmentId: id, classId: a.classId, state: "published" });
      return { ...(await summaries([{ ...a, dueAt: to }]))[0]!, previousDueAt: a.dueAt.toISOString() };
    },
    async collisions(classId: string, date: string): Promise<T.Collision> {
      await getClass(classId, "progress.view");
      await guard("progress.view", { classId }, ["class", classId]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ValidationError("date must be YYYY-MM-DD");
      const tz = (await school()).timezone;
      const day = new Date(`${date}T00:00:00Z`).getTime();
      const rows = await db.select().from(t.assignments).where(and(eq(t.assignments.schoolId, S), eq(t.assignments.classId, classId),
        inArray(t.assignments.state, ["pending_approval", "published"]), gte(t.assignments.dueAt, new Date(day - 86_400_000)), lte(t.assignments.dueAt, new Date(day + 2 * 86_400_000))));
      return { classId, date, items: rows.filter((a) => localParts(a.dueAt, tz).date === date).map((a) => ({ id: a.id, title: a.title, subject: a.subject, dueAt: a.dueAt.toISOString() })) };
    },

    // ===== student work =====
    async getWorkItem(id: string): Promise<T.WorkItem | T.GuardianWorkItem> {
      const w = await getWork(id, "progress.view");
      await guard("progress.view", { classId: w.classId, studentId: w.w.studentId }, ["work_item", id]);
      if (actor.role !== "guardian") return toWorkItem(w);
      // Guardians get the plain projection only: no blocked reason, submissions, files or feedback.
      const a = await getAssignment(w.w.assignmentId, "progress.view");
      if (a.state !== "published") { await found(undefined, "work_item", id, "progress.view"); throw new NotFoundError("work_item"); } // drafts and cancelled work stay hidden
      return { view: "guardian", id: w.w.id, assignmentId: a.id, studentId: w.w.studentId, childFirstName: w.studentName.split(" ")[0] ?? w.studentName,
        title: a.title, subject: a.subject, dueAt: a.dueAt.toISOString(), state: w.w.state, overdue: isOverdue(a.dueAt, w.w.state, now()) };
    },
    // ===== language and translations =====
    async setLocale(locale: string) {
      const p = await db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) });
      const allowed = (p?.parentLanguages as string[] | undefined) ?? ["en", "hi"];
      if (!allowed.includes(locale)) throw new ValidationError("locale not offered by this school", { allowed });
      await batch(db, [db.update(t.users).set({ locale }).where(and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId))), audit("me.locale", "user", actor.userId, "ok", { locale })]);
    },
    // The texts a guardian may have translated, looked up server-side from refs on their own child's page, plus the
    // names to keep out of the model (children, teachers) and what is left of the school's AI budget today.
    async translationSources(refs: T.TranslationRef[]) {
      if (actor.role !== "guardian") { await audit("translations.read", "user", actor.userId, "denied", { reason: "role_lacks_action" }); throw new ForbiddenError("role_lacks_action"); }
      const kids = actor.childIds ?? [];
      const ids = [...new Set(refs.filter((r) => r.kind === "assignment").map((r) => r.id))];
      const rows = kids.length && ids.length ? await db.select({ id: t.assignments.id, title: t.assignments.title }).from(t.assignments)
        .innerJoin(t.workItems, eq(t.workItems.assignmentId, t.assignments.id))
        .where(and(eq(t.assignments.schoolId, S), inArray(t.assignments.id, ids), eq(t.assignments.state, "published"), inArray(t.workItems.studentId, kids))) : [];
      const texts = new Map(rows.map((r) => [`assignment:${r.id}`, r.title]));
      const skipped = refs.length - texts.size;
      if (skipped) await audit("translations.read", "user", actor.userId, "skipped", { reason: "not_visible_to_guardian", count: skipped });
      // Every name the page can show: the children, their classmates and the teachers.
      const kidClasses = kids.length ? (await db.select({ c: t.students.classId }).from(t.students).where(and(eq(t.students.schoolId, S), inArray(t.students.id, kids)))).map((x) => x.c) : [];
      const names = kidClasses.length ? await db.select({ n: t.students.name }).from(t.students).where(and(eq(t.students.schoolId, S), inArray(t.students.classId, kidClasses))) : [];
      const teachers = await db.select({ n: t.users.name }).from(t.users).where(and(eq(t.users.schoolId, S), eq(t.users.role, "teacher")));
      const p = await db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) });
      const tz = (await school()).timezone;
      const [h, m] = localParts(now(), tz).hhmm.split(":").map(Number) as [number, number];
      const dayStart = new Date(Math.floor(now().getTime() / 60_000) * 60_000 - (h * 60 + m) * 60_000); // school midnight
      const spent = await db.select({ usd: sql<number>`coalesce(sum(${t.aiRuns.costUsd}), 0)` }).from(t.aiRuns).where(and(eq(t.aiRuns.schoolId, S), gte(t.aiRuns.at, dayStart)));
      return {
        texts, keep: [...names, ...teachers].flatMap((x) => [x.n, ...x.n.split(" ")]).filter((x) => x.length > 2),
        allowed: (p?.parentLanguages as string[] | undefined) ?? ["en", "hi"],
        budgetLeft: (p?.aiDailyCapUsd ?? 1) - Number(spent[0]?.usd ?? 0),
      };
    },

    async guardianChildren(): Promise<T.GuardianChild[]> {
      if (actor.role !== "guardian") { await audit("progress.view", "guardian_children", null, "denied", { reason: "role_lacks_action" }); throw new ForbiddenError("role_lacks_action"); }
      if (!actor.childIds?.length) return [];
      const rows = await db.select({ id: t.students.id, name: t.students.name, classId: t.classes.id, className: t.classes.name }).from(t.students)
        .innerJoin(t.classes, eq(t.classes.id, t.students.classId)).where(and(eq(t.students.schoolId, S), inArray(t.students.id, actor.childIds)));
      return rows.map((r) => ({ studentId: r.id, firstName: r.name.split(" ")[0] ?? r.name, classId: r.classId, className: r.className }));
    },
    async guardianUpdates(): Promise<T.GuardianUpdate[]> {
      if (actor.role !== "guardian") { await audit("progress.view", "guardian_updates", null, "denied", { reason: "role_lacks_action" }); throw new ForbiddenError("role_lacks_action"); }
      if (!actor.childIds?.length) return [];
      const rows = await db.select({ d: t.reminderDecisions, a: t.assignments, name: t.students.name, studentId: t.students.id }).from(t.reminderDecisions)
        .innerJoin(t.workItems, eq(t.workItems.id, t.reminderDecisions.workItemId)).innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId))
        .innerJoin(t.students, eq(t.students.id, t.workItems.studentId))
        .where(and(eq(t.reminderDecisions.schoolId, S), inArray(t.workItems.studentId, actor.childIds), inArray(t.reminderDecisions.rule, ["overdue_guardian", "blocked_guardian"]), eq(t.reminderDecisions.decision, "send")))
        .orderBy(desc(t.reminderDecisions.at)).limit(50);
      if (!rows.length) return [];
      const seen = await db.select({ id: t.auditEvents.resourceId, at: t.auditEvents.at }).from(t.auditEvents)
        .where(and(eq(t.auditEvents.schoolId, S), eq(t.auditEvents.action, "guardian.seen"), eq(t.auditEvents.actorId, actor.userId), inArray(t.auditEvents.resourceId, rows.map((r) => r.d.id))));
      return rows.map((r) => ({ id: r.d.id, studentId: r.studentId, firstName: r.name.split(" ")[0] ?? r.name, kind: r.d.rule === "blocked_guardian" ? "stuck" : "overdue",
        assignmentTitle: r.a.title, subject: r.a.subject, dueAt: r.a.dueAt.toISOString(), sentAt: r.d.at.toISOString(),
        seenAt: seen.filter((x) => x.id === r.d.id).map((x) => x.at.toISOString()).sort()[0] ?? null }));
    },
    async markUpdateSeen(id: string): Promise<T.GuardianUpdate> {
      const u = (await self.guardianUpdates()).find((x) => x.id === id);
      if (!u) throw new NotFoundError("update");
      if (u.seenAt) return u; // the first time stays the receipt
      await audit("guardian.seen", "reminder_decision", id, "ok", { studentId: u.studentId });
      return (await self.guardianUpdates()).find((x) => x.id === id)!;
    },
    async guardianDelivery(): Promise<T.GuardianDelivery> {
      if (actor.role !== "guardian") throw new ForbiddenError("role_lacks_action");
      const u = (await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId)) }))!;
      const ids = await db.select({ channel: t.channelIdentities.channel, preferred: t.channelIdentities.preferred }).from(t.channelIdentities)
        .where(and(eq(t.channelIdentities.schoolId, S), eq(t.channelIdentities.userId, actor.userId)));
      const rank = (c: string) => (c === "telegram" ? 0 : c === "whatsapp" ? 1 : 2);
      const chosen = [...ids].sort((a, b) => Number(b.preferred) - Number(a.preferred) || rank(a.channel) - rank(b.channel))[0];
      const has = (ch: string) => ids.some((x) => x.channel === ch);
      const kids = actor.childIds?.length ? await db.select({ id: t.students.id, name: t.students.name, paused: t.studentGuardians.messagesPausedAt }).from(t.studentGuardians)
        .innerJoin(t.students, eq(t.students.id, t.studentGuardians.studentId))
        .where(and(eq(t.studentGuardians.schoolId, S), eq(t.studentGuardians.guardianId, actor.userId), inArray(t.studentGuardians.studentId, actor.childIds))) : [];
      return {
        telegramLinked: has("telegram"), whatsappLinked: has("whatsapp"), discordLinked: has("discord"),
        preferredChannel: (chosen?.channel as T.GuardianDelivery["preferredChannel"]) ?? null,
        locale: u.locale, children: kids.map((k) => ({ studentId: k.id, firstName: k.name.split(" ")[0] ?? k.name, messages: !k.paused })),
      };
    },
    async setGuardianMessages(studentId: string, messages: boolean): Promise<T.GuardianDelivery> {
      if (actor.role !== "guardian") throw new ForbiddenError("role_lacks_action");
      if (!actor.childIds?.includes(studentId)) { await audit("guardian.messages", "student", studentId, "denied", { reason: "not_your_child" }); throw new NotFoundError("student"); }
      // Takes effect at once: queued family messages are checked against this again just before they go.
      await batch(db, [db.update(t.studentGuardians).set({ messagesPausedAt: messages ? null : now() })
        .where(and(eq(t.studentGuardians.schoolId, S), eq(t.studentGuardians.guardianId, actor.userId), eq(t.studentGuardians.studentId, studentId))),
        audit("guardian.messages", "student", studentId, "ok", { messages })]);
      return self.guardianDelivery();
    },
    async transitionWork(id: string, event: WorkEvent, reason?: string): Promise<T.WorkItem> {
      const w = await getWork(id, "work.transition");
      const studentSide = event === "progress" || event === "stuck";
      const teacherSide = event === "unblock" || event === "request_revision" || event === "complete";
      if (!studentSide && !teacherSide) throw new ValidationError("submit through /submissions");
      const action: Action = studentSide ? "work.report" : "feedback.send";
      await guard(action, { classId: w.classId, studentId: studentSide ? w.w.studentId : undefined }, ["work_item", id]);
      if (studentSide) mustBeOpen(w);
      return moveWork(w, event, action, { blockedReason: reason?.slice(0, 500) ?? null });
    },
    // file: raw bytes from the web upload; fileKey: already stored in R2 by the channel gateway.
    async submit(id: string, r: { text?: string; file?: { bytes: ArrayBuffer; name?: string }; fileKey?: string; mime?: string }): Promise<T.Submission> {
      const w = await getWork(id, "work.submit");
      await guard("work.submit", { classId: w.classId, studentId: w.w.studentId }, ["work_item", id]);
      mustBeOpen(w);
      if (!r.text?.trim() && !r.file && !r.fileKey) throw new ValidationError("text or file required");
      let fileKey = r.fileKey ?? null, mime = r.mime ?? null;
      if (r.fileKey && !r.fileKey.startsWith(`${S}/`)) throw new ValidationError("file is not in this school");
      if (r.file) {
        if (r.file.bytes.byteLength > MAX_UPLOAD) throw new ValidationError("too_large", { maxBytes: MAX_UPLOAD });
        mime = sniffMime(new Uint8Array(r.file.bytes));
        if (!mime) throw new ValidationError("unsupported file type");
        fileKey = `${S}/${await sha256Hex(r.file.bytes)}`;
        if (!ctx.files) throw new Error("R2 binding missing");
        await ctx.files.put(fileKey, r.file.bytes, { httpMetadata: { contentType: mime } }); // same bytes -> same key, idempotent
      }
      const prev = await db.select({ n: sql<number>`coalesce(max(${t.submissions.attempt}), 0)` }).from(t.submissions).where(and(eq(t.submissions.schoolId, S), eq(t.submissions.workItemId, id)));
      const sub = { id: uid(), schoolId: S, workItemId: id, attempt: Number(prev[0]?.n ?? 0) + 1, text: r.text?.slice(0, 8000) ?? null, fileKey, transcript: null, createdAt: now() };
      const event: WorkEvent = w.w.state === "revision_requested" ? "resubmit" : "submit";
      await moveWork(w, event, "work.submit", {}, (d) => [insertIfChanged(d, t.submissions, sub)]);
      live({ type: "submission.created", workItemId: id, submissionId: sub.id, classId: w.classId });
      return { id: sub.id, workItemId: id, attempt: sub.attempt, text: sub.text, fileKey, mime, createdAt: sub.createdAt.toISOString() };
    },
    async listSubmissions(id: string): Promise<(T.Submission & { feedback: T.Feedback[] })[]> {
      const w = await getWork(id, "progress.view");
      await guard("progress.view", { classId: w.classId, studentId: w.w.studentId }, ["work_item", id]);
      if (actor.role === "guardian") { await audit("progress.view", "work_item", id, "denied", { reason: "guardian_limited_view" }); throw new ForbiddenError("guardian_limited_view"); }
      const subs = await db.select().from(t.submissions).where(and(eq(t.submissions.schoolId, S), eq(t.submissions.workItemId, id))).orderBy(asc(t.submissions.attempt));
      const fb = subs.length ? await db.select().from(t.feedback).where(and(eq(t.feedback.schoolId, S), inArray(t.feedback.submissionId, subs.map((s) => s.id)))).orderBy(asc(t.feedback.createdAt)) : [];
      // The file's type lives with the stored object, so a photo, a PDF and a voice note show as what they are.
      const mimes = new Map(await Promise.all(subs.filter((s) => s.fileKey).map(async (s) => [s.fileKey!, (await ctx.files?.head(s.fileKey!))?.httpMetadata?.contentType ?? null] as const)));
      return subs.map((s) => ({
        id: s.id, workItemId: s.workItemId, attempt: s.attempt, text: s.text, fileKey: s.fileKey, mime: s.fileKey ? mimes.get(s.fileKey) ?? null : null, createdAt: s.createdAt.toISOString(),
        feedback: fb.filter((f) => f.submissionId === s.id).map((f) => ({ id: f.id, submissionId: f.submissionId, teacherId: f.teacherId, decision: f.decision, body: f.body, createdAt: f.createdAt.toISOString() })),
      }));
    },
    async readFile(key: string) {
      // Class notes: readable by anyone who may see notes for a class whose lesson uses this file.
      const noteClasses = await db.select({ c: t.lessons.classId }).from(t.lessons).innerJoin(t.documents, eq(t.documents.id, t.lessons.notesDocumentId))
        .where(and(eq(t.lessons.schoolId, S), eq(t.documents.schoolId, S), eq(t.documents.fileKey, key))).limit(50);
      if (noteClasses.some((x) => can(actor, "notes.view", { schoolId: S, classId: x.c }).allow)) return ctx.files?.get(key) ?? null;
      // Identical files share one key, so look for any submission with it that this actor may see.
      const subs = await db.select({ id: t.submissions.id, wi: t.submissions.workItemId }).from(t.submissions).where(and(eq(t.submissions.schoolId, S), eq(t.submissions.fileKey, key))).limit(50);
      const first = await found(subs[0], "file", key, "progress.view");
      if (actor.role !== "guardian") { // guardians never get files
        for (const sub of subs) {
          const w = await getWork(sub.wi, "progress.view");
          if (can(actor, "progress.view", { schoolId: S, classId: w.classId, studentId: w.w.studentId }).allow) return ctx.files?.get(key) ?? null;
        }
      }
      await audit("progress.view", "submission", first.id, "denied", { reason: actor.role === "guardian" ? "role_lacks_action" : "not_visible" });
      throw new ForbiddenError(actor.role === "guardian" ? "role_lacks_action" : "not_visible");
    },
    async giveFeedback(submissionId: string, r: T.FeedbackReq): Promise<T.Feedback> {
      const s = await found(await db.query.submissions.findFirst({ where: and(eq(t.submissions.schoolId, S), eq(t.submissions.id, submissionId)) }), "submission", submissionId, "feedback.send");
      const w = await getWork(s.workItemId, "feedback.send");
      await guard("feedback.send", { classId: w.classId }, ["submission", submissionId]);
      if (!r.body?.trim()) throw new ValidationError("body required");
      const f = { id: uid(), schoolId: S, submissionId, teacherId: actor.userId, decision: r.decision, body: r.body.slice(0, 4000), createdAt: now() };
      if (r.decision === "comment") await batch(db, [db.insert(t.feedback).values(f), audit("feedback.send", "submission", submissionId, "ok", { decision: "comment" })]);
      else await moveWork(w, r.decision === "revision" ? "request_revision" : "complete", "feedback.send", {}, (d) => [insertIfChanged(d, t.feedback, f)]);
      return { id: f.id, submissionId, teacherId: f.teacherId, decision: f.decision, body: f.body, createdAt: f.createdAt.toISOString() };
    },
    async studentWork(studentId: string): Promise<T.StudentWork[]> {
      const st = await getStudent(studentId, "progress.view");
      await guard("progress.view", { classId: st.classId, studentId }, ["student", studentId]);
      const rows = await db.select({ w: t.workItems, a: t.assignments }).from(t.workItems).innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId))
        .where(and(eq(t.workItems.schoolId, S), eq(t.workItems.studentId, studentId), eq(t.assignments.state, "published"))).orderBy(asc(t.assignments.dueAt));
      const limited = actor.role === "guardian";
      const fb = !limited && rows.length ? await db.select({ wi: t.submissions.workItemId, d: t.feedback.decision, body: t.feedback.body, at: t.feedback.createdAt }).from(t.feedback)
        .innerJoin(t.submissions, eq(t.submissions.id, t.feedback.submissionId)).where(and(eq(t.feedback.schoolId, S), inArray(t.submissions.workItemId, rows.map((r) => r.w.id)))).orderBy(asc(t.feedback.createdAt)) : [];
      return rows.map(({ w, a }) => ({
        workItemId: w.id, assignmentId: a.id, title: a.title, subject: a.subject, dueAt: a.dueAt.toISOString(), state: w.state, overdue: isOverdue(a.dueAt, w.state, now()),
        ...(limited ? {} : { feedback: fb.filter((f) => f.wi === w.id).map((f) => ({ decision: f.d, body: f.body, at: f.at.toISOString() })) }),
      }));
    },
    // Open work for the acting student, used by the chat handlers to resolve "it" in "I'm stuck on it".
    async myOpenWork() {
      if (!actor.studentId) return [];
      const rows = await db.select({ id: t.workItems.id, state: t.workItems.state, assignmentId: t.assignments.id, title: t.assignments.title, topic: t.assignments.telegramTopicId, dueAt: t.assignments.dueAt })
        .from(t.workItems).innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId))
        .where(and(eq(t.workItems.schoolId, S), eq(t.workItems.studentId, actor.studentId), eq(t.assignments.state, "published"), sql`${t.workItems.state} <> 'completed'`)).orderBy(asc(t.assignments.dueAt));
      return rows;
    },
    // Work item for (assignment ref, student ref) in the teacher's classes, for chat feedback.
    // Staff only: a student's classIds name their class, and this search would show classmates' names and work.
    async findWork(assignmentRef: string, studentRef: string) {
      if (actor.role !== "admin" && actor.role !== "teacher" && actor.role !== "coordinator") {
        await audit("feedback.send", "work_item", null, "denied", { reason: "role_lacks_action" });
        throw new ForbiddenError("role_lacks_action");
      }
      const scope = actor.role === "admin" ? null : (actor.classIds ?? []);
      const rows = await db.select({ id: t.workItems.id, assignmentId: t.assignments.id, title: t.assignments.title, name: t.students.name }).from(t.workItems)
        .innerJoin(t.assignments, eq(t.assignments.id, t.workItems.assignmentId)).innerJoin(t.students, eq(t.students.id, t.workItems.studentId))
        .where(and(eq(t.workItems.schoolId, S), scope ? inArray(t.assignments.classId, scope.length ? scope : ["-"]) : undefined));
      const a = normName(assignmentRef), s = normName(studentRef);
      return rows.filter((r) => (r.assignmentId === assignmentRef || normName(r.title).includes(a)) && normName(r.name).includes(s));
    },
    async latestSubmission(workItemId: string) {
      const w = await getWork(workItemId, "progress.view");
      await guard("progress.view", { classId: w.classId, studentId: w.w.studentId }, ["work_item", workItemId]);
      return db.query.submissions.findFirst({ where: and(eq(t.submissions.schoolId, S), eq(t.submissions.workItemId, workItemId)), orderBy: desc(t.submissions.attempt) });
    },

    // ===== audit =====
    // One correlation chain for the admin "why did this happen" view, with each actor's role (never a name).
    async traceEvents(correlationId: string): Promise<{ timezone: string; events: TraceEvent[] }> {
      if (actor.role !== "admin") { await audit("audit.read", "correlation", correlationId, "denied", { reason: "role_lacks_action" }); throw new ForbiddenError("role_lacks_action"); }
      await guard("audit.read", {});
      const rows = await db.select({ e: t.auditEvents, role: t.users.role }).from(t.auditEvents)
        .leftJoin(t.users, and(eq(t.users.id, t.auditEvents.actorId), eq(t.users.schoolId, S)))
        .where(and(eq(t.auditEvents.schoolId, S), eq(t.auditEvents.correlationId, correlationId))).orderBy(asc(t.auditEvents.at)).limit(500);
      return {
        timezone: (await school()).timezone,
        events: rows.map(({ e, role }) => ({ at: e.at.toISOString(), schoolId: e.schoolId, id: e.id, actorKind: e.actorKind, actorLabel: role ?? undefined, action: e.action, resourceKind: e.resourceKind, outcome: e.outcome, detail: e.detail })),
      };
    },

    async auditTimeline(q: { correlationId?: string; limit?: number; before?: string }): Promise<T.AuditEvent[]> {
      if (actor.role !== "admin" && actor.role !== "teacher" && actor.role !== "coordinator") await guard("audit.read", {});
      const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
      // Teachers see chains they took part in; admins see the whole school.
      // Audit rows carry no class, so teachers and coordinators see the chains they took part in.
      const mine = actor.role === "teacher" || actor.role === "coordinator" ? eq(t.auditEvents.actorId, actor.userId) : undefined;
      let where: SQL | undefined = and(eq(t.auditEvents.schoolId, S), q.correlationId ? eq(t.auditEvents.correlationId, q.correlationId) : undefined,
        q.before ? lt(t.auditEvents.at, new Date(q.before)) : undefined);
      if (mine) {
        if (q.correlationId) {
          const part = await db.query.auditEvents.findFirst({ where: and(where, mine) });
          if (!part) { await guard("audit.read", {}, ["correlation", q.correlationId]); }
        } else where = and(where, mine);
      }
      const rows = await db.select({ event: t.auditEvents, actorName: t.users.name }).from(t.auditEvents)
        .leftJoin(t.users, and(eq(t.users.schoolId, S), eq(t.users.id, t.auditEvents.actorId)))
        .where(where).orderBy(q.correlationId ? asc(t.auditEvents.at) : desc(t.auditEvents.at)).limit(limit);
      return rows.map(({ event: r, actorName }) => ({ id: r.id, correlationId: r.correlationId, actorId: r.actorId, actorName: actor.role === "admin" || actor.userId === r.actorId ? actorName : undefined, actorKind: r.actorKind, action: r.action, resourceKind: r.resourceKind, resourceId: r.resourceId, outcome: r.outcome, detail: r.detail, at: r.at.toISOString() }));
    },
    // Lets the channel layer record a denial it decided on (wrong context, unlinked chat) under the same rules.
    async recordDenied(action: string, kind: string | null, id: string | null, reason: string) { await audit(action, kind, id, "denied", { reason }); },

    // ===== tracker: buildings and rooms =====
    async listBuildings(): Promise<T.Building[]> {
      await guard("tracker.view", {});
      return db.select({ id: t.buildings.id, name: t.buildings.name, lat: t.buildings.lat, lng: t.buildings.lng }).from(t.buildings).where(eq(t.buildings.schoolId, S)).orderBy(asc(t.buildings.name));
    },
    async saveBuilding(r: T.BuildingReq, id?: string): Promise<T.Building> {
      await guard("school.configure", {});
      const b = { name: r.name.trim(), lat: r.lat ?? null, lng: r.lng ?? null };
      if (id) {
        const res = await batch(db, [db.update(t.buildings).set(b).where(and(eq(t.buildings.schoolId, S), eq(t.buildings.id, id))), audit("building.update", "building", id, "ok")]);
        if (!changed(res[0])) throw new NotFoundError("building");
        return { id, ...b };
      }
      const nb = { id: uid(), schoolId: S, ...b };
      await batch(db, [db.insert(t.buildings).values(nb), audit("building.create", "building", nb.id, "ok")]);
      return { id: nb.id, ...b };
    },
    async deleteBuilding(id: string) {
      await guard("school.configure", {});
      if (await db.query.rooms.findFirst({ where: and(eq(t.rooms.schoolId, S), eq(t.rooms.buildingId, id)) })) throw new ConflictError("building has rooms");
      await batch(db, [db.delete(t.buildings).where(and(eq(t.buildings.schoolId, S), eq(t.buildings.id, id))), audit("building.delete", "building", id, "ok")]);
    },
    async listRooms(): Promise<T.Room[]> {
      await guard("tracker.view", {});
      const rows = await db.select().from(t.rooms).where(eq(t.rooms.schoolId, S)).orderBy(asc(t.rooms.floor), asc(t.rooms.name));
      return rows.map(({ schoolId: _, ...r }) => r);
    },
    async saveRoom(r: T.RoomReq, id?: string): Promise<T.Room> {
      await guard("school.configure", {});
      await found(await db.query.buildings.findFirst({ where: and(eq(t.buildings.schoolId, S), eq(t.buildings.id, r.buildingId)) }), "building", r.buildingId, "room.save");
      const v = { buildingId: r.buildingId, name: r.name.trim(), floor: r.floor ?? 0, x: r.x, y: r.y, w: r.w, h: r.h, kind: r.kind ?? "classroom" };
      if (id) {
        const res = await batch(db, [db.update(t.rooms).set(v).where(and(eq(t.rooms.schoolId, S), eq(t.rooms.id, id))), audit("room.update", "room", id, "ok")]);
        if (!changed(res[0])) throw new NotFoundError("room");
        return { id, ...v };
      }
      const nr = { id: uid(), schoolId: S, ...v };
      await batch(db, [db.insert(t.rooms).values(nr), audit("room.create", "room", nr.id, "ok")]);
      return { id: nr.id, ...v };
    },
    async deleteRoom(id: string) {
      await guard("school.configure", {});
      // Another school's room id is "not found", so no false "room.delete ok" audit row is written.
      await found(await db.query.rooms.findFirst({ where: and(eq(t.rooms.schoolId, S), eq(t.rooms.id, id)) }), "room", id, "school.configure");
      if (await db.query.timetableSlots.findFirst({ where: and(eq(t.timetableSlots.schoolId, S), eq(t.timetableSlots.roomId, id)) })) throw new ConflictError("room is on the timetable");
      await batch(db, [db.delete(t.rooms).where(and(eq(t.rooms.schoolId, S), eq(t.rooms.id, id))), audit("room.delete", "room", id, "ok")]);
    },

    // ===== timetable =====
    async studentSchedule(teacherId?: string): Promise<T.SchoolSchedule> {
      if (actor.role !== "student") throw new ForbiddenError("role_lacks_action");
      await guard("progress.view", { studentId: actor.studentId });
      const student = await getStudent(actor.studentId!, "progress.view");
      const slots = t.timetableSlots;
      if (teacherId) {
        const [shared] = await db.select({ id: slots.id }).from(slots)
          .where(and(eq(slots.schoolId, S), eq(slots.classId, student.classId), eq(slots.teacherId, teacherId))).limit(1);
        if (!shared) throw new NotFoundError("teacher schedule");
      }
      const periods = await db.select({
        id: slots.id, weekday: slots.weekday, start: slots.start, end: slots.end,
        classId: slots.classId, subject: slots.subject, className: t.classes.name, roomName: t.rooms.name,
        teacher: { id: t.users.id, name: t.users.name },
      }).from(slots)
        .innerJoin(t.users, and(eq(t.users.schoolId, S), eq(t.users.role, "teacher"), eq(t.users.id, slots.teacherId)))
        .leftJoin(t.rooms, and(eq(t.rooms.schoolId, S), eq(t.rooms.id, slots.roomId)))
        .leftJoin(t.classes, and(eq(t.classes.schoolId, S), eq(t.classes.id, slots.classId)))
        .where(and(eq(slots.schoolId, S), teacherId ? eq(slots.teacherId, teacherId) : eq(slots.classId, student.classId)))
        .orderBy(asc(slots.weekday), asc(slots.start));
      return { periods: periods.map(({ classId, ...period }) => classId === student.classId ? period
        : { ...period, className: null, roomName: null, subject: null }) };
    },

    async listTimetable(q: { teacherId?: string; weekday?: number }): Promise<T.TimetableSlot[]> {
      await guard("tracker.view", {});
      const rows = await db.select().from(t.timetableSlots).where(and(eq(t.timetableSlots.schoolId, S),
        q.teacherId ? eq(t.timetableSlots.teacherId, q.teacherId) : undefined, q.weekday ? eq(t.timetableSlots.weekday, q.weekday) : undefined))
        .orderBy(asc(t.timetableSlots.weekday), asc(t.timetableSlots.start));
      return rows.map(({ schoolId: _, ...s }) => s);
    },
    async importTimetable(csv: string, replace = false): Promise<T.TimetableImportRes> {
      await guard("school.configure", {});
      const { rows, errors } = parseTimetableCsv(csv);
      const teachers = await db.select({ id: t.users.id, email: t.users.email }).from(t.users).where(and(eq(t.users.schoolId, S), eq(t.users.role, "teacher")));
      const classes = await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S));
      const rooms = await db.select({ id: t.rooms.id, name: t.rooms.name }).from(t.rooms).where(eq(t.rooms.schoolId, S));
      const lc = (s: string | null) => s?.trim().toLowerCase();
      const slots: (typeof t.timetableSlots.$inferInsert)[] = [];
      for (const r of rows) {
        const teacher = teachers.find((x) => lc(x.email) === r.teacherEmail);
        const room = rooms.find((x) => lc(x.name) === lc(r.roomName));
        const cls = r.className ? classes.find((x) => lc(x.name) === lc(r.className)) : null;
        if (!teacher) errors.push({ line: r.line, message: `unknown teacher ${r.teacherEmail}` });
        else if (!room) errors.push({ line: r.line, message: `unknown room ${r.roomName}` });
        else if (r.className && !cls) errors.push({ line: r.line, message: `unknown class ${r.className}` });
        else slots.push({ id: uid(), schoolId: S, teacherId: teacher.id, classId: cls?.id ?? null, roomId: room.id, subject: r.subject, weekday: r.weekday, start: r.start, end: r.end });
      }
      if (errors.length) return { imported: 0, errors: errors.sort((a, b) => a.line - b.line) }; // all or nothing
      const touched = [...new Set(slots.map((s) => s.teacherId))];
      await batch(db, [
        ...(replace && touched.length ? [db.delete(t.timetableSlots).where(and(eq(t.timetableSlots.schoolId, S), inArray(t.timetableSlots.teacherId, touched)))] : []),
        ...slots.map((s) => db.insert(t.timetableSlots).values(s)),
        audit("timetable.import", "school", S, "ok", { slots: slots.length, replace }),
      ]);
      return { imported: slots.length, errors: [] };
    },

    // ===== check-ins and whereabouts =====
    // Live location counts only for teachers who opted in; otherwise it is dropped and audited as skipped.
    async checkin(r: T.CheckinReq, source: "telegram_text" | "telegram_location" | "web" = "web"): Promise<{ id: string; at: string; expiresAt: string } | { ignored: "location_not_opted_in"; firstTime: boolean } | { ignored: "outside_duty_hours" }> {
      await guard("tracker.checkin", {});
      if (actor.role !== "teacher") throw new ForbiddenError("role_lacks_action");
      if (source === "telegram_location") {
        const u = await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId)) });
        if (!u?.locationOptIn) {
          // The guarded update is the race-safe "told once" marker; only the winner audits and replies, so the
          // stream of live-location updates Telegram sends adds nothing more.
          const r = await db.update(t.users).set({ locationNoticeAt: now() }).where(and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId), isNull(t.users.locationNoticeAt))).run();
          if (changed(r)) await audit("tracker.location_ignored", "teacher", actor.userId, "skipped", { reason: "not_opted_in" });
          return { ignored: "location_not_opted_in", firstTime: changed(r) };
        }
      }
      if ((r.status as string) === "on_leave") throw new ValidationError("leave is recorded as attendance, not a check-in");
      if (r.roomId) await getRoom(r.roomId, "tracker.checkin");
      const at = now();
      if (!(await onDuty(at)).on) return { ignored: "outside_duty_hours" }; // nothing is stored outside duty hours
      const c = { id: uid(), schoolId: S, teacherId: actor.userId, roomId: r.roomId ?? null, status: r.status, source, at, expiresAt: new Date(at.getTime() + CHECKIN_TTL_MS) };
      await batch(db, [db.insert(t.teacherCheckins).values(c), audit("tracker.checkin", "room", c.roomId, "ok", { status: r.status, source })]);
      live({ type: "tracker.checkin", teacherId: actor.userId, roomId: c.roomId, status: c.status });
      return { id: c.id, at: at.toISOString(), expiresAt: c.expiresAt.toISOString() };
    },
    // The notice could not be sent: clear the marker so the next location share tries again.
    async resetLocationNotice() {
      await db.update(t.users).set({ locationNoticeAt: null }).where(and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId)));
    },
    async setLocationOptIn(optIn: boolean) {
      await guard("tracker.checkin", {});
      if (actor.role !== "teacher") throw new ForbiddenError("role_lacks_action");
      await batch(db, [
        db.update(t.users).set({ locationOptIn: optIn }).where(and(eq(t.users.schoolId, S), eq(t.users.id, actor.userId))),
        audit("tracker.location_opt_in", "teacher", actor.userId, "ok", { optIn }),
      ]);
    },
    // Own history for a teacher; any teacher's for an admin (audited, for cover planning); nobody else.
    async checkinHistory(teacherId: string, from: Date, to: Date): Promise<T.CheckinRecord[]> {
      if (to.getTime() - from.getTime() > 31 * 86_400_000 || to < from) throw new ValidationError("window_max_31_days");
      const own = actor.role === "teacher" && teacherId === actor.userId;
      if (!own) {
        if (actor.role !== "admin") { await audit("tracker.history", "teacher", teacherId, "denied", { reason: "not_self" }); throw new ForbiddenError("not_self"); }
        await getTeacher(teacherId, "tracker.history");
        await audit("tracker.history", "teacher", teacherId, "ok", { from: from.toISOString(), to: to.toISOString() });
      }
      const rows = await db.select().from(t.teacherCheckins).where(and(eq(t.teacherCheckins.schoolId, S), eq(t.teacherCheckins.teacherId, teacherId), gte(t.teacherCheckins.at, from), lte(t.teacherCheckins.at, to)))
        .orderBy(desc(t.teacherCheckins.at)).limit(500);
      return rows.map((c) => ({ id: c.id, roomId: c.roomId, status: c.status, source: c.source, at: c.at.toISOString(), expiresAt: c.expiresAt.toISOString() }));
    },
    async whereabouts(at: Date, teacherIds?: string[]): Promise<T.Whereabouts[]> {
      await guard("tracker.view", {});
      const { s, on } = await onDuty(at);
      const { date } = localParts(at, s.timezone);
      const teachers = await db.select({ id: t.users.id, name: t.users.name }).from(t.users)
        .where(and(eq(t.users.schoolId, S), eq(t.users.role, "teacher"), teacherIds ? inArray(t.users.id, teacherIds) : undefined)).orderBy(asc(t.users.name));
      if (!teachers.length) return [];
      if (!on) return []; // no position at all outside duty hours
      // Admins may look back within today only (the scrubber's range); older days are timetable for everyone.
      const past = at.getTime() < now().getTime() - 5 * 60_000;
      const adminToday = actor.role === "admin" && localParts(at, s.timezone).date === localParts(now(), s.timezone).date;
      if (past && adminToday) await audit("tracker.history", "school", S, "ok", { at: at.toISOString(), teachers: teacherIds?.length ?? "all" });
      const useCheckins = !past || adminToday;
      const ids = teachers.map((x) => x.id);
      const slots = await slotsFor();
      const checkins = await db.select().from(t.teacherCheckins).where(and(eq(t.teacherCheckins.schoolId, S), inArray(t.teacherCheckins.teacherId, ids), lte(t.teacherCheckins.at, at), gte(t.teacherCheckins.expiresAt, new Date(at.getTime() - CHECKIN_TTL_MS))))
        .orderBy(desc(t.teacherCheckins.at));
      const covers = await db.select().from(t.coverRequests).where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.date, date), inArray(t.coverRequests.state, ["open", "proposed", "assigned"])));
      // Leave comes from attendance, the one source of truth; check-ins are location only.
      const away = new Set([...(await currentFor("teacher", date, ids)).values()].filter((r) => r.status === "absent" || r.status === "leave").map((r) => r.subjectId));
      const bOf = await roomBuildings();
      return teachers.map((tch) => whereIs({
        teacher: tch, at, tz: s.timezone,
        checkin: useCheckins ? (checkins.find((c) => c.teacherId === tch.id) ?? null) : null,
        slots: slots.filter((x) => x.teacherId === tch.id),
        coverSlots: covers.filter((c) => c.coverTeacherId === tch.id && c.state === "assigned").flatMap((c) => slots.filter((x) => x.id === c.slotId)),
        onLeave: away.has(tch.id),
        buildingOfRoom: bOf,
      }));
    },
    // null outside duty hours, when no position is served.
    async whereIs(teacherId: string, at: Date): Promise<T.Whereabouts | null> {
      await getTeacher(teacherId, "tracker.view");
      return (await self.whereabouts(at, [teacherId]))[0] ?? null;
    },
    async freeNow(at: Date) {
      return (await self.whereabouts(at)).filter((w) => w.status === "free");
    },

    // ===== classroom understanding =====
    async assignmentEvidence(id: string): Promise<T.AssignmentEvidence> {
      const a = await getAssignment(id, "insight.view");
      await guard("insight.view", { classId: a.classId }, ["assignment", id]);
      return evidenceFor(a);
    },
    async assignmentInsight(id: string): Promise<T.AssignmentInsight | null> {
      const a = await getAssignment(id, "insight.view");
      await guard("insight.view", { classId: a.classId }, ["assignment", id]);
      const row = await db.query.assignmentInsights.findFirst({ where: and(eq(t.assignmentInsights.schoolId, S), eq(t.assignmentInsights.assignmentId, id)) });
      if (!row) return null;
      const current = await evidenceFor(a);
      const students = await db.select({ id: t.students.id, name: t.students.name }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, a.classId)));
      return { assignmentId: id, evidenceHash: row.evidenceHash, evidenceCount: row.evidenceCount, payload: row.payload, model: row.model, promptVersion: row.promptVersion,
        generatedAt: row.generatedAt.toISOString(), stale: row.evidenceHash !== current.evidenceHash, students: Object.fromEntries(students.map((x) => [x.id, x.name])) };
    },

    // #81: what a teaching draft is made from: one group of the stored insight, with only the records still behind it
    // (a removed doubt or one this teacher can no longer see is never used). Drafts are text for the teacher; nothing is sent.
    // seen: the insight version (evidenceHash) the teacher was looking at; group is a position in that version's list.
    async teachingDraftInput(id: string, group: number, seen: string): Promise<{ input: Omit<TeachingInput, "kind">; stale: boolean }> {
      const a = await getAssignment(id, "insight.view");
      await guard("insight.view", { classId: a.classId }, ["assignment", id]);
      const row = await db.query.assignmentInsights.findFirst({ where: and(eq(t.assignmentInsights.schoolId, S), eq(t.assignmentInsights.assignmentId, id)) });
      const g = (row?.payload as { groups?: InsightGroup[] } | undefined)?.groups?.[group];
      if (!row || !g) throw new NotFoundError("insight group");
      if (row.evidenceHash !== seen) throw new ConflictError("the summary was refreshed; reload to see the current groups");
      const current = await evidenceFor(a);
      const roster = await db.select({ id: t.students.id, name: t.students.name }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, a.classId)));
      const evidence = insightInputFromEvidence({ assignmentId: a.id, schoolId: S, assignmentTitle: a.title, students: roster, items: current.items }).evidence;
      const live = new Set(evidence.map((e) => e.id));
      const ids = g.evidenceIds.filter((e) => live.has(e));
      if (!ids.length) throw new ConflictError("the records behind this group have changed; wait for the summary to refresh");
      const onRoster = new Set(roster.map((r) => r.id));
      const withRecord = new Set(evidence.filter((e) => ids.includes(e.id)).map((e) => e.studentId));
      return {
        input: { assignmentTitle: a.title, subject: a.subject ?? undefined, roster, evidence: evidence.filter((e) => ids.includes(e.id)),
          group: { ...g, evidenceIds: ids, students: g.students.filter((x) => onRoster.has(x.id) && withRecord.has(x.id)) } },
        stale: row.evidenceHash !== current.evidenceHash,
      };
    },
    async recordTeachingDraft(id: string, detail: { kind: string; group: number; source: string; uncertain: boolean }) {
      await audit("insight.draft", "assignment", id, "ok", detail);
    },

    // ===== briefs =====
    async createBrief(r: T.CreateBriefReq): Promise<T.Brief> {
      await getClass(r.classId, "assignment.create");
      await guard("assignment.create", { classId: r.classId }, ["class", r.classId]);
      if (!!r.documentId === !!r.text) throw new ValidationError("send either documentId or text");
      if (r.documentId) {
        const d = await getReadableDocument(r.documentId);
        if (d.ownerKind !== "class" || d.ownerId !== r.classId) throw new ValidationError("document belongs to another class");
      }
      const text = r.text?.trim();
      if (r.text !== undefined && (!text || text.length > 20_000)) throw new ValidationError("text must be 1 to 20,000 characters");
      const b = { id: uid(), schoolId: S, classId: r.classId, authorId: actor.userId, documentId: r.documentId ?? null, pastedText: text ?? null, state: "reading" as const, values: {}, version: 1, readStartedAt: now(), createdAt: now(), updatedAt: now() };
      await batch(db, [db.insert(t.briefs).values(b), audit("brief.create", "brief", b.id, "ok", { classId: r.classId, source: r.documentId ? "document" : "text" })]);
      return briefView((await db.query.briefs.findFirst({ where: eq(t.briefs.id, b.id) }))!);
    },
    // Reads the brief: text from the cached extract (or the pasted text), then the model's fields. An unreadable file
    // and a passing model or network failure end in different states, so the teacher gets the right way out.
    async readBrief(id: string, convert: (file: { name: string; mime: string; bytes: ArrayBuffer }) => Promise<string>, extract: (input: BriefReadInput) => Promise<BriefRead>): Promise<T.Brief> {
      const b = await getBrief(id);
      if (!["reading", "needs_input", "ready", "failed"].includes(b.state)) throw new ConflictError(`brief is ${b.state}`);
      const claim = await db.update(t.briefs).set({ state: "reading", failure: null, readStartedAt: now(), updatedAt: now() })
        .where(and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id), eq(t.briefs.state, b.state), eq(t.briefs.version, b.version))).run();
      if (!changed(claim)) throw new ConflictError("brief changed, reload");
      const fail = async (failure: "unreadable" | "transient", err: unknown) => {
        await batch(db, [db.update(t.briefs).set({ state: "failed", failure, updatedAt: now() }).where(and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id), eq(t.briefs.state, "reading"))),
          audit("brief.read", "brief", id, "failed", { failure, error: err instanceof AppError ? err.code : "error" })]);
        return briefView((await db.query.briefs.findFirst({ where: eq(t.briefs.id, id) }))!);
      };
      let text: string;
      let original: { name: string; mime: string; bytes: ArrayBuffer } | undefined;
      try {
        if (b.pastedText) text = b.pastedText;
        else {
          await self.extractDocument(b.documentId!, convert);
          const x = (await db.query.documentExtracts.findFirst({ where: and(eq(t.documentExtracts.schoolId, S), eq(t.documentExtracts.documentId, b.documentId!)) }))!;
          text = (await (await ctx.files!.get(x.markdownKey))?.text()) ?? "";
          if (!text.trim()) throw new ValidationError("unreadable_file");
          // Photos and PDFs go to the reader as they are, so it sees the layout and not only the converted text.
          const d = await getReadableDocument(b.documentId!);
          if (d.mime.startsWith("image/") || d.mime === "application/pdf") {
            const obj = await ctx.files!.get(d.fileKey);
            if (obj) original = { name: d.id, mime: d.mime, bytes: await obj.arrayBuffer() };
          }
        }
      } catch (err) { return fail(err instanceof ValidationError ? "unreadable" : "transient", err); }
      let x: Awaited<ReturnType<typeof extract>>;
      const classLabel = (await getClass(b.classId, "assignment.create")).name;
      try { x = await extract({ text, pasted: !!b.pastedText, original, classLabel }); } catch (err) { return fail(err instanceof ValidationError ? "unreadable" : "transient", err); }
      // A poor scan is unreadable only when the title or deadline can't be pointed to; a smudged corner stays reviewable.
      const evidence = (f: string) => !!(x.fields as Record<string, { evidence?: unknown } | undefined>)[f]?.evidence;
      if (x.quality?.poorScan && !(evidence("title") && evidence("dueAt"))) return fail("unreadable", new ValidationError("poor_scan"));
      // The parser resolves the deadline to an ISO time in the school's zone; a date it couldn't place stays a question.
      const fields = "dueAt" in x ? { ...(x.fields as object), dueAt: { ...((x.fields as Record<string, object>).dueAt ?? {}), value: x.dueAt?.iso ? endOfDay(x.dueAt.iso, (await school()).timezone) : null } } : x.fields;
      // text: what the parser read (a photo's transcript, not its description); evidence and quotes point into it
      const parsed = { fields, injection: x.injection, promptVersion: x.promptVersion, model: x.model, ...(x.text ? { text: x.text.slice(0, 20_000) } : {}) };
      const merged = { ...b, parsed, ambiguities: x.ambiguities as BriefRow["ambiguities"] }; // the teacher's values are kept
      const state = nextState(merged);
      // Recovered: an earlier read of this brief failed (model or network) and this one worked.
      const recovered = !!(await db.query.auditEvents.findFirst({ where: and(eq(t.auditEvents.schoolId, S), eq(t.auditEvents.resourceKind, "brief"), eq(t.auditEvents.resourceId, id), eq(t.auditEvents.action, "brief.read"), eq(t.auditEvents.outcome, "failed")) }));
      const res = await batch(db, [
        db.update(t.briefs).set({ parsed, ambiguities: merged.ambiguities, state, version: sql`${t.briefs.version} + 1`, updatedAt: now() })
          .where(and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id), eq(t.briefs.state, "reading"))),
        insertIfChanged(db, t.auditEvents, auditRow("brief.read", "brief", id, "ok", { state, questions: briefQuestions(merged).length, injection: x.injection.length, ...(recovered ? { recovered: true } : {}) })),
      ]);
      if (!changed(res[0])) throw new ConflictError("brief changed while reading");
      return briefView((await db.query.briefs.findFirst({ where: eq(t.briefs.id, id) }))!);
    },
    async listBriefs(q: { classId?: string; state?: T.BriefState }): Promise<T.Brief[]> {
      await expireBriefs();
      let cond: SQL | undefined;
      if (q.classId) { await getClass(q.classId, "assignment.create"); await guard("assignment.create", { classId: q.classId }, ["class", q.classId]); cond = eq(t.briefs.classId, q.classId); }
      else if (actor.role === "admin") await guard("assignment.create", {});
      else if (actor.role === "teacher") { if (!actor.classIds?.length) return []; cond = inArray(t.briefs.classId, actor.classIds); }
      else await guard("assignment.create", {});
      const rows = await db.select().from(t.briefs).where(and(eq(t.briefs.schoolId, S), cond, q.state ? eq(t.briefs.state, q.state) : undefined)).orderBy(desc(t.briefs.updatedAt)).limit(200);
      return Promise.all(rows.map(briefView));
    },
    async getBrief(id: string): Promise<T.Brief & { source: string | null }> {
      const b = await getBrief(id);
      let source = b.pastedText ?? (b.parsed as { text?: string } | null)?.text ?? null;
      if (!source && b.documentId) {
        const x = await db.query.documentExtracts.findFirst({ where: and(eq(t.documentExtracts.schoolId, S), eq(t.documentExtracts.documentId, b.documentId)) });
        source = x ? ((await (await ctx.files?.get(x.markdownKey))?.text()) ?? null) : null;
      }
      return { ...(await briefView(b)), source: source?.slice(0, 20_000) ?? null };
    },
    async updateBrief(id: string, r: T.UpdateBriefReq): Promise<T.Brief> {
      const b = await getBrief(id);
      if (b.state !== "needs_input" && b.state !== "ready") throw new ConflictError(`brief is ${b.state}`);
      if (r.version !== b.version) throw new ConflictError("brief changed, review again");
      checkBriefValues(r.values);
      const values = { ...b.values };
      for (const [k, v] of Object.entries(r.values)) if ((BRIEF_FIELDS as readonly string[]).includes(k)) values[k] = typeof v === "string" ? v.trim() : null;
      const state = nextState({ ...b, values });
      const res = await batch(db, [
        db.update(t.briefs).set({ values, state, version: b.version + 1, updatedAt: now() }).where(and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id), eq(t.briefs.version, b.version))),
        insertIfChanged(db, t.auditEvents, auditRow("brief.update", "brief", id, "ok", { fields: Object.keys(r.values), state })),
      ]);
      if (!changed(res[0])) throw new ConflictError("brief changed, review again");
      return briefView((await db.query.briefs.findFirst({ where: eq(t.briefs.id, id) }))!);
    },
    // Publishes once. The brief is claimed (ready -> published at this version) before the assignment is made under
    // a fixed id, so a repeat or a retry after a crash finishes the same assignment instead of making a second one.
    async approveBrief(id: string, r: T.ApproveBriefReq): Promise<T.ApproveBriefRes> {
      const b = await getBrief(id, "assignment.approve");
      const tz = (await school()).timezone;
      const dueIso = endOfDay(String(effective(b, "dueAt")), tz);
      if (b.state !== "published") {
        if (b.state === "needs_input") throw new ValidationError("answer the open questions before publishing", { questions: briefQuestions(b).filter((q) => !q.answered).map((q) => q.field) });
        if (b.state !== "ready") throw new ConflictError(`brief is ${b.state}`);
        if (r.version !== b.version) throw new ConflictError("brief changed, review again");
        for (const tg of r.targets ?? []) await checkTarget(b.classId, tg);
        checkBriefValues({ dueAt: dueIso }); // a due date can pass while a brief waits
        // Checked before the claim, so a stale audience leaves the brief ready to approve again, not half-published.
        const aud = await audience(b.classId, r.targets?.length ? r.targets : [{ kind: "class", id: b.classId }]);
        if (r.audienceHash && r.audienceHash !== aud.audienceHash) throw new AudienceChanged({ before: r.audienceHash, after: aud });
        const claim = await batch(db, [
          db.update(t.briefs).set({ state: "published", assignmentId: `asg_brief_${id}`, updatedAt: now() }).where(and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id), eq(t.briefs.state, "ready"), eq(t.briefs.version, r.version))),
          insertIfChanged(db, t.auditEvents, auditRow("brief.approve", "brief", id, "ok", { version: r.version, targets: r.targets?.length ?? 0 })),
        ]);
        if (!changed(claim[0])) throw new ConflictError("brief changed, review again");
      }
      const p = (await db.query.briefs.findFirst({ where: eq(t.briefs.id, id) }))!;
      const asgId = p.assignmentId!;
      let a = await self.createAssignment({ classId: p.classId, title: String(effective(p, "title")), subject: (effective(p, "subject") as string | null) ?? undefined,
        instructions: String(effective(p, "instructions")), dueAt: endOfDay(String(effective(p, "dueAt")), tz), targets: r.targets, audienceHash: r.audienceHash }, asgId);
      if (a.state === "draft") a = await self.transitionAssignment(asgId, "submit");
      if (a.state === "pending_approval") a = await self.transitionAssignment(asgId, "approve");
      return { brief: await briefView(p), assignment: a };
    },
    async rejectBrief(id: string): Promise<T.Brief> {
      const b = await getBrief(id);
      if (b.state === "published" || b.state === "rejected") throw new ConflictError(`brief is ${b.state}`);
      const res = await batch(db, [
        db.update(t.briefs).set({ state: "rejected", updatedAt: now() }).where(and(eq(t.briefs.schoolId, S), eq(t.briefs.id, id), eq(t.briefs.state, b.state))),
        insertIfChanged(db, t.auditEvents, auditRow("brief.reject", "brief", id, "ok", { from: b.state })),
      ]);
      if (!changed(res[0])) throw new ConflictError("brief changed, reload");
      return briefView((await db.query.briefs.findFirst({ where: eq(t.briefs.id, id) }))!);
    },

    // ===== documents and extracts =====
    async uploadDocument(classId: string, file: { bytes: ArrayBuffer }): Promise<T.Document> {
      await getClass(classId, "assignment.create");
      await guard("assignment.create", { classId }, ["class", classId]);
      const d = await storeDocument(file.bytes, "assignment_brief", classId);
      await audit("document.upload", "document", d.id, "ok", { classId, mime: d.mime });
      return { id: d.id, sha256: d.sha256, mime: d.mime, bytes: d.bytes, type: d.type, createdAt: d.createdAt.toISOString() };
    },
    // convert turns the file into markdown (Workers AI toMarkdown in the Worker, a stub in tests). It runs once per
    // document; the same bytes in a school are always the same document, so this is also once per file.
    async extractDocument(id: string, convert: (file: { name: string; mime: string; bytes: ArrayBuffer }) => Promise<string>): Promise<T.DocumentExtract> {
      const d = await getReadableDocument(id);
      const view = (x: typeof t.documentExtracts.$inferSelect, cached: boolean): T.DocumentExtract => ({ documentId: id, sha256: x.sha256, extractorVersion: x.extractorVersion, cached, sections: x.sections });
      const mine = await db.query.documentExtracts.findFirst({ where: and(eq(t.documentExtracts.schoolId, S), eq(t.documentExtracts.documentId, id)) });
      if (mine) return view(mine, true);
      if (!ctx.files) throw new Error("R2 binding missing");
      const obj = await ctx.files.get(d.fileKey);
      if (!obj) throw new NotFoundError("file");
      const markdown = await convert({ name: `${d.id}`, mime: d.mime, bytes: await obj.arrayBuffer() });
      const parts = splitSections(markdown);
      const markdownKey = `${S}/extracts/${d.sha256}.md`;
      await ctx.files.put(markdownKey, markdown, { httpMetadata: { contentType: "text/markdown" } }); // R2 first, then the row
      const row = { documentId: id, schoolId: S, sha256: d.sha256, markdownKey, sections: parts.map(({ id, heading, text }) => ({ id, heading, chars: text.length })), extractorVersion: EXTRACTOR_VERSION, createdAt: now() };
      await batch(db, [db.insert(t.documentExtracts).values(row).onConflictDoNothing(), audit("document.extract", "document", id, "ok", { sections: parts.length, chars: markdown.length })]);
      return view(row, false);
    },
    async extractSections(id: string, sectionIds: number[]): Promise<T.ExtractSectionsRes> {
      await getReadableDocument(id);
      const x = await found(await db.query.documentExtracts.findFirst({ where: and(eq(t.documentExtracts.schoolId, S), eq(t.documentExtracts.documentId, id)) }), "extract", id, "assignment.create");
      const obj = await ctx.files?.get(x.markdownKey);
      if (!obj) throw new NotFoundError("extract");
      const parts = splitSections(await obj.text());
      const want = new Set(sectionIds);
      return { sections: parts.filter((p) => want.has(p.id)).map(({ id, heading, text }) => ({ id, heading, text })) };
    },

    // ===== lessons and class notes =====
    async openLesson(r: T.OpenLessonReq): Promise<T.Lesson> {
      checkDate(r.date);
      const slot = await found(await db.query.timetableSlots.findFirst({ where: and(eq(t.timetableSlots.schoolId, S), eq(t.timetableSlots.id, r.slotId)) }), "slot", r.slotId, "lesson.complete");
      if (!slot.classId) throw new ValidationError("slot has no class");
      await guard("lesson.complete", { classId: slot.classId }, ["slot", slot.id]);
      if (slot.weekday !== weekdayOf(r.date)) throw new ValidationError("slot is not on that weekday");
      const existing = await db.query.lessons.findFirst({ where: and(eq(t.lessons.schoolId, S), eq(t.lessons.slotId, r.slotId), eq(t.lessons.date, r.date)) });
      if (existing) return (await lessonViews([existing]))[0]!;
      // A topic not finished last time carries over to the next lesson of that class and subject.
      const carried = await db.select({ topic: t.lessons.topic }).from(t.lessons).innerJoin(t.timetableSlots, eq(t.timetableSlots.id, t.lessons.slotId))
        .where(and(eq(t.lessons.schoolId, S), eq(t.lessons.classId, slot.classId), slot.subject ? eq(t.timetableSlots.subject, slot.subject) : undefined,
          inArray(t.lessons.status, ["partial", "not_held"]), lt(t.lessons.date, r.date))).orderBy(desc(t.lessons.date)).limit(1);
      const l = { id: uid(), schoolId: S, classId: slot.classId, slotId: slot.id, date: r.date, teacherId: slot.teacherId, status: "planned" as const, topic: carried[0]?.topic ?? null, createdAt: now() };
      await batch(db, [db.insert(t.lessons).values(l).onConflictDoNothing(), audit("lesson.open", "lesson", l.id, "ok", { date: r.date })]);
      const row = await db.query.lessons.findFirst({ where: and(eq(t.lessons.schoolId, S), eq(t.lessons.slotId, r.slotId), eq(t.lessons.date, r.date)) });
      return (await lessonViews([row!]))[0]!;
    },
    async completeLesson(id: string, r: T.CompleteLessonReq): Promise<T.Lesson> {
      const l = await getLessonRow(id, "lesson.complete");
      await guard("lesson.complete", { classId: l.classId }, ["lesson", id]);
      if (r.notesDocumentId) await found(await db.query.documents.findFirst({ where: and(eq(t.documents.schoolId, S), eq(t.documents.id, r.notesDocumentId)) }), "document", r.notesDocumentId, "lesson.complete");
      const doubtIds = r.resolvedDoubtIds ?? [];
      // A lesson that didn't happen addressed nothing: its planned questions stay open for the next one.
      if (r.status === "not_held" && doubtIds.length) throw new ValidationError("a lesson that wasn't held can't close questions");
      if (doubtIds.length) {
        const scheduled = await db.select({ id: t.doubts.id }).from(t.doubts).where(and(eq(t.doubts.schoolId, S), inArray(t.doubts.id, doubtIds), eq(t.doubts.scheduledLessonId, id)));
        if (scheduled.length !== new Set(doubtIds).size) throw new ValidationError("only doubts scheduled for this lesson can be closed here");
      }
      await batch(db, [
        db.update(t.lessons).set({ status: r.status, topic: r.topic?.trim().slice(0, 200) ?? l.topic, notesDocumentId: r.notesDocumentId ?? l.notesDocumentId, answeredAt: now() })
          .where(and(eq(t.lessons.schoolId, S), eq(t.lessons.id, id))),
        audit("lesson.complete", "lesson", id, "ok", { status: r.status, notes: !!(r.notesDocumentId ?? l.notesDocumentId), doubts: doubtIds.length }),
      ]);
      for (const d of doubtIds) await self.transitionDoubt(d, { event: "resolve" });
      return (await lessonViews([(await getLessonRow(id, "lesson.complete"))]))[0]!;
    },
    async attachNotes(id: string, file: { bytes: ArrayBuffer }): Promise<T.Lesson> {
      const l = await getLessonRow(id, "notes.share");
      await guard("notes.share", { classId: l.classId }, ["lesson", id]);
      const doc = await storeDocument(file.bytes, "notes", l.classId);
      await batch(db, [db.update(t.lessons).set({ notesDocumentId: doc.id }).where(and(eq(t.lessons.schoolId, S), eq(t.lessons.id, id))), audit("notes.share", "lesson", id, "ok", { documentId: doc.id })]);
      return (await lessonViews([(await getLessonRow(id, "notes.share"))]))[0]!;
    },
    async listLessons(q: { classId: string; from?: string; to?: string }): Promise<T.Lesson[]> {
      await getClass(q.classId, "progress.view");
      await guard("progress.view", { classId: q.classId }, ["class", q.classId]);
      const rows = await db.select().from(t.lessons).where(and(eq(t.lessons.schoolId, S), eq(t.lessons.classId, q.classId),
        q.from ? gte(t.lessons.date, checkDate(q.from)) : undefined, q.to ? lte(t.lessons.date, checkDate(q.to)) : undefined)).orderBy(desc(t.lessons.date)).limit(500);
      return lessonViews(rows);
    },
    async classNotes(classId: string): Promise<T.ClassNote[]> {
      await getClass(classId, "notes.view");
      await guard("notes.view", { classId }, ["class", classId]);
      const rows = await db.select({ l: t.lessons, d: t.documents, subject: t.timetableSlots.subject }).from(t.lessons)
        .innerJoin(t.documents, eq(t.documents.id, t.lessons.notesDocumentId)).leftJoin(t.timetableSlots, eq(t.timetableSlots.id, t.lessons.slotId))
        .where(and(eq(t.lessons.schoolId, S), eq(t.lessons.classId, classId), eq(t.documents.schoolId, S))).orderBy(desc(t.lessons.date)).limit(500);
      return rows.map(({ l, d, subject }) => ({ lessonId: l.id, date: l.date, subject, topic: l.topic, documentId: d.id, fileKey: d.fileKey, mime: d.mime }));
    },

    // ===== doubts =====
    // Students raise doubts (web or chat). On an assignment, their work item is blocked on the doubt in the same batch.
    async createDoubt(r: T.CreateDoubtReq, source: "web" | "chat" = "web"): Promise<T.DoubtDetail> {
      await guard("doubt.create", { studentId: actor.studentId });
      const st = await getStudent(actor.studentId!, "doubt.create");
      if (!r.body?.trim()) throw new ValidationError("body required");
      const d = { id: uid(), schoolId: S, classId: st.classId, studentId: st.id, assignmentId: r.assignmentId ?? null, questionRef: r.questionRef?.slice(0, 120) ?? null,
        chapterRef: r.chapterRef?.slice(0, 120) ?? null, documentId: r.documentId ?? null, state: "open" as const, createdAt: now(), updatedAt: now() };
      const m = { id: uid(), schoolId: S, doubtId: d.id, authorId: actor.userId, body: r.body.slice(0, 4000), fileKey: null, internal: false, createdAt: now() };
      const created = auditRow("doubt.create", "doubt", d.id, "ok", { source, assignment: !!r.assignmentId });
      let w: Awaited<ReturnType<typeof getWork>> | undefined;
      if (r.assignmentId) {
        const wi = await db.query.workItems.findFirst({ where: and(eq(t.workItems.schoolId, S), eq(t.workItems.assignmentId, r.assignmentId), eq(t.workItems.studentId, st.id)) });
        if (!wi) throw new ValidationError("no work item for this assignment");
        w = await getWork(wi.id, "doubt.create");
        if (w.assignmentState !== "published") throw new ConflictError(`assignment is ${w.assignmentState}`);
      }
      if (w && WORK[w.w.state].stuck) {
        await moveWork(w, "stuck", "work.report", { blockedDoubtId: d.id }, (x) => [insertIfChanged(x, t.doubts, d), insertIfChanged(x, t.doubtMessages, m), insertIfChanged(x, t.auditEvents, created)]);
      } else {
        await batch(db, [db.insert(t.doubts).values(d), db.insert(t.doubtMessages).values(m), db.insert(t.auditEvents).values(created)]);
      }
      live({ type: "doubt.changed", doubtId: d.id, classId: d.classId, studentId: d.studentId, state: "open" });
      return self.getDoubt(d.id);
    },
    async listDoubts(q: { classId?: string; assignmentId?: string; state?: T.DoubtState; groupId?: string }): Promise<T.Doubt[]> {
      let cond: SQL | undefined;
      if (q.classId) { await getClass(q.classId, "doubt.view"); await guard("doubt.view", { classId: q.classId }, ["class", q.classId]); cond = eq(t.doubts.classId, q.classId); }
      else if (actor.role === "admin") await guard("doubt.view", {});
      else if (actor.role === "teacher" || actor.role === "coordinator") { if (!actor.classIds?.length) return []; cond = inArray(t.doubts.classId, actor.classIds); }
      else if (actor.role === "student") { await guard("doubt.view", { studentId: actor.studentId }); cond = eq(t.doubts.studentId, actor.studentId!); }
      else await guard("doubt.view", {});
      const rows = await db.select().from(t.doubts).where(and(eq(t.doubts.schoolId, S), cond, q.assignmentId ? eq(t.doubts.assignmentId, q.assignmentId) : undefined,
        q.state ? eq(t.doubts.state, q.state) : undefined, q.groupId ? eq(t.doubts.groupId, q.groupId) : undefined)).orderBy(desc(t.doubts.updatedAt)).limit(500);
      return doubtViews(rows);
    },
    async getDoubt(id: string): Promise<T.DoubtDetail> {
      const d = await getDoubtRow(id, "doubt.view");
      await guard("doubt.view", { classId: d.classId, studentId: d.studentId }, ["doubt", id]);
      const hideInternal = actor.role === "student";
      const msgs = await db.select({ m: t.doubtMessages, role: t.users.role }).from(t.doubtMessages).leftJoin(t.users, and(eq(t.users.id, t.doubtMessages.authorId), eq(t.users.schoolId, S)))
        .where(and(eq(t.doubtMessages.schoolId, S), eq(t.doubtMessages.doubtId, id), hideInternal ? eq(t.doubtMessages.internal, false) : undefined)).orderBy(asc(t.doubtMessages.createdAt));
      return { ...(await doubtViews([d]))[0]!, messages: msgs.map(({ m, role }) => ({ id: m.id, authorId: m.authorId, authorRole: role ?? null, body: m.body, fileKey: m.fileKey, internal: m.internal, at: m.createdAt.toISOString() })) };
    },
    async replyDoubt(id: string, r: T.DoubtReplyReq): Promise<T.DoubtDetail> {
      const d = await getDoubtRow(id, "doubt.respond");
      if (!r.body?.trim()) throw new ValidationError("body required");
      const asStudent = isOwner(d);
      if (asStudent) await guard("doubt.create", { studentId: d.studentId }, ["doubt", id]);
      else await guard("doubt.respond", { classId: d.classId }, ["doubt", id]);
      const internal = !asStudent && !!r.internal;
      const m = { id: uid(), schoolId: S, doubtId: id, authorId: actor.userId, body: r.body.slice(0, 4000), fileKey: null, internal, createdAt: now() };
      const step: DoubtStep | null = asStudent ? (d.state === "answered" ? "reopen" : null) : (!internal && d.state !== "answered" && d.state !== "resolved" ? "answer" : null);
      if (step) await moveDoubt(d, step, asStudent ? "doubt.create" : "doubt.respond", {}, [insertIfChanged(db, t.doubtMessages, m)]);
      else {
        await batch(db, [db.insert(t.doubtMessages).values(m), db.update(t.doubts).set({ updatedAt: now() }).where(and(eq(t.doubts.schoolId, S), eq(t.doubts.id, id))),
          audit(asStudent ? "doubt.create" : "doubt.respond", "doubt", id, "ok", { event: "message", internal })]);
        live({ type: "doubt.changed", doubtId: id, classId: d.classId, studentId: d.studentId, state: d.state });
      }
      return self.getDoubt(id);
    },
    async transitionDoubt(id: string, r: T.DoubtTransitionReq): Promise<T.DoubtDetail> {
      const d = await getDoubtRow(id, "doubt.respond");
      const owner = isOwner(d);
      if (r.event === "reopen" || (r.event === "resolve" && owner)) {
        if (!owner) { await audit("doubt.respond", "doubt", id, "denied", { reason: "not_self", event: r.event }); throw new ForbiddenError("not_self"); }
        await guard("doubt.create", { studentId: d.studentId }, ["doubt", id]);
      } else await guard(r.event === "schedule" ? "doubt.schedule" : "doubt.respond", { classId: d.classId }, ["doubt", id]);
      const set: Partial<typeof t.doubts.$inferInsert> = {};
      if (r.event === "schedule") {
        if (!r.scheduledFor && !r.lessonId) throw new ValidationError("scheduledFor or lessonId required");
        set.scheduledFor = r.scheduledFor ? checkDate(r.scheduledFor) : null;
        if (r.lessonId && (await getLessonRow(r.lessonId, "doubt.schedule")).classId !== d.classId) throw new ValidationError("lesson is in another class");
        set.scheduledLessonId = r.lessonId ?? null;
      }
      const action: Action = owner ? "doubt.create" : r.event === "schedule" ? "doubt.schedule" : "doubt.respond";
      // Resolving frees the work item this doubt blocked; the update only applies if the doubt really is resolved.
      const then = r.event === "resolve" ? [
        db.update(t.workItems).set({ state: "in_progress", blockedDoubtId: null, lastActivityAt: now() })
          .where(and(eq(t.workItems.schoolId, S), eq(t.workItems.blockedDoubtId, id), eq(t.workItems.state, "blocked"), sql`exists (select 1 from doubts where id = ${id} and state = 'resolved')`)),
      ] : [];
      await moveDoubt(d, r.event, action, set, then);
      if (r.event === "resolve") {
        const wi = await db.query.workItems.findFirst({ where: and(eq(t.workItems.schoolId, S), eq(t.workItems.assignmentId, d.assignmentId ?? "-"), eq(t.workItems.studentId, d.studentId)) });
        if (wi?.state === "in_progress") live({ type: "work.changed", workItemId: wi.id, assignmentId: wi.assignmentId, classId: d.classId, state: "in_progress" });
      }
      return self.getDoubt(id);
    },
    /** Vector hits re-checked in D1: same school and class, and the first student message as the citation. */
    async similarFrom(classId: string, hits: { doubtId: string }[]): Promise<T.SimilarDoubt[]> {
      if (!hits.length) return [];
      const ids = hits.map((h) => h.doubtId);
      const rows = await db.select({ d: t.doubts, title: t.assignments.title }).from(t.doubts).leftJoin(t.assignments, eq(t.assignments.id, t.doubts.assignmentId))
        .where(and(eq(t.doubts.schoolId, S), eq(t.doubts.classId, classId), inArray(t.doubts.id, ids)));
      const first = await db.select({ doubtId: t.doubtMessages.doubtId, body: t.doubtMessages.body }).from(t.doubtMessages)
        .where(and(eq(t.doubtMessages.schoolId, S), inArray(t.doubtMessages.doubtId, ids), eq(t.doubtMessages.internal, false))).orderBy(asc(t.doubtMessages.createdAt));
      return ids.flatMap((id) => {
        const r = rows.find((x) => x.d.id === id);
        const q = first.find((m) => m.doubtId === id);
        return r && q ? [{ id, question: q.body, questionRef: r.d.questionRef, assignmentTitle: r.title, state: r.d.state, createdAt: r.d.createdAt.toISOString() }] : [];
      });
    },
    async groupDoubts(r: T.DoubtGroupReq): Promise<{ id: string }> {
      if (!r.doubtIds.length) throw new ValidationError("doubtIds required");
      const rows = await db.select().from(t.doubts).where(and(eq(t.doubts.schoolId, S), inArray(t.doubts.id, r.doubtIds)));
      if (rows.length !== new Set(r.doubtIds).size) { await audit("doubt.group", "doubt", null, "denied", { reason: "not_found" }); throw new NotFoundError("doubt"); }
      const classes = new Set(rows.map((d) => d.classId));
      if (classes.size !== 1) throw new ValidationError("doubts must be from one class");
      const classId = rows[0]!.classId;
      await guard("doubt.group", { classId }, ["class", classId]);
      const g = { id: uid(), schoolId: S, classId, assignmentId: r.assignmentId ?? null, title: r.title.trim().slice(0, 120), createdAt: now() };
      await batch(db, [db.insert(t.doubtGroups).values(g), db.update(t.doubts).set({ groupId: g.id, updatedAt: now() }).where(and(eq(t.doubts.schoolId, S), inArray(t.doubts.id, r.doubtIds))),
        audit("doubt.group", "doubt_group", g.id, "ok", { doubts: rows.length })]);
      return { id: g.id };
    },

    // ===== attendance =====
    async markStudents(r: T.MarkStudentsReq, source: "web" | "chat" | "import" = "web"): Promise<T.MarkRes> {
      checkDate(r.date);
      await getClass(r.classId, "attendance.student.mark");
      await guard("attendance.student.mark", { classId: r.classId }, ["class", r.classId]);
      const roster = await db.select({ id: t.students.id }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, r.classId)));
      const inClass = new Set(roster.map((x) => x.id));
      const ex = new Map((r.exceptions ?? []).map((e) => [e.studentId, e]));
      for (const id of ex.keys()) if (!inClass.has(id)) throw new ValidationError("student is not in this class", { studentId: id });
      if (r.only) {
        // A correction says why: the earlier mark stays in the history beside its reason.
        const cur = await currentFor("student", r.date, [...ex.keys()]);
        for (const e of ex.values()) if (cur.get(e.studentId) && cur.get(e.studentId)!.status !== e.status && !e.note?.trim()) throw new ValidationError("Give a reason for changing a mark that was already saved.", { studentId: e.studentId });
      }
      const res = await writeMarks("student", r.date, source, (r.only ? roster.filter((x) => ex.has(x.id)) : roster).map((x) => ({ subjectId: x.id, classId: r.classId, status: ex.get(x.id)?.status ?? r.status ?? "present", note: ex.get(x.id)?.note ?? null })),
        { action: "attendance.student.mark", kind: "class", id: r.classId });
      return { ...res, coverOpened: 0, correlationId: ctx.correlationId };
    },
    async markTeachers(r: T.MarkTeachersReq, source: "web" | "chat" | "import" = "web"): Promise<T.MarkRes> {
      checkDate(r.date);
      for (const e of r.entries) {
        await getTeacher(e.teacherId, "attendance.teacher.mark");
        await guard("attendance.teacher.mark", { teacherId: e.teacherId }, ["teacher", e.teacherId]);
      }
      const before = await currentFor("teacher", r.date, r.entries.map((e) => e.teacherId));
      const res = await writeMarks("teacher", r.date, source, r.entries.map((e) => ({ subjectId: e.teacherId, classId: null, status: e.status, note: e.note ?? null })),
        { action: "attendance.teacher.mark", kind: "school", id: S });
      let coverOpened = 0;
      for (const e of r.entries) {
        const away = e.status === "absent" || e.status === "leave";
        const wasAway = ["absent", "leave"].includes(before.get(e.teacherId)?.status ?? "");
        if (away) coverOpened += await openCover(e.teacherId, r.date);
        else if (wasAway) await cancelCover(e.teacherId, r.date); // a corrected absence takes its open cover back
      }
      return { ...res, coverOpened, correlationId: ctx.correlationId };
    },
    async listAttendance(q: AttendanceQuery): Promise<T.AttendanceRecord[]> {
      const where = await attendanceScope(q);
      if (!where) return [];
      const name = q.kind === "student" ? t.students.name : t.users.name;
      const rows = await db.select({ a: t.attendance, name }).from(t.attendance)
        .leftJoin(q.kind === "student" ? t.students : t.users, eq(q.kind === "student" ? t.students.id : t.users.id, t.attendance.subjectId))
        .where(and(where, q.status ? eq(t.attendance.status, q.status) : undefined)).orderBy(desc(t.attendance.date), asc(name)).limit(2000);
      return rows.map(({ a, name }) => ({ id: a.id, subjectKind: a.subjectKind, subjectId: a.subjectId, subjectName: name ?? "", classId: a.classId, date: a.date, status: a.status,
        note: a.note, markedBy: a.markedBy, source: a.source, at: a.createdAt.toISOString(), supersedesId: a.supersedesId }));
    },
    async attendanceSummary(q: AttendanceQuery): Promise<T.AttendanceSummary[]> {
      const where = await attendanceScope(q);
      if (!where) return [];
      const n = (s: string) => sql<number>`sum(case when ${t.attendance.status} = ${s} then 1 else 0 end)`;
      const rows = await db.select({ subjectId: t.attendance.subjectId, classId: sql<string | null>`max(${t.attendance.classId})`, days: sql<number>`count(*)`,
        present: n("present"), late: n("late"), absent: n("absent"), leave: n("leave") }).from(t.attendance).where(where).groupBy(t.attendance.subjectId);
      const names = await subjectNames(q.kind, rows.map((x) => x.subjectId));
      return rows.map((x) => {
        const [days, present, late, absent, leave] = [x.days, x.present, x.late, x.absent, x.leave].map(Number) as [number, number, number, number, number];
        return { subjectKind: q.kind, subjectId: x.subjectId, subjectName: names.get(x.subjectId) ?? "", classId: x.classId, days, present, late, absent, leave,
          percent: days ? Math.round(((present + late) / days) * 1000) / 10 : null };
      }).sort((a, b) => a.subjectName.localeCompare(b.subjectName));
    },
    async attendanceConcerns(q: { kind: "student" | "teacher"; classId?: string; date?: string }): Promise<T.AttendanceConcern[]> {
      const s = await school();
      const p = await db.query.policies.findFirst({ where: eq(t.policies.schoolId, S), orderBy: desc(t.policies.version) });
      const [minPct, windowDays, streakAt] = [p?.attendanceMinPercent ?? 75, p?.attendanceWindowDays ?? 30, p?.attendanceAbsentStreak ?? 3];
      const to = q.date ? checkDate(q.date) : localParts(now(), s.timezone).date;
      const from = new Date(Date.parse(`${to}T00:00:00Z`) - (windowDays - 1) * 86_400_000).toISOString().slice(0, 10);
      const sums = await self.attendanceSummary({ kind: q.kind, classId: q.classId, from, to });
      const rows = await self.listAttendance({ kind: q.kind, classId: q.classId, from, to });
      return sums.flatMap((x) => {
        let streak = 0;
        for (const r of rows.filter((r) => r.subjectId === x.subjectId)) { if (r.status !== "absent") break; streak++; } // rows are newest day first
        const reasons = [...(x.percent !== null && x.percent < minPct ? ["low_percent" as const] : []), ...(streak >= streakAt ? ["absent_streak" as const] : [])];
        return reasons.length ? [{ subjectKind: x.subjectKind, subjectId: x.subjectId, subjectName: x.subjectName, classId: x.classId, reasons, percent: x.percent, streak }] : [];
      });
    },

    // ===== cover desk =====
    async requestLeave(r: T.LeaveReq): Promise<T.CoverRequest[]> {
      checkDate(r.date);
      if (!r.teacherId && actor.role !== "teacher") throw new ValidationError("teacherId required");
      const teacherId = r.teacherId ?? actor.userId;
      if (teacherId === actor.userId && actor.role === "teacher") await guard("cover.request", {});
      else { await guard("cover.assign", {}); await getTeacher(teacherId, "cover.assign"); }
      // Leave is recorded as attendance, the one source the tracker reads; cover follows from it.
      await writeMarks("teacher", r.date, "web", [{ subjectId: teacherId, classId: null, status: "leave", note: null }], { action: "attendance.teacher.leave", kind: "teacher", id: teacherId });
      await openCover(teacherId, r.date);
      return (await self.listCover(r.date)).filter((c) => c.absentTeacherId === teacherId);
    },
    async listCover(date: string): Promise<T.CoverRequest[]> {
      await guard("tracker.view", {});
      const reqs = await db.select().from(t.coverRequests).where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.date, date)));
      if (!reqs.length) return [];
      const slots = await slotsFor();
      // A coordinator sees cover for their grades' classes only; candidates still come from the whole staff below.
      const mine = actor.role === "coordinator" ? new Set(actor.classIds ?? []) : null;
      const visible = (r: (typeof reqs)[number]) => { const cls = slots.find((x) => x.id === r.slotId)?.classId; return !mine || (!!cls && mine.has(cls)); };
      const teachers = await db.select({ id: t.users.id, name: t.users.name }).from(t.users).where(and(eq(t.users.schoolId, S), eq(t.users.role, "teacher")));
      const classNames = new Map((await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S))).map((x) => [x.id, x.name]));
      const roomNames = new Map((await db.select({ id: t.rooms.id, name: t.rooms.name }).from(t.rooms).where(eq(t.rooms.schoolId, S))).map((x) => [x.id, x.name]));
      const tcSubjects = await db.select({ id: t.teacherClasses.teacherId, s: t.teacherClasses.subject }).from(t.teacherClasses).where(eq(t.teacherClasses.schoolId, S));
      const subjects = (id: string) => [...new Set([...tcSubjects.filter((x) => x.id === id).map((x) => x.s), ...slots.filter((x) => x.teacherId === id).map((x) => x.subject)].filter((x): x is string => !!x))];
      const [mon, sun] = weekOf(date);
      const weekCovers = await db.select({ id: t.coverRequests.coverTeacherId, n: sql<number>`count(*)` }).from(t.coverRequests)
        .where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.state, "assigned"), gte(t.coverRequests.date, mon), lte(t.coverRequests.date, sun))).groupBy(t.coverRequests.coverTeacherId);
      const coversThisWeek = new Map(weekCovers.filter((x) => x.id).map((x) => [x.id!, Number(x.n)]));
      const absent = new Set(reqs.map((r) => r.absentTeacherId));
      const declines = await db.select({ id: t.auditEvents.resourceId, detail: t.auditEvents.detail }).from(t.auditEvents)
        .where(and(eq(t.auditEvents.schoolId, S), eq(t.auditEvents.action, "cover.decline"), eq(t.auditEvents.outcome, "ok"), inArray(t.auditEvents.resourceId, reqs.map((r) => r.id))));
      const declinedBy = (id: string) => [...new Set(declines.filter((d) => d.id === id).map((d) => (d.detail as { teacherId?: string } | null)?.teacherId).filter((x): x is string => !!x))];
      const bOf = await roomBuildings();
      const wd = weekdayOf(date);
      const overlaps = (a: Slot, b: Slot) => a.start < b.end && b.start < a.end;
      return reqs.filter(visible).flatMap((r) => {
        const slot = slots.find((s) => s.id === r.slotId);
        if (!slot) return [];
        const busy = new Set<string>([...absent, ...declinedBy(r.id)]);
        for (const s of slots) if (s.weekday === wd && overlaps(s, slot)) busy.add(s.teacherId);
        for (const o of reqs) { const os = slots.find((s) => s.id === o.slotId); if (o.id !== r.id && o.coverTeacherId && os && overlaps(os, slot)) busy.add(o.coverTeacherId); }
        const candidates = r.state === "assigned" ? [] : rankCover({
          slot, teachers: teachers.map((x) => ({ ...x, subjects: subjects(x.id) })), busy,
          buildingNear: (id) => buildingNear(slots.filter((s) => s.teacherId === id), wd, slot.start, bOf), slotBuilding: bOf(slot.roomId), coversThisWeek,
        });
        const { schoolId: _, ...sl } = slot;
        const explanation = r.state === "assigned" ? "" : coverTemplate(coverFacts({
          absentTeacher: teachers.find((x) => x.id === r.absentTeacherId)?.name ?? "",
          slot: { start: slot.start, end: slot.end, subject: slot.subject, className: slot.classId ? classNames.get(slot.classId) : null, roomName: roomNames.get(slot.roomId) },
          candidates,
        }));
        return [{ id: r.id, absentTeacherId: r.absentTeacherId, slot: sl, date: r.date, coverTeacherId: r.coverTeacherId, state: r.state,
          acceptedAt: r.acceptedAt?.toISOString() ?? null, declinedBy: declinedBy(r.id), candidates, explanation }];
      }).sort((a, b) => a.slot.start.localeCompare(b.slot.start));
    },
    async missingMarks(date: string): Promise<T.MissingMarks[]> {
      checkDate(date);
      if (actor.role !== "admin" && actor.role !== "coordinator" && actor.role !== "teacher") await guard("attendance.student.view", {});
      const scope = actor.role === "admin" ? undefined : inArray(t.classes.id, actor.classIds?.length ? actor.classIds : ["-"]);
      const classes = await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(and(eq(t.classes.schoolId, S), scope)).orderBy(asc(t.classes.name));
      if (!classes.length) return [];
      const ids = classes.map((c) => c.id);
      const roster = await db.select({ c: t.students.classId, n: sql<number>`count(*)` }).from(t.students).where(and(eq(t.students.schoolId, S), inArray(t.students.classId, ids))).groupBy(t.students.classId);
      const marked = await db.select({ c: t.attendance.classId, n: sql<number>`count(DISTINCT ${t.attendance.subjectId})` }).from(t.attendance)
        .where(and(eq(t.attendance.schoolId, S), eq(t.attendance.subjectKind, "student"), eq(t.attendance.date, date), inArray(t.attendance.classId, ids))).groupBy(t.attendance.classId);
      return classes.map((c) => ({ classId: c.id, className: c.name, students: Number(roster.find((r) => r.c === c.id)?.n ?? 0), marked: Number(marked.find((m) => m.c === c.id)?.n ?? 0) }))
        .filter((c) => c.students > c.marked);
    },
    async changeRoom(r: T.RoomChangeReq): Promise<T.RoomChange> {
      checkDate(r.date);
      const slot = await found(await db.query.timetableSlots.findFirst({ where: and(eq(t.timetableSlots.schoolId, S), eq(t.timetableSlots.id, r.slotId)) }), "slot", r.slotId, "cover.assign");
      await guard("cover.assign", { classId: slot.classId ?? undefined }, ["slot", slot.id]);
      if (slot.weekday !== weekdayOf(r.date)) throw new ValidationError("That lesson isn't on this date.");
      const room = await found(await db.query.rooms.findFirst({ where: and(eq(t.rooms.schoolId, S), eq(t.rooms.id, r.roomId)) }), "room", r.roomId, "cover.assign");
      // The room must be free then: no lesson usually there (unless moved away that day) and nothing else moved in.
      const day = (await slotsFor()).filter((x) => x.weekday === slot.weekday && x.id !== slot.id && x.start < slot.end && slot.start < x.end);
      const changes = await db.select().from(t.roomChanges).where(and(eq(t.roomChanges.schoolId, S), eq(t.roomChanges.date, r.date)));
      const moves = new Map(changes.map((m) => [m.slotId, m.roomId]));
      if (day.some((x) => (moves.get(x.id) ?? x.roomId) === room.id)) throw new ConflictError(`${room.name} is in use then. Choose another room.`);
      // Saving the same room again changes nothing, so nobody is told twice (the chat message is keyed on createdAt).
      const same = changes.find((m) => m.slotId === slot.id && m.roomId === room.id);
      if (same) return { slotId: slot.id, date: r.date, roomId: room.id, roomName: room.name, createdAt: same.createdAt.toISOString() };
      const at = now();
      await batch(db, [
        db.insert(t.roomChanges).values({ id: uid(), schoolId: S, slotId: slot.id, date: r.date, roomId: room.id, createdBy: actor.userId, createdAt: at })
          .onConflictDoUpdate({ target: [t.roomChanges.slotId, t.roomChanges.date], set: { roomId: room.id, createdBy: actor.userId, createdAt: at } }),
        audit("room.change", "slot", slot.id, "ok", { date: r.date, roomId: room.id }),
      ]);
      return { slotId: slot.id, date: r.date, roomId: room.id, roomName: room.name, createdAt: at.toISOString() };
    },
    async myDay(date: string): Promise<T.DayChanges> {
      checkDate(date);
      if (actor.role === "student") return studentDay(date);
      if (actor.role !== "teacher" && actor.role !== "coordinator" && actor.role !== "admin") await guard("cover.request", {});
      const me = actor.userId, wd = weekdayOf(date);
      const slots = await slotsFor();
      const covers = await db.select().from(t.coverRequests).where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.date, date),
        inArray(t.coverRequests.state, ["open", "proposed", "assigned"]), or(eq(t.coverRequests.absentTeacherId, me), eq(t.coverRequests.coverTeacherId, me))));
      const mySlots = new Set([...slots.filter((x) => x.teacherId === me && x.weekday === wd).map((x) => x.id), ...covers.map((c) => c.slotId)]);
      const moves = (await db.select().from(t.roomChanges).where(and(eq(t.roomChanges.schoolId, S), eq(t.roomChanges.date, date)))).filter((m) => mySlots.has(m.slotId));
      const names = new Map((await db.select({ id: t.users.id, name: t.users.name }).from(t.users).where(eq(t.users.schoolId, S))).map((u) => [u.id, u.name]));
      const classNames = new Map((await db.select({ id: t.classes.id, name: t.classes.name }).from(t.classes).where(eq(t.classes.schoolId, S))).map((c) => [c.id, c.name]));
      const roomNames = new Map((await db.select({ id: t.rooms.id, name: t.rooms.name }).from(t.rooms).where(eq(t.rooms.schoolId, S))).map((x) => [x.id, x.name]));
      // When each change was published: its audit row (cover.assign / cover.request / room.change).
      const when = async (action: string, kind: string, id: string) => (await db.select({ at: t.auditEvents.at }).from(t.auditEvents)
        .where(and(eq(t.auditEvents.schoolId, S), eq(t.auditEvents.action, action), eq(t.auditEvents.resourceKind, kind), eq(t.auditEvents.resourceId, id), eq(t.auditEvents.outcome, "ok")))
        .orderBy(desc(t.auditEvents.at)).limit(1))[0]?.at.toISOString() ?? null;
      const base = (slotId: string) => { const x = slots.find((s) => s.id === slotId)!; const moved = moves.find((m) => m.slotId === slotId);
        return { slotId, start: x.start, end: x.end, className: x.classId ? classNames.get(x.classId) ?? null : null, subject: x.subject, roomName: roomNames.get(moved?.roomId ?? x.roomId) ?? null }; };
      const changes: T.DayChange[] = [];
      for (const c of covers) {
        if (!slots.some((s) => s.id === c.slotId)) continue;
        if (c.coverTeacherId === me && c.state === "assigned") changes.push({ ...base(c.slotId), kind: "covering", coverRequestId: c.id, accepted: !!c.acceptedAt, otherTeacher: names.get(c.absentTeacherId) ?? null, publishedAt: await when("cover.assign", "cover_request", c.id) });
        else if (c.absentTeacherId === me) changes.push({ ...base(c.slotId), kind: c.state === "assigned" ? "covered" : "not_covered", coverRequestId: null, accepted: null,
          otherTeacher: c.coverTeacherId ? names.get(c.coverTeacherId) ?? null : null, publishedAt: c.state === "assigned" ? await when("cover.assign", "cover_request", c.id) : await when("cover.request", "teacher", me) });
      }
      for (const m of moves) if (!changes.some((c) => c.slotId === m.slotId && c.kind === "not_covered")) changes.push({ ...base(m.slotId), kind: "room", coverRequestId: null, accepted: null, otherTeacher: null, publishedAt: m.createdAt.toISOString() });
      const weekAgo = new Date(Date.parse(`${date}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
      const notes = await db.select({ n: sql<number>`count(*)` }).from(t.lessons).where(and(eq(t.lessons.schoolId, S), eq(t.lessons.teacherId, me),
        inArray(t.lessons.status, ["completed", "partial"]), isNull(t.lessons.notesDocumentId), gte(t.lessons.date, weekAgo), lte(t.lessons.date, date)));
      return { date, changes: changes.sort((a, b) => a.start.localeCompare(b.start)), notesToShare: Number(notes[0]?.n ?? 0) };
    },
    // ===== data & privacy (#89) =====
    async privacyOverview(): Promise<T.PrivacyOverview> {
      await guard("school.configure", {});
      const holds = await activeHolds();
      const due = await dueCounts();
      const jobs = await db.select().from(t.dataJobs).where(eq(t.dataJobs.schoolId, S)).orderBy(desc(t.dataJobs.createdAt)).limit(20);
      return {
        categories: RETENTION.map((r) => ({ ...r, due: r.action === "keep" ? null : due[r.key] ?? 0, held: holds.some((h) => h.category === r.key) })),
        holds: holds.map((h) => ({ id: h.id, category: h.category, reason: h.reason, createdAt: h.createdAt.toISOString() })),
        jobs: jobs.map(jobView),
      };
    },
    async holdRetention(category: string, reason: string): Promise<T.RetentionHold> {
      await guard("school.configure", {});
      if (!(CLEANABLE as string[]).includes(category)) throw new ValidationError("Only categories that cleanup changes can be held.");
      const h = { id: uid(), schoolId: S, category, reason: reason.trim().slice(0, 200), createdBy: actor.userId, createdAt: now() };
      if (!h.reason) throw new ValidationError("Say why this is held.");
      await batch(db, [db.insert(t.retentionHolds).values(h), audit("privacy.hold", "retention", category, "ok", { holdId: h.id })]);
      return { id: h.id, category, reason: h.reason, createdAt: h.createdAt.toISOString() };
    },
    async releaseHold(id: string): Promise<void> {
      await guard("school.configure", {});
      const res = await batch(db, [
        db.update(t.retentionHolds).set({ releasedAt: now() }).where(and(eq(t.retentionHolds.schoolId, S), eq(t.retentionHolds.id, id), isNull(t.retentionHolds.releasedAt))),
        insertIfChanged(db, t.auditEvents, auditRow("privacy.release", "retention", id, "ok")),
      ]);
      if (!changed(res[0])) throw new NotFoundError("hold");
    },
    /** Dry run: what cleanup would change now, category by category. Nothing is changed until the job is run. */
    async previewCleanup(): Promise<T.DataJob> {
      await guard("school.configure", {});
      const held = new Set((await activeHolds()).map((h) => h.category));
      const due = await dueCounts();
      const plan = Object.fromEntries(CLEANABLE.map((k) => [k, held.has(k) ? { held: true } : { due: due[k] ?? 0, before: cutoff(k).toISOString() }]));
      return newJob("cleanup", {}, plan, PREVIEW_TTL_MS);
    },
    async previewExport(studentId: string): Promise<T.DataJob> {
      await guard("school.configure", {});
      const st = await getStudent(studentId, "school.configure");
      const n = async (q: SQL) => Number((await db.get<{ n: number }>(q))?.n ?? 0);
      const plan = {
        student: st.name,
        attendance: await n(sql`SELECT count(*) AS n FROM attendance WHERE school_id = ${S} AND subject_kind = 'student' AND subject_id = ${st.id}`),
        work: await n(sql`SELECT count(*) AS n FROM work_items WHERE school_id = ${S} AND student_id = ${st.id}`),
        submissions: await n(sql`SELECT count(*) AS n FROM submissions s JOIN work_items w ON w.id = s.work_item_id WHERE w.school_id = ${S} AND w.student_id = ${st.id}`),
        doubts: await n(sql`SELECT count(*) AS n FROM doubts WHERE school_id = ${S} AND student_id = ${st.id}`),
        excluded: "other students, staff-only notes, AI prompts and replies",
      };
      return newJob("export", { studentId: st.id }, plan, PREVIEW_TTL_MS);
    },
    async previewOffboard(userId: string): Promise<T.DataJob> {
      await guard("school.configure", {});
      const u = await db.query.users.findFirst({ where: and(eq(t.users.schoolId, S), eq(t.users.id, userId)) });
      if (!u) throw new NotFoundError("user");
      if (!["admin", "coordinator", "teacher"].includes(u.role)) throw new ValidationError("Offboarding is for staff. Move or remove a student from the class roster instead.");
      if (u.id === actor.userId) throw new ValidationError("You can't offboard yourself. Ask another admin.");
      if (u.role === "admin" && Number((await db.get<{ n: number }>(sql`SELECT count(*) AS n FROM users WHERE school_id = ${S} AND role = 'admin'`))?.n ?? 0) < 2) throw new ValidationError("This is the school's only admin. Make someone else an admin first.");
      const n = async (q: SQL) => Number((await db.get<{ n: number }>(q))?.n ?? 0);
      const plan = {
        name: u.name, role: u.role,
        ends: {
          sessions: await n(sql`SELECT count(*) AS n FROM auth_session WHERE userId = ${u.id}`),
          signIns: await n(sql`SELECT count(*) AS n FROM auth_account WHERE userId = ${u.id}`),
          chatLinks: await n(sql`SELECT count(*) AS n FROM channel_identities WHERE school_id = ${S} AND user_id = ${u.id}`),
          classes: await n(sql`SELECT count(*) AS n FROM teacher_classes WHERE school_id = ${S} AND teacher_id = ${u.id}`),
          grades: await n(sql`SELECT count(*) AS n FROM coordinator_scopes WHERE school_id = ${S} AND user_id = ${u.id}`),
          pendingInvites: await n(sql`SELECT count(*) AS n FROM invites WHERE school_id = ${S} AND created_by = ${u.id} AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ${now().getTime()}`),
        },
        kept: {
          assignments: await n(sql`SELECT count(*) AS n FROM assignments WHERE school_id = ${S} AND created_by = ${u.id}`),
          feedback: await n(sql`SELECT count(*) AS n FROM feedback WHERE school_id = ${S} AND teacher_id = ${u.id}`),
          attendanceMarked: await n(sql`SELECT count(*) AS n FROM attendance WHERE school_id = ${S} AND marked_by = ${u.id}`),
        },
      };
      return newJob("offboard", { userId: u.id }, plan, PREVIEW_TTL_MS);
    },
    /** The separate, authorised step. A finished job returns its receipt again; a stale preview must be redone. */
    async runDataJob(id: string): Promise<T.DataJob> {
      await guard("school.configure", {});
      const job = await db.query.dataJobs.findFirst({ where: and(eq(t.dataJobs.schoolId, S), eq(t.dataJobs.id, id)) });
      if (!job) throw new NotFoundError("data_job");
      if (job.state === "done") return jobView(job);
      if (job.state === "previewed" && job.expiresAt < now()) throw new ConflictError("This preview is out of date. Preview again to see what would change now.");
      const result: Record<string, unknown> = {};
      let failed = false, fileKey: string | null = job.fileKey, expiresAt = job.expiresAt;
      if (job.kind === "cleanup") {
        const held = new Set((await activeHolds()).map((h) => h.category));
        for (const k of CLEANABLE) {
          if (held.has(k)) { result[k] = { held: true }; continue; }
          // One category failing leaves the others done; running the job again picks up only what is still due.
          try { result[k] = { changed: await cleanCategory(k) }; } catch (e) { failed = true; result[k] = { error: e instanceof AppError ? e.code : "error" }; }
        }
      } else if (job.kind === "export") {
        const body = await exportStudent(String(job.scope.studentId));
        if (!ctx.files) throw new Error("R2 binding missing");
        fileKey = `${S}/exports/${job.id}.json`;
        await ctx.files.put(fileKey, JSON.stringify(body, null, 2), { httpMetadata: { contentType: "application/json" } });
        expiresAt = new Date(now().getTime() + EXPORT_TTL_MS);
        result.records = { attendance: body.attendance.length, work: body.work.length, doubts: body.doubts.length };
      } else {
        const uid_ = String(job.scope.userId);
        await batch(db, [
          db.delete(t.authSession).where(eq(t.authSession.userId, uid_)),
          db.delete(t.authAccount).where(eq(t.authAccount.userId, uid_)),
          db.delete(t.channelIdentities).where(and(eq(t.channelIdentities.schoolId, S), eq(t.channelIdentities.userId, uid_))),
          db.delete(t.teacherClasses).where(and(eq(t.teacherClasses.schoolId, S), eq(t.teacherClasses.teacherId, uid_))),
          db.delete(t.coordinatorScopes).where(and(eq(t.coordinatorScopes.schoolId, S), eq(t.coordinatorScopes.userId, uid_))),
          db.update(t.invites).set({ revokedAt: now() }).where(and(eq(t.invites.schoolId, S), eq(t.invites.createdBy, uid_), isNull(t.invites.usedAt), isNull(t.invites.revokedAt))),
        ]);
        await ctx.dropLive?.(uid_).catch(() => undefined);
        result.ended = job.plan.ends;
      }
      const state = failed ? "failed" as const : "done" as const;
      await batch(db, [
        db.update(t.dataJobs).set({ state, result, fileKey, expiresAt, runBy: actor.userId, ranAt: now() }).where(and(eq(t.dataJobs.schoolId, S), eq(t.dataJobs.id, id))),
        audit(`privacy.${job.kind}`, "data_job", id, failed ? "failed" : "ok", { kind: job.kind }),
      ]);
      return jobView((await db.query.dataJobs.findFirst({ where: eq(t.dataJobs.id, id) }))!);
    },
    async downloadExport(id: string): Promise<{ name: string; body: string }> {
      await guard("school.configure", {});
      const job = await db.query.dataJobs.findFirst({ where: and(eq(t.dataJobs.schoolId, S), eq(t.dataJobs.id, id), eq(t.dataJobs.kind, "export")) });
      if (!job || job.state !== "done") throw new NotFoundError("export");
      const obj = job.fileKey && job.expiresAt > now() ? await ctx.files?.get(job.fileKey) : null;
      if (!obj) throw new ConflictError("This download has expired. Run the export again.");
      await audit("privacy.download", "data_job", id, "ok");
      return { name: `student-export-${job.id.slice(0, 8)}.json`, body: await obj.text() };
    },
    async assignCover(id: string, coverTeacherId: string): Promise<T.CoverRequest> {
      const req = await found(await db.query.coverRequests.findFirst({ where: and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.id, id)) }), "cover_request", id, "cover.assign");
      const slotClass = (await db.query.timetableSlots.findFirst({ where: and(eq(t.timetableSlots.schoolId, S), eq(t.timetableSlots.id, req.slotId)) }))?.classId ?? undefined;
      await guard("cover.assign", { classId: slotClass }, ["cover_request", id]); // a coordinator covers only their grades' classes
      await getTeacher(coverTeacherId, "cover.assign");
      const current = (await self.listCover(req.date)).find((c) => c.id === id);
      if (!current) throw new NotFoundError("cover_request");
      if (current.state === "assigned") throw new ConflictError("already assigned");
      if (!current.candidates.some((c) => c.teacherId === coverTeacherId)) throw new ConflictError("teacher is not free for that slot");
      // Rechecked in the same statement: another coordinator may have just given this teacher an overlapping lesson.
      const slot = current.slot;
      const clash = sql`NOT EXISTS (SELECT 1 FROM ${t.coverRequests} c JOIN ${t.timetableSlots} s ON s.id = c.slot_id
        WHERE c.school_id = ${S} AND c.date = ${req.date} AND c.cover_teacher_id = ${coverTeacherId} AND c.state = 'assigned' AND s.start < ${slot.end} AND ${slot.start} < s.end)`;
      const res = await batch(db, [
        db.update(t.coverRequests).set({ coverTeacherId, state: "assigned", acceptedAt: null }).where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.id, id), inArray(t.coverRequests.state, ["open", "proposed"]), clash)),
        insertIfChanged(db, t.auditEvents, auditRow("cover.assign", "cover_request", id, "ok", { coverTeacherId })),
      ]);
      if (!changed(res[0])) throw new ConflictError("Someone changed this cover a moment ago. Refresh to see who is free now.");
      live({ type: "cover.changed", coverRequestId: id, state: "assigned" });
      return { ...current, coverTeacherId, state: "assigned", acceptedAt: null, candidates: [], explanation: "" };
    },
    async respondCover(id: string, r: T.CoverResponseReq): Promise<T.CoverRequest> {
      const req = await found(await db.query.coverRequests.findFirst({ where: and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.id, id)) }), "cover_request", id, "cover.request");
      if (req.coverTeacherId !== actor.userId) { await audit(r.accept ? "cover.accept" : "cover.decline", "cover_request", id, "denied", { reason: "not_your_cover" }); throw new ForbiddenError("not_your_cover"); }
      const mine = and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.id, id), eq(t.coverRequests.state, "assigned"), eq(t.coverRequests.coverTeacherId, actor.userId));
      const res = await batch(db, r.accept
        ? [db.update(t.coverRequests).set({ acceptedAt: now() }).where(and(mine, isNull(t.coverRequests.acceptedAt))),
          insertIfChanged(db, t.auditEvents, auditRow("cover.accept", "cover_request", id, "ok", { teacherId: actor.userId }))]
        : [db.update(t.coverRequests).set({ state: "open", coverTeacherId: null, acceptedAt: null }).where(mine),
          insertIfChanged(db, t.auditEvents, auditRow("cover.decline", "cover_request", id, "ok", { teacherId: actor.userId, reason: r.reason?.trim().slice(0, 200) || null }))]);
      // An accept that changed nothing is a repeat tap; anything else means the cover moved on.
      if (!changed(res[0]) && !(r.accept && req.state === "assigned" && req.acceptedAt)) throw new ConflictError("This cover changed. Refresh to see your day.");
      live({ type: "cover.changed", coverRequestId: id, state: r.accept ? "assigned" : "open" });
      const after = (await db.query.coverRequests.findFirst({ where: eq(t.coverRequests.id, id) }))!;
      const slot = (await slotsFor()).find((x) => x.id === after.slotId)!;
      const { schoolId: _s, ...sl } = slot;
      return { id, absentTeacherId: after.absentTeacherId, slot: sl, date: after.date, coverTeacherId: after.coverTeacherId, state: after.state,
        acceptedAt: after.acceptedAt?.toISOString() ?? null, declinedBy: r.accept ? [] : [actor.userId], candidates: [], explanation: "" };
    },
  };

  /** A student's day: cover and room moves for their own class's periods only. Who is away is never named. */
  async function studentDay(date: string): Promise<T.DayChanges> {
    const st = actor.studentId ? await db.query.students.findFirst({ where: and(eq(t.students.schoolId, S), eq(t.students.id, actor.studentId)) }) : undefined;
    if (!st) return { date, changes: [], notesToShare: 0 };
    const wd = weekdayOf(date);
    const slots = (await slotsFor()).filter((x) => x.classId === st.classId && x.weekday === wd);
    if (!slots.length) return { date, changes: [], notesToShare: 0 };
    const ids = slots.map((x) => x.id);
    const covers = await db.select().from(t.coverRequests).where(and(eq(t.coverRequests.schoolId, S), eq(t.coverRequests.date, date), inArray(t.coverRequests.slotId, ids), inArray(t.coverRequests.state, ["open", "proposed", "assigned"])));
    const moves = await db.select().from(t.roomChanges).where(and(eq(t.roomChanges.schoolId, S), eq(t.roomChanges.date, date), inArray(t.roomChanges.slotId, ids)));
    const userIds = covers.map((c) => c.coverTeacherId).filter((x): x is string => !!x);
    const names = new Map(userIds.length ? (await db.select({ id: t.users.id, name: t.users.name }).from(t.users).where(and(eq(t.users.schoolId, S), inArray(t.users.id, userIds)))).map((u) => [u.id, u.name]) : []);
    const roomIds = [...new Set([...slots.map((x) => x.roomId), ...moves.map((m) => m.roomId)].filter(Boolean) as string[])];
    const rooms = new Map(roomIds.length ? (await db.select({ id: t.rooms.id, name: t.rooms.name }).from(t.rooms).where(and(eq(t.rooms.schoolId, S), inArray(t.rooms.id, roomIds)))).map((r) => [r.id, r.name]) : []);
    const when = async (id: string) => (await db.select({ at: t.auditEvents.at }).from(t.auditEvents)
      .where(and(eq(t.auditEvents.schoolId, S), eq(t.auditEvents.action, "cover.assign"), eq(t.auditEvents.resourceKind, "cover_request"), eq(t.auditEvents.resourceId, id), eq(t.auditEvents.outcome, "ok")))
      .orderBy(desc(t.auditEvents.at)).limit(1))[0]?.at.toISOString() ?? null;
    const changes: T.DayChange[] = [];
    for (const x of slots) {
      const moved = moves.find((m) => m.slotId === x.id), c = covers.find((y) => y.slotId === x.id);
      const base = { slotId: x.id, start: x.start, end: x.end, className: null, subject: x.subject, roomName: rooms.get(moved?.roomId ?? x.roomId) ?? null, coverRequestId: null, accepted: null };
      if (c) changes.push({ ...base, kind: c.state === "assigned" ? "covered" : "not_covered", otherTeacher: c.state === "assigned" && c.coverTeacherId ? names.get(c.coverTeacherId) ?? null : null, publishedAt: c.state === "assigned" ? await when(c.id) : null });
      else if (moved) changes.push({ ...base, kind: "room", otherTeacher: null, publishedAt: moved.createdAt.toISOString() });
    }
    return { date, changes: changes.sort((a, b) => a.start.localeCompare(b.start)), notesToShare: 0 };
  }

  async function checkTarget(classId: string, tg: T.Target) {
    if (tg.kind === "class" && tg.id !== classId) throw new ValidationError("class target must be the assignment's class");
    if (tg.kind === "student" && (await getStudent(tg.id, "assignment.create")).classId !== classId) throw new ValidationError("student is in another class");
    if (tg.kind === "group") {
      const g = await found(await db.query.studentGroups.findFirst({ where: and(eq(t.studentGroups.schoolId, S), eq(t.studentGroups.id, tg.id)) }), "group", tg.id, "assignment.create");
      if (g.classId !== classId) throw new ValidationError("group is in another class");
    }
  }
  /** Students the assignment announcement can DM: any linked chat account for their user. */
  async function chatReachable(studentIds: string[]): Promise<Set<string>> {
    if (!studentIds.length) return new Set();
    const rows = await db.selectDistinct({ id: t.students.id }).from(t.students)
      .innerJoin(t.channelIdentities, and(eq(t.channelIdentities.userId, t.students.userId), eq(t.channelIdentities.schoolId, S)))
      .where(and(eq(t.students.schoolId, S), inArray(t.students.id, studentIds)));
    return new Set(rows.map((r) => r.id));
  }
  /** Unique students an audience reaches now, with a hash the teacher's preview is checked against. */
  async function audience(classId: string, targets: T.Target[]) {
    for (const tg of targets) await checkTarget(classId, tg);
    const ids = new Set<string>();
    for (const tg of targets) {
      if (tg.kind === "student") ids.add(tg.id);
      if (tg.kind === "class") (await db.select({ id: t.students.id }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, classId)))).forEach((r) => ids.add(r.id));
      if (tg.kind === "group") (await db.select({ id: t.studentGroupMembers.studentId }).from(t.studentGroupMembers).innerJoin(t.students, eq(t.students.id, t.studentGroupMembers.studentId))
        .where(and(eq(t.studentGroupMembers.groupId, tg.id), eq(t.students.schoolId, S), eq(t.students.classId, classId)))).forEach((r) => ids.add(r.id));
    }
    const studentIds = [...ids].sort();
    if (!studentIds.length) throw new ValidationError("no students in this audience");
    const linked = (await chatReachable(studentIds)).size;
    return { studentIds, recipients: studentIds.length, chat: linked, webOnly: studentIds.length - linked, audienceHash: await sha256Hex(`${classId}|${studentIds.join(",")}`) };
  }
  async function targetStudents(assignmentId: string, classId: string) {
    const targets = await db.select().from(t.assignmentTargets).where(eq(t.assignmentTargets.assignmentId, assignmentId));
    const ids = new Set<string>();
    // Group rows are skipped: their members were snapshotted as student rows when the assignment was created.
    for (const tg of targets) {
      if (tg.kind === "student") ids.add(tg.targetId);
      if (tg.kind === "class") (await db.select({ id: t.students.id }).from(t.students).where(and(eq(t.students.schoolId, S), eq(t.students.classId, classId)))).forEach((r) => ids.add(r.id));
    }
    return [...ids];
  }

  return self;
}
export type Repo = ReturnType<typeof repo>;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
export function randomCode(n: number) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => ALPHABET[x % ALPHABET.length]).join("");
}

// MIME by magic bytes, never by the client's claim.
export function sniffMime(b: Uint8Array): string | null {
  const at = (o: number, s: string) => [...s].every((ch, i) => b[o + i] === ch.charCodeAt(0));
  if (at(0, "%PDF")) return "application/pdf";
  // DOCX is a zip whose entries live under word/; the name shows near the start or in the directory at the end.
  if (at(0, "PK\x03\x04")) {
    const has = (from: number, to: number) => new TextDecoder("latin1").decode(b.subarray(Math.max(0, from), to)).includes("word/");
    return has(0, 65_536) || has(b.length - 65_536, b.length) ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : null;
  }
  if (b[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (at(4, "ftyp")) return at(8, "heic") || at(8, "heix") || at(8, "mif1") ? "image/heic" : at(8, "M4A ") ? "audio/mp4" : "video/mp4";
  if (at(0, "OggS")) return "audio/ogg";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm"; // a voice note recorded in Chrome or Firefox
  if (at(0, "ID3") || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mpeg";
  return null;
}
