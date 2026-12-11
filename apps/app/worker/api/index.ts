// Owner: Backend. HTTP API mounted at /api. Request shapes are in ./types; every body is validated here.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { AppError, AuthError, ConflictError, ForbiddenError, NotFoundError, RateLimited, UpstreamError, ValidationError, toProblem, type Actor } from "@hallpass/core";
import { db as makeDb } from "@hallpass/db";
import { hashPassword, makeAuth, rateLimited, verifyTurnstile, type ApiEnv } from "./auth";
import { library } from "./library";
import { testPapers } from "./test-papers";
import { createHarness, d1RunSink, d1TranslateCache, indexDoubt, similarDoubts, toText, transcribe } from "@hallpass/ai";
import { claimIdempotency, decidingEvent, previewInvite, finishIdempotency, loadActor, redeemInvite, registerSchool, repo, sha256Hex, sniffMime, submitDemoRequest, type Repo } from "./repo";
import { assignmentReminders, decideReminder, staffRun } from "../jobs/reminders";
import { BRIEFING_DEFAULT_AT, composeBriefing, setBriefing } from "../jobs/briefing";
import { digestCadence, guardianDigests, markDigestSeen, setDigestCadence } from "../jobs/family-digest";
import { modelFallbackStmt } from "./chain";
import { announceAssignment, notifyCancelled, notifyCover, notifyFeedback, notifyRoom } from "../channels/announce";
import type * as T from "./types";
import { fileRoster, MAX_ROSTER_BYTES, textRoster } from "./roster-source";
import { policyDraft } from "./policy-draft";

type Vars = { actor: Actor; repo: Repo; correlationId: string };
type C = Context<{ Bindings: ApiEnv; Variables: Vars }>;
export const api = new Hono<{ Bindings: ApiEnv; Variables: Vars }>();

const problem = (c: C, e: unknown) => { const p = toProblem(e, c.get("correlationId") ?? "none"); return c.body(JSON.stringify(p.body), p.status as 400, { "content-type": "application/problem+json" }); };
api.onError((e, c) => {
  if (e instanceof z.ZodError) e = new ValidationError("invalid_request", { issues: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  if (!(e instanceof AppError)) console.error(JSON.stringify({ correlationId: c.get("correlationId"), action: c.req.path, outcome: "error", error: String(e) }));
  return problem(c as C, e);
});

api.use("*", async (c, next) => {
  // Always minted here: a client-chosen id could join someone else's audit chain.
  c.set("correlationId", crypto.randomUUID());
  // CSRF: browsers send Origin on state-changing requests; it must be us. Non-browser callers send none.
  const origin = c.req.header("origin");
  if (c.req.method !== "GET" && origin && origin !== new URL(c.req.url).origin) return problem(c, new ForbiddenError("bad_origin"));
  await next();
  c.header("x-correlation-id", c.get("correlationId"));
  c.header("x-content-type-options", "nosniff");
  c.header("cache-control", c.res.headers.get("cache-control") ?? "no-store");
});

const ip = (c: C) => c.req.header("cf-connecting-ip") ?? null;
const body = async <S extends z.ZodType>(c: C, s: S): Promise<z.infer<S>> => s.parse(await c.req.json().catch(() => { throw new ValidationError("invalid json"); }));
const limit = async (c: C, bucket: string) => { if (await rateLimited(c.env, `${bucket}:${ip(c) ?? "?"}`)) throw new RateLimited("rate_limited", 60); };

// ---------- Idempotency-Key ----------
// Multipart retries carry a fresh boundary, so its bytes are zeroed for the hash and put back right after.
// Done in place on the cached body: a copy would double memory on a 20 MB upload.
async function bodyHash(c: C) {
  const raw = new Uint8Array(await c.req.arrayBuffer());
  const boundary = /boundary=("?)([^";]+)\1/i.exec(c.req.header("content-type") ?? "")?.[2];
  if (!boundary) return sha256Hex(raw);
  const b = new TextEncoder().encode(boundary);
  const at: number[] = [];
  for (let i = raw.indexOf(b[0]!); i !== -1 && i <= raw.length - b.length; i = raw.indexOf(b[0]!, i + 1)) {
    let j = 1;
    while (j < b.length && raw[i + j] === b[j]) j++;
    if (j === b.length) { at.push(i); raw.fill(0, i, i + b.length); }
  }
  try { return await sha256Hex(raw); } finally { for (const i of at) raw.set(b, i); }
}

const MAX_UPLOAD_BODY = 21 * 1024 * 1024;
const isUpload = (path: string) => path.endsWith("/submissions") || /\/lessons\/[^/]+\/notes$/.test(path) || /\/classes\/[^/]+\/documents$/.test(path);
const MAX_JSON_BODY = 512 * 1024; // the timetable CSV is the largest non-file body
const MAX_STORED_RESPONSE = 512 * 1024;
// Free the key on outcomes a retry should re-run: server errors, conflicts and rate limits.
const RETRYABLE = (status: number) => status >= 500 || status === 409 || status === 429;
// Responses that carry a secret (a raw invite code) are never stored: the key is freed and a retry runs again.
const NO_STORE_BODY = [/^\/api\/invites$/];
const bytes = (s: string) => new TextEncoder().encode(s).length;

// A repeat of a POST/PATCH/DELETE with the same key replays the first response; the same key with another body is 422.
// A replay is not re-authorized: it only returns, to the same caller, the answer they were already given.
class IdempotencyKeyReused extends AppError { readonly status = 422; readonly code = "idempotency_key_reused"; }
const idempotent = (scope: (c: C) => string) => async (c: C, next: () => Promise<void>) => {
  const key = c.req.header("idempotency-key");
  if (!key || !["POST", "PATCH", "DELETE"].includes(c.req.method)) return next();
  if (/\/roster\/(?:file|source|preview|review)$/.test(c.req.path)) return next(); // previews can contain student and guardian data
  if (!/^[\w.:-]{8,128}$/.test(key)) throw new ValidationError("bad_idempotency_key");
  // Size first: the hash reads the whole body, so a chunked or oversized body is refused before that.
  const declared = c.req.header("content-length");
  const len = Number(declared ?? 0);
  // Only a body of unknown length (chunked) is refused; a button that posts nothing sends Content-Length: 0 and is fine.
  if (c.req.raw.body && declared === undefined) throw new ValidationError("content_length_required");
  if (len > (isUpload(c.req.path) ? MAX_UPLOAD_BODY : MAX_JSON_BODY)) throw new ValidationError("too_large");
  const ref = { scope: scope(c), route: `${c.req.method} ${c.req.path}${new URL(c.req.url).search}`, key };
  const db = makeDb(c.env.DB);
  const claim = await claimIdempotency(db, { ...ref, bodyHash: await bodyHash(c), now: new Date() });
  if (claim.kind === "mismatch") throw new IdempotencyKeyReused("idempotency_key_reused");
  if (claim.kind === "in_progress") throw new ConflictError("idempotency_key_in_progress");
  if (claim.kind === "replay") {
    const headers = new Headers({ "idempotent-replayed": "true" });
    if (claim.contentType) headers.set("content-type", claim.contentType);
    return new Response(claim.response || null, { status: claim.status, headers });
  }
  const mine = { ...ref, token: claim.token };
  await next();
  const res = c.res;
  const text = RETRYABLE(res.status) || NO_STORE_BODY.some((r) => r.test(c.req.path)) ? null : await res.clone().text();
  const keep = text !== null && bytes(text) <= MAX_STORED_RESPONSE;
  try {
    await finishIdempotency(db, mine, keep ? { status: res.status, contentType: res.headers.get("content-type"), response: text } : null);
  } catch (err) {
    // The request itself succeeded; free the key so a retry is not stuck on 409, and say so in the log.
    console.error(JSON.stringify({ correlationId: c.get("correlationId"), action: "idempotency.finish", outcome: "error", error: String(err).slice(0, 200) }));
    await finishIdempotency(db, mine, null).catch(() => undefined);
  }
};

// ---------- public: auth ----------
const email = z.string().trim().email().max(200);
const password = z.string().min(8).max(200);

api.post("/auth/sign-in/email", async (c, next) => {
  await limit(c, "signin");
  // Read once through Hono (which keeps the text) and never clone the request: Better Auth clones it too, and a clone of
  // a request that was already cloned and read could come back "unusable", failing the sign-in with a 500.
  const email = await c.req.text().then((t) => { const b = JSON.parse(t) as { email?: unknown }; return typeof b?.email === "string" ? b.email.trim().toLowerCase() : ""; }, () => "").catch(() => "");
  await next();
  // Activity: a sign-in, or a wrong password, lands in the account's own school. An unknown address is never
  // recorded against any school; the address itself is never stored.
  if (!email || (c.res.status !== 200 && c.res.status !== 401)) return;
  const u = await c.env.DB.prepare(`SELECT id, school_id AS schoolId FROM users WHERE lower(email) = ? LIMIT 1`).bind(email).first<{ id: string; schoolId: string | null }>();
  if (!u?.schoolId) return;
  await c.env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, ?, 'user', 'auth.sign_in', 'user', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), u.schoolId, c.get("correlationId"), u.id, u.id, c.res.status === 200 ? "ok" : "denied", JSON.stringify(c.res.status === 200 ? { channel: "web" } : { reason: "wrong_password" }), Date.now()).run()
    .catch((e) => console.error(JSON.stringify({ action: "auth.sign_in", outcome: "audit_failed", error: String(e).slice(0, 120) })));
});
// A POST's body was read above for the sign-in audit, so Better Auth gets the same bytes in a fresh request.
api.on(["GET", "POST"], "/auth/*", async (c) => {
  const text = c.req.method === "POST" ? await c.req.text() : "";
  return makeAuth(c.env).handler(c.req.method === "POST" ? new Request(c.req.raw.url, { method: "POST", headers: c.req.raw.headers, body: text || undefined }) : c.req.raw);
});

// Signs the new account in and forwards Better Auth's cookie.
async function signIn(c: C, e: string, p: string, payload: unknown) {
  const res = await makeAuth(c.env).api.signInEmail({ body: { email: e, password: p }, headers: c.req.raw.headers, asResponse: true });
  const out = c.json(payload, 201);
  res.headers.getSetCookie().forEach((v) => out.headers.append("set-cookie", v));
  return out;
}

api.post("/register", async (c, next) => { await limit(c, "register"); await next(); }, idempotent((c) => `ip:${ip(c) ?? "?"}`), async (c) => {
  const r = await body(c, z.object({ schoolName: z.string().trim().min(2).max(120), timezone: z.string().max(64).optional(), adminName: z.string().trim().min(1).max(120), email, password, turnstileToken: z.string().max(4096) }));
  if (!(await verifyTurnstile(c.env, r.turnstileToken, ip(c)))) throw new ForbiddenError("turnstile");
  if (r.timezone) try { new Intl.DateTimeFormat("en", { timeZone: r.timezone }); } catch { throw new ValidationError("unknown timezone"); }
  const out = await registerSchool(makeDb(c.env.DB), { ...r, passwordHash: await hashPassword(r.password), correlationId: c.get("correlationId") });
  return signIn(c, r.email.toLowerCase(), r.password, out satisfies T.RegisterSchoolRes);
});

api.post("/redeem", async (c) => {
  await limit(c, "redeem");
  const r = await body(c, z.object({ code: z.string().trim().min(6).max(16), name: z.string().trim().min(1).max(120), email, password, turnstileToken: z.string().max(4096) }));
  if (!(await verifyTurnstile(c.env, r.turnstileToken, ip(c)))) throw new ForbiddenError("turnstile");
  const out = await redeemInvite(makeDb(c.env.DB), { ...r, passwordHash: await hashPassword(r.password), correlationId: c.get("correlationId") });
  return signIn(c, r.email.toLowerCase(), r.password, out satisfies T.RedeemRes);
});

// Landing page "Book a demo". Public, so rate limited per IP.
api.post("/demo-requests", async (c, next) => { await limit(c, "demo"); await next(); }, idempotent((c) => `ip:${ip(c) ?? "?"}`), async (c) => {
  const r = await body(c, z.object({
    name: z.string().trim().min(1).max(120), school: z.string().trim().min(2).max(160),
    role: z.enum(["principal", "coordinator", "teacher", "it", "parent", "other"]),
    phone: z.string().trim().regex(/^\+?[\d\s()-]{7,20}$/),
    email: z.string().trim().max(200).transform((v) => v || undefined).pipe(z.string().email().optional()).optional(),
    turnstileToken: z.string().max(4096),
  }));
  if (!(await verifyTurnstile(c.env, r.turnstileToken, ip(c)))) throw new ForbiddenError("turnstile");
  const { turnstileToken: _, ...req } = r;
  return c.json(await submitDemoRequest(makeDb(c.env.DB), req, c.get("correlationId")), 201);
});

// What an invite link is for, before sign-in. Public, so rate limited per IP; no names in the answer.
api.get("/invites/preview", async (c) => {
  await limit(c, "invite-preview");
  return c.json(await previewInvite(makeDb(c.env.DB), z.string().trim().min(6).max(16).parse(c.req.query("code")), new Date(), c.env.WHATSAPP_PHONE_NUMBER));
});

// ---------- everything below needs a session ----------
api.use("*", async (c, next) => {
  const s = await makeAuth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!s) throw new AuthError("unauthenticated");
  const db = makeDb(c.env.DB);
  const actor = await loadActor(db, s.user.id);
  if (!actor) throw new AuthError("unauthenticated");
  c.set("actor", actor);
  c.set("repo", repoFor(c, actor, c.get("correlationId")));
  await next();
});
api.use("*", idempotent((c) => c.get("actor").userId));
// A brief's later steps (questions answered, approval, re-read) join the reference it was created under, so Activity
// shows upload, reading, questions, approval, the assignment and its announcement as one story.
api.use("/briefs/:id/*", briefChain);
api.use("/briefs/:id", briefChain);
async function briefChain(c: C, next: () => Promise<void>) {
  const row = await c.env.DB.prepare(`SELECT correlation_id AS cid FROM audit_events WHERE school_id = ? AND resource_kind = 'brief' AND resource_id = ? AND action = 'brief.create' LIMIT 1`)
    .bind(c.get("actor").schoolId, c.req.param("id")).first<{ cid: string }>();
  if (row && row.cid !== c.get("correlationId")) { c.set("correlationId", row.cid); c.set("repo", repoFor(c, c.get("actor"), row.cid)); }
  await next();
}
// The web save stands even if chat is down.
const chatFailed = (at: string) => (err: unknown) => console.error(JSON.stringify({ at, error: String(err).slice(0, 200) }));
function repoFor(c: C, actor: Actor, correlationId: string) {
  return repo(makeDb(c.env.DB), actor, {
    correlationId, files: c.env.FILES,
    // The same call as live/school-live's dropLiveUser, inlined: that module imports cloudflare:workers.
    dropLive: (userId) => c.env.SCHOOL_LIVE.get(c.env.SCHOOL_LIVE.idFromName(actor.schoolId)).closeUser(userId),
    live: (e) => {
      const p = c.env.SCHOOL_LIVE.get(c.env.SCHOOL_LIVE.idFromName(actor.schoolId)).broadcast(e);
      // A publish reaches chat now; the Ticker's catch-up (channels/announce.ts) finishes it if this fails.
      const a = e.type !== "assignment.changed" ? null
        : e.state === "published" ? announceAssignment(c.env, actor.schoolId, e.assignmentId, Date.now(), correlationId).catch(chatFailed("announce"))
        : e.state === "cancelled" ? notifyCancelled(c.env, actor.schoolId, e.assignmentId, correlationId).catch(chatFailed("cancel_notify")) : null;
      try { c.executionCtx.waitUntil(p); if (a) c.executionCtx.waitUntil(a); } catch { /* no execution context in tests */ }
    },
  });
}

const at = (c: C) => { const v = c.req.query("at"); const d = v ? new Date(v) : new Date(); if (Number.isNaN(d.getTime())) throw new ValidationError("at must be ISO"); return d; };
const id = z.string().min(1).max(64);
const param = (c: C, name: string) => id.parse(c.req.param(name));
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

api.get("/me", async (c) => c.json(await c.var.repo.me()));
api.patch("/me", async (c) => { await c.var.repo.setLocale((await body(c, z.object({ locale: z.string().regex(/^[a-z]{2}$/) }))).locale); return c.body(null, 204); });

// Parent portal translations: refs only, never raw text, resolved under the guardian's scope.
api.post("/translations", async (c) => {
  await limit(c, "translations");
  const r = await body(c, z.object({ locale: z.string().regex(/^[a-z]{2}$/), refs: z.array(z.object({ kind: z.enum(["assignment", "feedback", "note", "digest"]), id })).min(1).max(50) }));
  const src = await c.var.repo.translationSources(r.refs);
  const keys = [...src.texts.keys()];
  const originals = Object.fromEntries(src.texts) as T.TranslationsRes;
  // English, a language the school doesn't offer, nothing to translate, or no budget left today: the English text.
  if (r.locale === "en" || !src.allowed.includes(r.locale) || !keys.length || src.budgetLeft <= 0) return c.json(originals);
  const db = makeDb(c.env.DB);
  const fallback = (outcome: "recovered" | "failed", count: number) =>
    modelFallbackStmt(c.env, { schoolId: c.get("actor").schoolId, correlationId: c.get("correlationId"), task: "translate", outcome, count }).run().catch(() => {});
  let out: Awaited<ReturnType<ReturnType<typeof createHarness>["translateValues"]>>;
  try {
    out = await createHarness(c.env as never, { sink: d1RunSink(db) }).translateValues(keys.map((k) => src.texts.get(k)!), r.locale,
      { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId, cache: d1TranslateCache(db), keep: src.keep });
  } catch {
    // The parent still gets the page, in English; Activity records that translation failed.
    await fallback("failed", keys.length);
    return c.json(originals);
  }
  const missed = out.filter((x) => x.reason === "model_error").length;
  if (missed) await fallback("recovered", missed); // those values went out in English
  return c.json(Object.fromEntries(keys.map((k, i) => [k, out[i]?.text ?? originals[k]!])) satisfies T.TranslationsRes);
});

api.post("/invites", async (c) => {
  const r = await body(c, z.discriminatedUnion("role", [
    z.object({ role: z.literal("teacher"), classId: id.optional() }),
    z.object({ role: z.literal("student"), studentId: id }),
    z.object({ role: z.literal("guardian"), studentId: id }),
  ]));
  return c.json(await c.var.repo.createInvite(r, c.env.TELEGRAM_BOT_USERNAME, c.env.WHATSAPP_PHONE_NUMBER), 201);
});

// ---------- setup, invitations and access changes ----------
api.get("/setup", async (c) => c.json(await c.var.repo.setupStatus()));
api.get("/invites", async (c) => c.json(await c.var.repo.listInvites(z.object({ state: z.enum(["pending", "accepted", "expired", "revoked"]).optional() }).parse(c.req.query()))));
api.post("/invites/:id/revoke", async (c) => c.json(await c.var.repo.revokeInvite(param(c, "id"))));
api.post("/invites/accept", async (c) => { await limit(c, "invite-accept"); return c.json(await c.var.repo.acceptInvite((await body(c, z.object({ code: z.string().trim().min(6).max(16) }))).code)); });
api.post("/students/:id/move", async (c) => c.json(await c.var.repo.moveStudent(param(c, "id"), await body(c, z.object({ classId: id, preview: z.boolean().optional() })))));
api.post("/classes/:id/teachers/:teacherId/remove", async (c) => c.json(await c.var.repo.removeTeacher(param(c, "id"), param(c, "teacherId"), await body(c, z.object({ preview: z.boolean().optional() })))));
api.put("/coordinators/:id/grades", async (c) => { await c.var.repo.setCoordinatorGrades(param(c, "id"), (await body(c, z.object({ gradeIds: z.array(id).max(50) }))).gradeIds); return c.body(null, 204); });
api.patch("/users/:id/role", async (c) => { await c.var.repo.setRole(param(c, "id"), (await body(c, z.object({ role: z.enum(["admin", "coordinator", "teacher"]) }))).role); return c.body(null, 204); });

api.get("/grades", async (c) => c.json(await c.var.repo.listGrades()));
api.post("/grades", async (c) => c.json(await c.var.repo.createGrade((await body(c, z.object({ name: z.string().trim().min(1).max(60) }))).name), 201));
api.get("/classes", async (c) => c.json(await c.var.repo.listClasses()));
api.post("/classes", async (c) => c.json(await c.var.repo.createClass(await body(c, z.object({ gradeId: id, name: z.string().trim().min(1).max(30) }))), 201));
api.post("/classes/:id/teachers", async (c) => { await c.var.repo.addTeacher(param(c, "id"), await body(c, z.object({ teacherId: id, subject: z.string().max(60).optional() }))); return c.body(null, 204); });
api.get("/classes/:id/students", async (c) => c.json(await c.var.repo.listStudents(param(c, "id"))));
api.get("/teachers", async (c) => c.json(await c.var.repo.listTeachers()));
api.get("/schedule", async (c) => c.json(await c.var.repo.studentSchedule(id.optional().parse(c.req.query("teacherId")))));

const rosterRow = z.object({ name: z.string().trim().min(1).max(120), guardianName: z.string().max(120).optional(), guardianPhone: z.string().max(30).optional() });
api.post("/classes/:id/roster/preview", async (c) => c.json(await c.var.repo.rosterPreview(param(c, "id"), (await body(c, z.object({ rows: z.array(rosterRow).max(500) }))).rows)));
api.post("/classes/:id/roster/file", async (c) =>
  c.json(await c.var.repo.rosterFile(param(c, "id"), (await body(c, z.object({ csv: z.string().min(1).max(180_000) }))).csv)));
api.post("/classes/:id/roster/source", async (c) => {
  const classId = param(c, "id");
  await c.var.repo.rosterClass(classId);
  const { schoolId, userId } = c.get("actor");
  if (await rateLimited(c.env, `roster:${schoolId}:${userId}`)) throw new RateLimited("rate_limited", 60);
  const type = c.req.header("content-type")?.split(";")[0];
  const length = Number(c.req.header("content-length"));
  if (!Number.isSafeInteger(length) || length <= 0) throw new ValidationError("Send a roster file or paste a table.");
  if (length > (type === "multipart/form-data" ? MAX_ROSTER_BYTES + 16_384 : MAX_JSON_BODY)) {
    throw new ValidationError("The roster is too large. Split it into smaller files and try again.");
  }
  if (type !== "multipart/form-data") {
    const { text } = await body(c, z.object({ text: z.string().min(1).max(180_000) }));
    return c.json([textRoster(text, "Pasted table")]);
  }
  const form = await c.req.raw.formData().catch(() => { throw new ValidationError("Could not open the upload. Choose the file and try again."); });
  const uploads = form.getAll("file");
  if (uploads.length !== 1 || !(uploads[0] instanceof File)) throw new ValidationError("Choose one roster file at a time.");
  return c.json(await fileRoster(uploads[0], c.env.AI, makeDb(c.env.DB), schoolId, c.get("correlationId")));
});
api.post("/classes/:id/roster/review", async (c) => {
  const field = z.string().trim().max(240);
  const { rows } = await body(c, z.object({ rows: z.array(z.object({
    name: field, className: field.optional(), guardianName: field.optional(), guardianPhone: field.optional(),
  })).min(1).max(500) }));
  return c.json(await c.var.repo.rosterReview(param(c, "id"), rows));
});
const rosterSource = z.object({ table: z.string().max(120), row: z.number().int().min(1).max(100_000), unclear: z.boolean().optional() });
api.post("/roster/review", async (c) => {
  const field = z.string().trim().max(240);
  const { rows } = await body(c, z.object({ rows: z.array(z.object({
    name: field, className: field.optional(), guardianName: field.optional(), guardianPhone: field.optional(), source: rosterSource.optional(),
  })).min(1).max(2000) }));
  return c.json(await c.var.repo.rosterSchoolReview(rows));
});
api.post("/roster/commit", async (c) => {
  const decision = z.union([z.literal("new"), z.literal("skip"), z.object({ mergeInto: id })]);
  const r = await body(c, z.object({ classes: z.array(z.object({ classId: id, rows: z.array(rosterRow.extend({ decision })).max(500) })).min(1).max(40) }));
  return c.json(await c.var.repo.rosterSchoolCommit(r));
});
api.post("/classes/:id/roster/commit", async (c) => {
  const decision = z.union([z.literal("new"), z.literal("skip"), z.object({ mergeInto: id })]);
  const r = await body(c, z.object({ rows: z.array(rosterRow.extend({ decision })).max(500) }));
  return c.json(await c.var.repo.rosterCommit(param(c, "id"), r.rows));
});

const target = z.object({ kind: z.enum(["class", "group", "student"]), id });
const policyTime = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
const policyHours = z.number().int().min(1).max(720);
const settings = z.object({
  quietStart: policyTime, quietEnd: policyTime, telegramReminders: z.boolean(),
  ladder: z.strictObject({ firstNudgeH: policyHours, secondNudgeH: policyHours, guardianOverdueH: policyHours, guardianBlockedH: policyHours, guardian: z.boolean(), guardianApproval: z.boolean().optional() }),
});
const validReminderSettings = (policy: T.ReminderSettings) => policy.quietStart !== policy.quietEnd && policy.ladder.firstNudgeH > policy.ladder.secondNudgeH;
const reminderPolicy = z.strictObject({ ...settings.shape, baseVersion: z.number().int().nonnegative() }).refine(validReminderSettings);
api.get("/policies", async (c) => c.json(await c.var.repo.reminderPolicies()));
api.post("/policies/preview", async (c) => {
  await c.var.repo.authorizePolicyEdit();
  const { document } = await body(c, z.object({ document: z.string().min(1).max(16_384) }));
  let parsed: unknown;
  try { parsed = JSON.parse(document); } catch { throw new ValidationError("Upload a valid JSON policy file."); }
  const valid = z.strictObject(settings.shape).refine(validReminderSettings).safeParse(parsed);
  if (!valid.success) throw new ValidationError("The policy file does not match the reminder settings template.");
  return c.json(valid.data);
});
api.post("/policies", async (c) => c.json(await c.var.repo.publishReminderPolicy(await body(c, reminderPolicy)), 201));
// A policy document (PDF, DOCX, text) -> a reminder settings draft. Nothing is stored; the admin reviews and publishes.
api.post("/policies/draft", async (c) => {
  await c.var.repo.authorizePolicyEdit();
  const { schoolId, userId } = c.get("actor");
  if (await rateLimited(c.env, `policy-draft:${schoolId}:${userId}`)) throw new RateLimited("rate_limited", 60);
  const type = c.req.header("content-type")?.split(";")[0];
  const length = Number(c.req.header("content-length"));
  if (!Number.isSafeInteger(length) || length <= 0) throw new ValidationError("Send a policy file or paste its text.");
  if (length > (type === "multipart/form-data" ? MAX_ROSTER_BYTES + 16_384 : MAX_JSON_BODY)) throw new ValidationError("The policy is too large. Upload the reminder section only.");
  const meta = { correlationId: c.get("correlationId"), schoolId };
  const sink = d1RunSink(makeDb(c.env.DB));
  let text: string;
  if (type === "multipart/form-data") {
    const form = await c.req.raw.formData().catch(() => { throw new ValidationError("Could not open the upload. Choose the file and try again."); });
    const file = form.get("file");
    if (!(file instanceof File)) throw new ValidationError("Choose one policy file.");
    const bytes = await file.arrayBuffer();
    const mime = sniffMime(new Uint8Array(bytes)) ?? (file.type.startsWith("text/") ? "text/plain" : null);
    if (!mime || !["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"].includes(mime)) throw new ValidationError("Upload a PDF, a Word file or plain text.");
    text = mime === "text/plain" ? new TextDecoder().decode(bytes) : await toText(c.env.AI as never, { name: "policy", mime, bytes }, { ...meta, sink });
  } else text = (await body(c, z.object({ text: z.string().min(1).max(60_000) }))).text;
  if (!text.trim()) throw new ValidationError("There is no text in this policy file.");
  const current = (await c.var.repo.reminderPolicies())[0]!;
  const timezone = (await c.var.repo.me()).school.timezone;
  const h = createHarness(c.env as never, { sink });
  const x = await h.extract({ name: "policy.md", mime: "text/markdown", bytes: new TextEncoder().encode(text.slice(0, 60_000)).buffer as ArrayBuffer }, "policy", { now: new Date(), timezone, knownClasses: [] }, meta);
  const rules = x.fields.rules.flatMap((r) => r.value ? [{ topic: r.value.topic, text: r.value.text, quote: r.sourceQuote }] : []);
  const { version: _v, createdAt: _c, restoredFrom: _r, ...settingsNow } = current;
  return c.json({ ...policyDraft(rules, settingsNow), baseVersion: current.version });
});
api.post("/policies/simulate", async (c) => c.json(await c.var.repo.simulatePolicy((await body(c, z.object({ settings: z.strictObject(settings.shape).refine(validReminderSettings) }))).settings)));
api.post("/policies/:version/restore", async (c) => {
  const version = z.coerce.number().int().min(1).parse(param(c, "version"));
  const { baseVersion } = await body(c, z.object({ baseVersion: z.number().int().nonnegative() }));
  return c.json(await c.var.repo.restoreReminderPolicy(version, baseVersion), 201);
});

api.get("/assignments", async (c) => c.json(await c.var.repo.listAssignments(c.req.query("classId"))));
api.post("/assignments", async (c) => c.json(await c.var.repo.createAssignment(await body(c, z.object({
  classId: id, title: z.string().trim().min(1).max(200), subject: z.string().max(60).optional(), instructions: z.string().max(20_000),
  dueAt: z.string().datetime({ offset: true }), targets: z.array(target).max(200).optional(), audienceHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}))), 201));
api.post("/assignments/preview", async (c) => c.json(await c.var.repo.previewAudience(await body(c, z.object({ classId: id, targets: z.array(target).min(1).max(200) })))));
const group = z.object({ name: z.string().trim().min(1).max(60), studentIds: z.array(id).min(1).max(200) });
api.get("/classes/:id/groups", async (c) => c.json(await c.var.repo.listGroups(param(c, "id"))));
api.post("/classes/:id/groups", async (c) => c.json(await c.var.repo.saveGroup(param(c, "id"), null, await body(c, group)), 201));
api.put("/groups/:id", async (c) => c.json(await c.var.repo.saveGroup(null, param(c, "id"), await body(c, group))));
api.get("/assignments/:id", async (c) => c.json(await c.var.repo.getAssignment(param(c, "id"))));
api.post("/assignments/:id/transition", async (c) => c.json(await c.var.repo.transitionAssignment(param(c, "id"), (await body(c, z.object({ event: z.enum(["submit", "approve", "edit", "close", "cancel"]) }))).event)));
api.get("/collisions", async (c) => c.json(await c.var.repo.collisions(id.parse(c.req.query("classId")), date.parse(c.req.query("date")))));

api.get("/work/:id", async (c) => c.json(await c.var.repo.getWorkItem(param(c, "id"))));
api.post("/work/:id/transition", async (c) => {
  const r = await body(c, z.object({ event: z.enum(["progress", "stuck", "unblock", "request_revision", "complete"]), reason: z.string().max(500).optional() }));
  return c.json(await c.var.repo.transitionWork(param(c, "id"), r.event, r.reason));
});
api.post("/work/:id/submissions", async (c) => {
  const len = Number(c.req.header("content-length") ?? 0);
  if (c.req.raw.body && !len) throw new ValidationError("content_length_required"); // a chunked body would dodge the cap
  if (len > 21 * 1024 * 1024) throw new ValidationError("too_large");
  // From the cached bytes: the Idempotency-Key check may already have read the body.
  const form = await new Response(await c.req.arrayBuffer(), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData()
    .catch(() => { throw new ValidationError("expected multipart/form-data"); });
  const text = form.get("text");
  const file = form.get("file");
  return c.json(await c.var.repo.submit(param(c, "id"), {
    text: typeof text === "string" ? text : undefined,
    file: file instanceof File ? { bytes: await file.arrayBuffer(), name: file.name } : undefined,
  }), 201);
});
api.get("/work/:id/submissions", async (c) => c.json(await c.var.repo.listSubmissions(param(c, "id"))));
api.post("/submissions/:id/feedback", async (c) => {
  const fb = await c.var.repo.giveFeedback(param(c, "id"), await body(c, z.object({ decision: z.enum(["revision", "complete", "comment"]), body: z.string().trim().min(1).max(4000) })));
  await notifyFeedback(c.env, c.var.actor.schoolId, fb, c.get("correlationId")).catch(chatFailed("feedback_notify"));
  return c.json(fb, 201);
});
api.get("/files/*", async (c) => {
  const obj = await c.var.repo.readFile(z.string().max(200).parse(decodeURIComponent(c.req.path.replace(/^.*?\/files\//, ""))));
  if (!obj) throw new NotFoundError("file");
  return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff", "content-disposition": "attachment" } });
});
api.get("/search", async (c) => c.json(await c.var.repo.search(z.string().max(80).catch("").parse(c.req.query("q")))));
api.get("/guardian/children", async (c) => c.json(await c.var.repo.guardianChildren()));
api.get("/guardian/updates", async (c) => c.json(await c.var.repo.guardianUpdates()));
api.post("/guardian/updates/:id/seen", async (c) => c.json(await c.var.repo.markUpdateSeen(param(c, "id"))));
api.get("/guardian/delivery", async (c) => c.json(await c.var.repo.guardianDelivery()));
api.put("/guardian/delivery", async (c) => { const r = await body(c, z.object({ studentId: id, messages: z.boolean() })); return c.json(await c.var.repo.setGuardianMessages(r.studentId, r.messages)); });
api.get("/students/:id/work", async (c) => c.json(await c.var.repo.studentWork(param(c, "id"))));
// Admin trace view: a plain explanation of one correlation chain, and which audit event decided it.
api.get("/trace/:correlationId/why", async (c) => {
  await limit(c, "trace"); // each call may run the model
  const correlationId = z.string().regex(/^[\w:.-]{1,100}$/).parse(c.req.param("correlationId"));
  const { events, timezone } = await c.var.repo.traceEvents(correlationId);
  if (!events.length) throw new NotFoundError("trace");
  const why = await createHarness(c.env as never, { sink: d1RunSink(makeDb(c.env.DB)) })
    .explainTrace(events, { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId, timezone });
  return c.json({ text: why.text, source: why.source, decidingEventId: decidingEvent(events)?.id ?? null } satisfies T.TraceWhy);
});
// before: ISO time; returns events older than it, newest first, for "Load older".
api.get("/audit", async (c) => c.json(await c.var.repo.auditTimeline({ correlationId: c.req.query("correlationId"), limit: Number(c.req.query("limit") ?? 100) || 100,
  before: z.string().datetime().optional().parse(c.req.query("before")) })));

// ---------- tracker ----------
const building = z.object({ name: z.string().trim().min(1).max(80), lat: z.number().min(-90).max(90).nullable().optional(), lng: z.number().min(-180).max(180).nullable().optional() });
const unit = z.number().int().min(0).max(1000);
const room = z.object({ buildingId: id, name: z.string().trim().min(1).max(80), floor: z.number().int().min(-5).max(50), x: unit, y: unit, w: unit, h: unit, kind: z.enum(["classroom", "lab", "staff", "office", "hall", "ground", "other"]) });
api.get("/buildings", async (c) => c.json(await c.var.repo.listBuildings()));
api.post("/buildings", async (c) => c.json(await c.var.repo.saveBuilding(await body(c, building)), 201));
api.patch("/buildings/:id", async (c) => c.json(await c.var.repo.saveBuilding(await body(c, building), param(c, "id"))));
api.delete("/buildings/:id", async (c) => { await c.var.repo.deleteBuilding(param(c, "id")); return c.body(null, 204); });
api.get("/rooms", async (c) => c.json(await c.var.repo.listRooms()));
api.post("/rooms", async (c) => c.json(await c.var.repo.saveRoom(await body(c, room)), 201));
api.patch("/rooms/:id", async (c) => c.json(await c.var.repo.saveRoom(await body(c, room), param(c, "id"))));
api.delete("/rooms/:id", async (c) => { await c.var.repo.deleteRoom(param(c, "id")); return c.body(null, 204); });

api.get("/timetable", async (c) => c.json(await c.var.repo.listTimetable({ teacherId: c.req.query("teacherId"), weekday: Number(c.req.query("weekday")) || undefined })));
api.post("/timetable/import", async (c) => {
  const csv = await c.req.text();
  if (bytes(csv) > 512 * 1024) throw new ValidationError("too_large");
  return c.json(await c.var.repo.importTimetable(csv, c.req.query("replace") === "true"));
});
api.get("/checkins", async (c) => {
  const to = c.req.query("to") ? new Date(c.req.query("to")!) : new Date();
  const from = c.req.query("from") ? new Date(c.req.query("from")!) : new Date(to.getTime() - 7 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new ValidationError("from and to must be ISO");
  return c.json(await c.var.repo.checkinHistory(id.parse(c.req.query("teacherId") ?? c.get("actor").userId), from, to));
});
api.patch("/me/location", async (c) => { await c.var.repo.setLocationOptIn((await body(c, z.object({ optIn: z.boolean() }))).optIn); return c.body(null, 204); });
api.post("/checkins", async (c) => c.json(await c.var.repo.checkin(await body(c, z.object({ roomId: id.optional(), status: z.enum(["in_room", "free", "on_duty", "off_campus"]) }))), 201));
api.get("/tracker", async (c) => c.json(await c.var.repo.whereabouts(at(c))));
api.get("/tracker/free", async (c) => c.json(await c.var.repo.freeNow(at(c))));
api.get("/tracker/:teacherId", async (c) => c.json(await c.var.repo.whereIs(param(c, "teacherId"), at(c))));

// ---------- classroom understanding ----------
api.get("/assignments/:id/evidence", async (c) => c.json(await c.var.repo.assignmentEvidence(param(c, "id"))));
api.get("/assignments/:id/insight", async (c) => c.json(await c.var.repo.assignmentInsight(param(c, "id"))));
// #81: Plan a recap, Draft a reply, Suggest practice. A draft for the teacher to edit; the model can't send anything.
api.post("/assignments/:id/insight/draft", async (c) => {
  // per teacher, not per IP: a school's staff often share one address
  if (await rateLimited(c.env, `teaching_draft:${c.get("actor").userId}`)) throw new RateLimited("rate_limited", 60);
  const assignmentId = param(c, "id");
  const r = await body(c, z.object({ group: z.number().int().min(0).max(20), kind: z.enum(["recap", "reply", "practice"]), evidenceHash: z.string().min(1).max(128) }));
  const { input, stale } = await c.var.repo.teachingDraftInput(assignmentId, r.group, r.evidenceHash);
  const meta = { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId };
  const d = await createHarness(c.env as never, { sink: d1RunSink(makeDb(c.env.DB)) }).draftTeachingAction({ ...input, kind: r.kind }, meta);
  await c.var.repo.recordTeachingDraft(assignmentId, { kind: r.kind, group: r.group, source: d.source, uncertain: d.uncertain });
  return c.json({ kind: d.kind, source: d.source, text: d.text, questions: d.questions, audience: d.audience,
    recipients: d.audience === "group_students" ? input.group.students : [], basis: d.basis, uncertain: d.uncertain, stale } satisfies T.TeachingDraftRes);
});

// Reminders (Distributed Systems' jobs/reminders.ts): who gets what and why, family-message approvals, preview and run.
// Weekly family digests (jobs/family-digest.ts, #79): this guardian's cards, their Seen receipts and their cadence.
api.get("/guardian/digests", async (c) => c.json(await guardianDigests(c.env, c.var.actor)));
api.post("/guardian/digests/:id/seen", async (c) => c.json(await markDigestSeen(c.env, c.var.actor, param(c, "id"), c.get("correlationId"))));
api.get("/guardian/digest-cadence", async (c) => c.json({ digest: await digestCadence(c.env, c.var.actor) }));
api.put("/guardian/digest-cadence", async (c) => c.json({ digest: await setDigestCadence(c.env, c.var.actor, (await body(c, z.object({ digest: z.string().max(12) }))).digest, c.get("correlationId")) }));
// Today at school (jobs/briefing.ts, #86): the same briefing as the morning message, and its settings.
api.get("/briefing", async (c) => {
  const a = c.var.actor;
  if (a.role !== "teacher" && a.role !== "coordinator" && a.role !== "admin") throw new ForbiddenError("role_lacks_action");
  const p = await c.env.DB.prepare(`SELECT briefing, briefing_at AS at FROM staff_prefs WHERE user_id = ?`).bind(a.userId).first<{ briefing: number; at: string }>();
  return c.json({ briefing: await composeBriefing(c.env, a), settings: { on: p ? !!p.briefing : true, at: p?.at ?? BRIEFING_DEFAULT_AT } });
});
api.patch("/briefing/settings", async (c) => {
  const r = await setBriefing(c.env, c.var.actor, await body(c, z.object({ on: z.boolean().optional(), at: z.string().max(5).optional() })));
  if (!r.ok) throw new ValidationError(r.reason);
  return c.json({ on: r.on, at: r.at });
});
api.get("/assignments/:id/reminders", async (c) => c.json(await assignmentReminders(c.env, c.var.actor, param(c, "id"), c.get("correlationId"))));
api.post("/reminders/:id/approve", async (c) => c.json(await decideReminder(c.env, c.var.actor, param(c, "id"), "approve", c.get("correlationId"))));
api.post("/reminders/:id/skip", async (c) => c.json(await decideReminder(c.env, c.var.actor, param(c, "id"), "skip", c.get("correlationId"))));
api.post("/reminders/preview", async (c) => c.json(await staffRun(c.env, c.var.actor, true, c.get("correlationId"))));
api.post("/reminders/run", async (c) => c.json(await staffRun(c.env, c.var.actor, false, c.get("correlationId"))));

// ---------- briefs ----------
// Text comes from the cached document extract (Workers AI once per file); the harness reads the brief's fields from
// it, passed in as plain text so nothing is converted twice. Document text is only ever data for the parser.
function briefReader(c: C) {
  const meta = { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId };
  const convert = (file: { name: string; mime: string; bytes: ArrayBuffer }) => toText(c.env.AI as never, file, { ...meta, sink: d1RunSink(makeDb(c.env.DB)) });
  const extract = async (r: { text: string; pasted: boolean; original?: { name: string; mime: string; bytes: ArrayBuffer }; classLabel: string }) => {
    const timezone = (await c.var.repo.me()).school.timezone;
    const h = createHarness(c.env as never, { sink: d1RunSink(makeDb(c.env.DB)) });
    // Photos and PDFs as the original file (the cached markdown saves a second conversion); pasted text as text.
    const source = r.original ? { kind: "file" as const, ...r.original } : r.pasted ? { kind: "text" as const, text: r.text }
      : { kind: "file" as const, name: "brief.md", mime: "text/markdown", bytes: new TextEncoder().encode(r.text).buffer as ArrayBuffer };
    return h.parseBrief({ source, markdown: r.original?.mime === "application/pdf" ? r.text : undefined,
      school: { now: new Date(), timezone, knownClasses: [], selectedClassLabel: r.classLabel } }, meta);
  };
  return (id: string) => c.var.repo.readBrief(id, convert, extract);
}
// Runs after the response where the platform allows it, so an upload returns at once; the brief shows "reading".
const inBackground = (c: C, p: Promise<unknown>) => {
  const done = p.catch((e) => console.error(JSON.stringify({ correlationId: c.get("correlationId"), action: "brief.read", outcome: "error", error: String(e).slice(0, 200) })));
  try { c.executionCtx.waitUntil(done); } catch { return done; } // no execution context in tests: wait for it
};
const briefField = z.string().max(20_000).nullable();
api.post("/briefs", async (c) => {
  const r = await body(c, z.object({ classId: id, documentId: id.optional(), text: z.string().max(20_000).optional() }));
  const b = await c.var.repo.createBrief(r);
  await inBackground(c, briefReader(c)(b.id));
  return c.json(b, 201);
});
api.get("/briefs", async (c) => c.json(await c.var.repo.listBriefs(z.object({ classId: id.optional(), state: z.enum(["reading", "needs_input", "ready", "published", "failed", "rejected", "expired"]).optional() }).parse(c.req.query()))));
api.get("/briefs/:id", async (c) => c.json(await c.var.repo.getBrief(param(c, "id"))));
api.post("/briefs/:id/read", async (c) => c.json(await briefReader(c)(param(c, "id"))));
api.patch("/briefs/:id", async (c) => c.json(await c.var.repo.updateBrief(param(c, "id"), await body(c, z.object({
  version: z.number().int().min(1), values: z.object({ title: briefField, subject: briefField, dueAt: briefField, instructions: briefField }).partial(),
})))));
api.post("/briefs/:id/approve", async (c) => c.json(await c.var.repo.approveBrief(param(c, "id"), await body(c, z.object({
  version: z.number().int().min(1), targets: z.array(z.object({ kind: z.enum(["class", "group", "student"]), id })).max(200).optional(),
  audienceHash: z.string().max(128).optional(),
})))));
api.post("/briefs/:id/reject", async (c) => c.json(await c.var.repo.rejectBrief(param(c, "id"))));

// ---------- documents and extracts ----------
api.post("/classes/:id/documents", async (c) => {
  const len = Number(c.req.header("content-length"));
  if (!len) throw new ValidationError("content_length_required");
  if (len > MAX_UPLOAD_BODY) throw new ValidationError("too_large");
  const form = await new Response(await c.req.arrayBuffer(), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData()
    .catch(() => { throw new ValidationError("expected multipart/form-data"); });
  const file = form.get("file");
  if (!(file instanceof File)) throw new ValidationError("file required");
  return c.json(await c.var.repo.uploadDocument(param(c, "id"), { bytes: await file.arrayBuffer() }), 201);
});
api.post("/documents/:id/extract", async (c) => {
  const meta = { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId, sink: d1RunSink(makeDb(c.env.DB)) };
  return c.json(await c.var.repo.extractDocument(param(c, "id"), (file) => toText(c.env.AI as never, file, meta)));
});
api.get("/documents/:id/extract", async (c) => {
  const ids = (c.req.query("sections") ?? "").split(",").filter(Boolean).map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n < 0) || ids.length > 50) throw new ValidationError("sections must be ids like 0,2,5");
  return c.json(await c.var.repo.extractSections(param(c, "id"), ids));
});

// ---------- test papers (#82) ----------
// A class's teacher builds a paper by hand or drafts questions from their extracted material, edits it, and publishes
// it as an assignment to the students they pick. Rules live in ./test-papers and ./paper-rules.
const papers = (c: C) => testPapers(makeDb(c.env.DB), c.var.actor, { correlationId: c.get("correlationId"), files: c.env.FILES });
const qType = z.enum(["mcq", "true_false", "fill", "short", "long"]);
const count = z.number().int().min(0).max(20);
const paperFields = { title: z.string().trim().min(1).max(160), subject: z.string().trim().max(80).optional(), durationMin: z.number().int().min(5).max(360), totalMarks: z.number().int().min(1).max(500) };
const question = z.object({
  id: z.string().min(1).max(64), type: qType, prompt: z.string().max(2000), options: z.array(z.string().max(300)).max(8).optional(), answer: z.string().max(3000),
  rubric: z.string().max(1500).optional(), marks: z.number(), difficulty: z.enum(["easy", "medium", "hard"]), tests: z.string().max(200),
  source: z.object({ documentId: id, sectionId: z.number().int().min(0), heading: z.string().max(200), quote: z.string().max(600) }).nullable(), flags: z.array(z.string().max(40)).max(10),
});
const draftWith = (c: C) => {
  const meta = { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId };
  const h = createHarness(c.env as never, { sink: d1RunSink(makeDb(c.env.DB)) });
  return (input: Parameters<typeof h.draftQuestions>[0]) => h.draftQuestions(input, meta);
};
const paperLimit = async (c: C) => { if (await rateLimited(c.env, `test_draft:${c.get("actor").userId}`)) throw new RateLimited("rate_limited", 60); };
api.get("/tests", async (c) => c.json(await papers(c).list(c.req.query("classId") ? id.parse(c.req.query("classId")) : undefined)));
api.post("/tests", async (c) => c.json(await papers(c).create(await body(c, z.object({ classId: id, ...paperFields }))), 201));
api.get("/tests/:id", async (c) => c.json(await papers(c).get(param(c, "id"))));
api.put("/tests/:id", async (c) => c.json(await papers(c).update(param(c, "id"), await body(c, z.object({ version: z.number().int(), ...paperFields, questions: z.array(question).max(60) })))));
api.post("/tests/:id/draft", async (c) => {
  await paperLimit(c); // each draft runs the model
  const r = await body(c, z.object({ version: z.number().int(), documentId: id, sectionIds: z.array(z.number().int().min(0)).min(1).max(8),
    mix: z.object({ mcq: count, true_false: count, fill: count, short: count, long: count }).partial(), marksEach: z.object({ mcq: count, true_false: count, fill: count, short: count, long: count }).partial().optional() }));
  return c.json(await papers(c).draft(param(c, "id"), r, draftWith(c)));
});
api.post("/tests/:id/questions/:qid/redraft", async (c) => {
  await paperLimit(c);
  const { version } = await body(c, z.object({ version: z.number().int() }));
  return c.json(await papers(c).redraft(param(c, "id"), param(c, "qid"), version, draftWith(c)));
});
api.post("/tests/:id/publish", async (c) => {
  const target = z.object({ kind: z.enum(["class", "group", "student"]), id });
  const r = await body(c, z.object({ version: z.number().int(), dueAt: z.string().datetime({ offset: true }), targets: z.array(target).max(200).optional(), audienceHash: z.string().max(128).optional() }));
  return c.json(await papers(c).publish(param(c, "id"), r, c.var.repo));
});

// ---------- school document library (#80) ----------
// Publish an uploaded document to staff, the school or a class; ask questions answered from what the asker may see,
// with sources that open at the cited section. Library rules live in ./library.
const lib = (c: C) => library(makeDb(c.env.DB), c.var.actor, { correlationId: c.get("correlationId"), files: c.env.FILES });
const libraryCreate = z.object({ documentId: id, title: z.string().trim().min(1).max(160), kind: z.enum(["policy", "material"]),
  audience: z.enum(["staff", "school", "class"]), classId: id.optional(), seriesId: id.optional() });
api.get("/library", async (c) => c.json(await lib(c).list(z.string().max(100).optional().parse(c.req.query("q")))));
api.post("/library", async (c) => c.json(await lib(c).create(await body(c, libraryCreate)), 201));
api.post("/library/:id/publish", async (c) => {
  const meta = { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId, sink: d1RunSink(makeDb(c.env.DB)) };
  return c.json(await lib(c).publish(param(c, "id"), (documentId) => c.var.repo.extractDocument(documentId, (file) => toText(c.env.AI as never, file, meta))));
});
api.get("/library/:id/sections/:sectionId", async (c) => c.json(await lib(c).section(param(c, "id"), z.coerce.number().int().min(0).max(10_000).parse(c.req.param("sectionId")))));
api.get("/library/:id/file", async (c) => {
  const f = await lib(c).file(param(c, "id"));
  const ext = ({ "application/pdf": ".pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "text/plain": ".txt", "text/markdown": ".md" } as Record<string, string>)[f.mime] ?? "";
  const name = f.name.slice(0, 100) + ext; // an ASCII fallback, and the real (possibly Hindi) title for browsers that read filename*
  return new Response(f.body, { headers: { "content-type": f.mime, "content-disposition": `attachment; filename="${name.replace(/[^\w .-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`, "x-content-type-options": "nosniff" } });
});
api.post("/library/ask", async (c) => {
  await limit(c, "library"); // each question may run the model
  const { question } = await body(c, z.object({ question: z.string().trim().min(3).max(500) }));
  const meta = { correlationId: c.get("correlationId"), schoolId: c.get("actor").schoolId };
  const h = createHarness(c.env as never, { sink: d1RunSink(makeDb(c.env.DB)) });
  return c.json(await lib(c).ask(question, (q) => h.answerFromLibrary(q, meta)));
});

// ---------- lessons and class notes ----------
api.post("/lessons", async (c) => c.json(await c.var.repo.openLesson(await body(c, z.object({ slotId: id, date }))), 201));
api.post("/lessons/:id/complete", async (c) => c.json(await c.var.repo.completeLesson(param(c, "id"), await body(c, z.object({
  status: z.enum(["completed", "partial", "not_held"]), topic: z.string().trim().max(200).optional(), notesDocumentId: id.optional(), resolvedDoubtIds: z.array(id).max(50).optional(),
})))));
api.post("/lessons/:id/notes", async (c) => {
  const len = Number(c.req.header("content-length"));
  if (!len) throw new ValidationError("content_length_required");
  if (len > MAX_UPLOAD_BODY) throw new ValidationError("too_large");
  const form = await new Response(await c.req.arrayBuffer(), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData()
    .catch(() => { throw new ValidationError("expected multipart/form-data"); });
  const file = form.get("file");
  if (!(file instanceof File)) throw new ValidationError("file required");
  return c.json(await c.var.repo.attachNotes(param(c, "id"), { bytes: await file.arrayBuffer() }), 201);
});
api.get("/lessons", async (c) => c.json(await c.var.repo.listLessons(z.object({ classId: id, from: date.optional(), to: date.optional() }).parse(c.req.query()))));
api.get("/classes/:id/notes", async (c) => c.json(await c.var.repo.classNotes(param(c, "id"))));

// ---------- doubts ----------
const doubtState = z.enum(["open", "acknowledged", "answered", "scheduled", "resolved"]);
api.post("/doubts", async (c) => {
  const d = await c.var.repo.createDoubt(await body(c, z.object({
    assignmentId: id.optional(), questionRef: z.string().trim().max(120).optional(), chapterRef: z.string().trim().max(120).optional(),
    documentId: id.optional(), body: z.string().trim().min(1).max(4000),
  })));
  // Index the question for "similar questions"; a failure only means it isn't suggested yet.
  const text = [d.assignmentTitle, d.questionRef, d.messages[0]?.body].filter(Boolean).join(" · ");
  const p = indexDoubt(c.env.AI as never, c.env.VECTORS as never, { schoolId: c.get("actor").schoolId, classId: d.classId, doubtId: d.id, text },
    { correlationId: c.get("correlationId"), sink: d1RunSink(makeDb(c.env.DB)) }).catch(() => null);
  try { c.executionCtx.waitUntil(p); } catch { await p; } // no execution context in tests
  return c.json(d, 201);
});
// Teacher only: earlier questions in the same class that read alike, each linking to its own thread.
api.get("/doubts/:id/similar", async (c) => {
  const d = await c.var.repo.getDoubt(param(c, "id"));
  if (c.get("actor").role === "student" || c.get("actor").role === "guardian") throw new ForbiddenError("role_lacks_action");
  const text = [d.assignmentTitle, d.questionRef, d.messages.find((m) => !m.internal)?.body].filter(Boolean).join(" · ");
  const hits = await similarDoubts(c.env.AI as never, c.env.VECTORS as never, { schoolId: c.get("actor").schoolId, classId: d.classId, doubtId: d.id, text },
    { correlationId: c.get("correlationId"), sink: d1RunSink(makeDb(c.env.DB)) }).catch(() => []);
  return c.json(await c.var.repo.similarFrom(d.classId, hits) satisfies T.SimilarDoubt[]);
});
// A spoken question, as text the student edits before sending. Nothing is stored: the audio is only transcribed.
const MAX_VOICE = 5 * 1024 * 1024;
api.post("/doubts/transcribe", async (c) => {
  if (c.get("actor").role !== "student") throw new ForbiddenError("role_lacks_action");
  await limit(c, "transcribe");
  const len = Number(c.req.header("content-length"));
  if (!len) throw new ValidationError("content_length_required");
  if (len > MAX_VOICE) throw new ValidationError("too_large");
  const form = await new Response(await c.req.arrayBuffer(), { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData()
    .catch(() => { throw new ValidationError("expected multipart/form-data"); });
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) throw new ValidationError("file required");
  const bytes = await file.arrayBuffer(), head = new Uint8Array(bytes.slice(0, 12));
  // Browsers record WebM (Chrome, Firefox) or MP4 (Safari); phones may send OGG or MP3.
  const webm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  if (!webm && !(sniffMime(head) ?? "").startsWith("audio/") && sniffMime(head) !== "video/mp4") throw new ValidationError("not an audio recording");
  const { schoolId } = c.get("actor");
  try {
    const { text } = await transcribe(c.env.AI as never, bytes, { correlationId: c.get("correlationId"), schoolId, sink: d1RunSink(makeDb(c.env.DB)) });
    return c.json({ text } satisfies T.TranscribeRes);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new UpstreamError("transcription_failed");
  }
});
api.get("/doubts", async (c) => c.json(await c.var.repo.listDoubts(z.object({ classId: id.optional(), assignmentId: id.optional(), state: doubtState.optional(), groupId: id.optional() }).parse(c.req.query()))));
api.get("/doubts/:id", async (c) => c.json(await c.var.repo.getDoubt(param(c, "id"))));
api.post("/doubts/:id/messages", async (c) => c.json(await c.var.repo.replyDoubt(param(c, "id"), await body(c, z.object({ body: z.string().trim().min(1).max(4000), internal: z.boolean().optional() }))), 201));
api.post("/doubts/:id/transition", async (c) => c.json(await c.var.repo.transitionDoubt(param(c, "id"), await body(c, z.object({
  event: z.enum(["acknowledge", "schedule", "resolve", "reopen"]), scheduledFor: date.optional(), lessonId: id.optional(),
})))));
api.post("/doubt-groups", async (c) => c.json(await c.var.repo.groupDoubts(await body(c, z.object({ title: z.string().trim().min(1).max(120), assignmentId: id.optional(), doubtIds: z.array(id).min(1).max(100) }))), 201));

// ---------- attendance ----------
const attStatus = z.enum(["present", "absent", "late", "leave"]);
const note = z.string().trim().max(300).optional();
api.post("/attendance/students", async (c) => c.json(await c.var.repo.markStudents(await body(c, z.object({
  classId: id, date, status: attStatus.optional(), exceptions: z.array(z.object({ studentId: id, status: attStatus, note })).max(200).optional(), only: z.boolean().optional(),
}))), 201));
api.post("/attendance/teachers", async (c) => c.json(await c.var.repo.markTeachers(await body(c, z.object({
  date, entries: z.array(z.object({ teacherId: id, status: attStatus, note })).min(1).max(200),
}))), 201));
const attQuery = (c: C) => z.object({
  kind: z.enum(["student", "teacher"]), from: date.optional(), to: date.optional(), gradeId: id.optional(), classId: id.optional(),
  teacherId: id.optional(), studentId: id.optional(), status: attStatus.optional(),
}).parse(c.req.query());
api.get("/attendance", async (c) => c.json(await c.var.repo.listAttendance(attQuery(c))));
api.get("/attendance/summary", async (c) => c.json(await c.var.repo.attendanceSummary(attQuery(c))));
api.get("/attendance/concerns", async (c) => c.json(await c.var.repo.attendanceConcerns(z.object({ kind: z.enum(["student", "teacher"]), classId: id.optional(), date: date.optional() }).parse(c.req.query()))));

api.post("/cover", async (c) => c.json(await c.var.repo.requestLeave(await body(c, z.object({ date, teacherId: id.optional() }))), 201));
api.get("/cover", async (c) => c.json(await c.var.repo.listCover(date.parse(c.req.query("date")))));
api.get("/attendance/missing", async (c) => c.json(await c.var.repo.missingMarks(date.parse(c.req.query("date")))));
api.post("/room-changes", async (c) => {
  const change = await c.var.repo.changeRoom(await body(c, z.object({ slotId: id, date, roomId: id })));
  await notifyRoom(c.env, c.var.actor.schoolId, change, c.get("correlationId")).catch(chatFailed("room_notify"));
  return c.json(change, 201);
});
api.get("/me/day", async (c) => c.json(await c.var.repo.myDay(date.parse(c.req.query("date")))));
api.post("/cover/:id/respond", async (c) => c.json(await c.var.repo.respondCover(param(c, "id"), await body(c, z.object({ accept: z.boolean(), reason: z.string().max(200).optional() })))));
// ---------- data & privacy (#89) ----------
api.get("/privacy", async (c) => c.json(await c.var.repo.privacyOverview()));
api.post("/privacy/holds", async (c) => { const r = await body(c, z.object({ category: z.string().max(40), reason: z.string().max(200) })); return c.json(await c.var.repo.holdRetention(r.category, r.reason), 201); });
api.post("/privacy/holds/:id/release", async (c) => { await c.var.repo.releaseHold(param(c, "id")); return c.body(null, 204); });
api.post("/privacy/cleanup", async (c) => c.json(await c.var.repo.previewCleanup(), 201));
api.post("/privacy/exports", async (c) => c.json(await c.var.repo.previewExport((await body(c, z.object({ studentId: id }))).studentId), 201));
api.post("/privacy/offboard", async (c) => c.json(await c.var.repo.previewOffboard((await body(c, z.object({ userId: id }))).userId), 201));
api.post("/privacy/jobs/:id/run", async (c) => c.json(await c.var.repo.runDataJob(param(c, "id"))));
api.get("/privacy/jobs/:id/download", async (c) => {
  const f = await c.var.repo.downloadExport(param(c, "id"));
  return c.body(f.body, 200, { "content-type": "application/json", "content-disposition": `attachment; filename="${f.name}"`, "cache-control": "no-store" });
});
api.post("/cover/:id/assign", async (c) => {
  const cover = await c.var.repo.assignCover(param(c, "id"), (await body(c, z.object({ coverTeacherId: id }))).coverTeacherId);
  await notifyCover(c.env, c.var.actor.schoolId, cover.id, c.get("correlationId")).catch(chatFailed("cover_notify"));
  return c.json(cover);
});

