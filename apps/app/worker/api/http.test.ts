/// <reference types="node" />
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { loadSeed, testDb } from "./test-db";
import { api } from "./index";
import { policyFor, reminderSweep } from "../jobs/reminders";
import type { AssignmentSummary, GuardianChild, Me, TraceWhy, Whereabouts } from "./types";

// The real Hono API over the seeded D1: Better Auth sign-in, cookie session, scoped endpoints.
// Every test gets its own freshly seeded database, so no test depends on another's writes or on order.
// Each one starts Miniflare and signs in with scrypt, about a second apiece, hence the generous timeouts.
const SLOW = { timeout: 20_000 };
let env: Awaited<ReturnType<typeof testDb>>;
let bindings: Record<string, unknown>;
beforeEach(async () => {
  env = await testDb();
  await loadSeed(env.d1);
  bindings = {
    DB: env.d1, FILES: env.files, APP_URL: "http://localhost:5173", BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-1234",
    SCHOOL_LIVE: { idFromName: () => "x", get: () => ({ broadcast: async () => {} }) },
  };
}, 30_000);
afterEach(async () => { await env.mf.dispose(); }, 30_000);

const app = new Hono().route("/api", api); // mounted as worker/index.ts mounts it
const call = (path: string, init: RequestInit = {}) => app.request(`/api${path}`, init, bindings);
async function signIn(email: string) {
  const r = await call("/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "hallpass-demo" }) });
  expect(r.status).toBe(200);
  return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("HTTP API on the seed", SLOW, () => {
  it("refuses without a session, as problem+json", async () => {
    const r = await call("/me");
    expect(r.status).toBe(401);
    expect(r.headers.get("content-type")).toContain("application/problem+json");
    expect(await r.json()).toMatchObject({ code: "unauthenticated" });
  });

  it("signs a seeded teacher in and serves their scoped data", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const me = (await (await call("/me", { headers: { cookie } })).json()) as Me;
    expect(me).toMatchObject({ user: { role: "teacher", locationOptIn: false }, school: { name: "Lodha World School", timezone: "Asia/Kolkata", dutyStart: "07:30", dutyEnd: "14:00" } });
    expect(me.classIds).toEqual(["cls_7b"]);
    const t = (await (await call("/tracker?at=2026-12-07T09:20:00%2B05:30", { headers: { cookie } })).json()) as Whereabouts[];
    expect(t.find((w) => w.teacherId === "usr_rao")).toMatchObject({ status: "in_class", roomId: "rm_7b", source: "timetable" });
  });

  it("signs the seeded coordinator in with Grades 7 and 8", async () => {
    const me = (await (await call("/me", { headers: { cookie: await signIn("coord@hallpass.test") } })).json()) as Me;
    expect(me.user.role).toBe("coordinator");
    expect(me.classIds.sort()).toEqual(["cls_7b", "cls_8a"]);
    expect(me.teacherIds.sort()).toEqual(["usr_das", "usr_khan", "usr_rao"]);
  });

  it("denies a student the tracker and blocks cross-site writes", async () => {
    const cookie = await signIn("riya@hallpass.test");
    expect((await call("/tracker", { headers: { cookie } })).status).toBe(403);
    const r = await call("/work/wi_riya_fr/transition", { method: "POST", headers: { cookie, origin: "https://evil.test", "content-type": "application/json" }, body: JSON.stringify({ event: "stuck" }) });
    expect(r.status).toBe(403);
    const ok = await call("/work/wi_riya_fr/transition", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ event: "stuck", reason: "Q3" }) });
    expect(await ok.json()).toMatchObject({ state: "blocked" });
  });

  it("stores a demo request with an audit row that holds no name or phone", async () => {
    const bad = await call("/demo-requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "A", school: "S", role: "teacher", phone: "nope", turnstileToken: "x" }) });
    expect(bad.status).toBe(400);
    const r = await call("/demo-requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Kavya Rao", school: "Sunrise Public School", role: "principal", phone: "+91 98450 12345", email: "", turnstileToken: "x" }) });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    expect(await env.d1.prepare("SELECT school FROM demo_requests WHERE id = ?").bind(id).first()).toEqual({ school: "Sunrise Public School" });
    const audit = await env.d1.prepare("SELECT detail FROM audit_events WHERE resource_id = ?").bind(id).first<{ detail: string }>();
    expect(audit!.detail).not.toMatch(/Kavya|98450/);
  });

  it("registers a new school and signs the admin in", async () => {
    const r = await call("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ schoolName: "New School", adminName: "Head", email: "head@new.test", password: "longenough1", turnstileToken: "x" }) });
    expect(r.status).toBe(201);
    const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const me = (await (await call("/me", { headers: { cookie } })).json()) as Me;
    expect(me).toMatchObject({ user: { role: "admin" }, school: { name: "New School" } });
    expect(await (await call("/classes", { headers: { cookie } })).json()).toEqual([]);
  });
});

describe("Published reminder policy", () => {
  const post = (cookie: string, value: unknown) => ({ method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(value) });
  it("publishes a version consumed by reminders, with a scoped audit trail and stale-version protection", async () => {
    const cookie = await signIn("admin@hallpass.test");
    const versions = await (await call("/policies", { headers: { cookie } })).json() as { version: number }[];
    const policy = { baseVersion: versions[0]!.version, quietStart: "20:30", quietEnd: "07:30", telegramReminders: false,
      ladder: { firstNudgeH: 36, secondNudgeH: 12, guardianOverdueH: 48, guardianBlockedH: 24, guardian: false } };
    const { baseVersion, ...settings } = policy;
    const preview = await call("/policies/preview", post(cookie, { document: JSON.stringify(settings) }));
    expect(await preview.json()).toEqual(settings);
    expect((await call("/policies/preview", post(cookie, { document: "{}" }))).status).toBe(400);
    const before = await (await call("/policies", { headers: { cookie } })).json();
    expect(before).toEqual(versions);
    const response = await call("/policies", post(cookie, policy));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ version: policy.baseVersion + 1, quietStart: "20:30" });
    expect((await call("/policies", post(cookie, policy))).status).toBe(409);
    const receipt = await env.d1.prepare("SELECT correlation_id FROM audit_events WHERE action = 'policy.published'").first<{ correlation_id: string }>();
    const trace = await (await call(`/audit?correlationId=${receipt!.correlation_id}`, { headers: { cookie } })).json();
    expect(trace).toMatchObject([{ actorId: "usr_admin", action: "policy.published", outcome: "ok" }]);
    expect(await env.d1.prepare("SELECT json_extract(ladder, '$.secondNudgeH') AS step, json_extract(ladder, '$.telegramReminders') AS telegram FROM policies WHERE school_id = 'sch_demo' ORDER BY version DESC LIMIT 1").first()).toEqual({ step: 12, telegram: 0 });
    const runtime = { DB: env.d1 } as unknown as Env;
    expect(await policyFor(runtime, "sch_demo")).toMatchObject({ quietStart: "20:30", telegramReminders: false, ladder: { secondNudgeH: 12 } });
    expect(await reminderSweep(runtime, Date.now(), "sch_demo")).toEqual({ decisions: 0, sent: 0, skipped: 0 });
    const student = await signIn("riya@hallpass.test");
    expect((await call("/policies", { headers: { cookie: student } })).status).toBe(403);
    expect((await call("/policies/preview", post(student, { document: JSON.stringify(settings) }))).status).toBe(403);
  });
});

describe("Idempotency-Key", SLOW, () => {
  const json = (cookie: string, key: string, body: unknown) => {
    const text = JSON.stringify(body);
    return { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": key, "content-length": String(text.length) }, body: text };
  };

  it("replays a repeated submission instead of storing it twice", { timeout: 40_000 }, async () => {
    const cookie = await signIn("riya@hallpass.test");
    const key = `sub-${crypto.randomUUID()}`; // unique per run
    const send = () => {
      const form = new FormData();
      form.set("text", "my answers");
      return call("/work/wi_riya_fr/submissions", { method: "POST", headers: { cookie, "idempotency-key": key, "content-length": "200" }, body: form });
    };
    // Bodies go into the failure messages: this test has failed rarely under full-suite load, cause not yet seen.
    const first = await send();
    expect(first.status, await first.clone().text()).toBe(201);
    const again = await send();
    expect(again.status, await again.clone().text()).toBe(201);
    expect(again.headers.get("idempotent-replayed"), `${again.status} ${await again.clone().text()}`).toBe("true");
    expect(await again.json()).toEqual(await first.json());
    expect(await env.d1.prepare("SELECT count(*) AS n FROM submissions WHERE work_item_id = 'wi_riya_fr'").first()).toEqual({ n: 1 });
  });

  it("rejects the same key with a different body, and keys are per user and route", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const a = { classId: "cls_7b", title: "Idem test", instructions: "x", dueAt: "2026-12-20T10:00:00+05:30" };
    const first = await call("/assignments", json(cookie, "asg-key-0001", a));
    expect(first.status).toBe(201);
    expect((await call("/assignments", json(cookie, "asg-key-0001", a))).headers.get("idempotent-replayed")).toBe("true");
    const other = await call("/assignments", json(cookie, "asg-key-0001", { ...a, title: "Changed" }));
    expect(other.status).toBe(422);
    expect(await other.json()).toMatchObject({ code: "idempotency_key_reused" });
    expect(await env.d1.prepare("SELECT count(*) AS n FROM assignments WHERE title = 'Idem test'").first()).toEqual({ n: 1 });
    const das = await signIn("das@hallpass.test");
    expect((await call("/assignments", json(das, "asg-key-0001", { ...a, classId: "cls_8a" }))).status).toBe(201); // same key, another user
  });

  it("replays registration without creating a second school", async () => {
    const body = { schoolName: "Idem School", adminName: "Head", email: "idem@new.test", password: "longenough1", turnstileToken: "x" };
    const text = JSON.stringify(body);
    const send = () => call("/register", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "reg-key-0001", "content-length": String(text.length) }, body: text });
    const first = await send();
    const again = await send();
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    expect(await env.d1.prepare("SELECT count(*) AS n FROM schools WHERE name = 'Idem School'").first()).toEqual({ n: 1 });
  });

  it("refuses a keyed write with no Content-Length, frees the key after a conflict, and recovers an abandoned claim", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const noLen = await call("/assignments", { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": "nolen-key-01" }, body: "{}" });
    expect(noLen.status).toBe(400);
    // A 409 is not stored: the same key runs again.
    const t1 = await call("/assignments/asg_fractions/transition", json(cookie, "conf-key-001", { event: "approve" }));
    expect(t1.status).toBe(409);
    expect((await call("/assignments/asg_fractions/transition", json(cookie, "conf-key-001", { event: "approve" }))).headers.get("idempotent-replayed")).toBeNull();
    // A claim left pending by a dead request blocks for ten minutes only.
    await env.d1.prepare("INSERT INTO idempotency_keys (scope, route, key, body_hash, token, created_at) VALUES ('usr_rao', 'POST /api/assignments', 'stale-key-01', 'x', 'dead', ?)").bind(Date.now() - 11 * 60_000).run();
    const a = { classId: "cls_7b", title: "After stale", instructions: "x", dueAt: "2026-12-20T10:00:00+05:30" };
    expect((await call("/assignments", json(cookie, "stale-key-01", a))).status).toBe(201);
  });

  it("never stores or replays an invite code", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const a = await call("/invites", json(cookie, "inv-key-0001", { role: "student", studentId: "stu_aarav" }));
    const b = await call("/invites", json(cookie, "inv-key-0001", { role: "student", studentId: "stu_aarav" }));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.headers.get("idempotent-replayed")).toBeNull();
    const [ca, cb] = [((await a.json()) as { code: string }).code, ((await b.json()) as { code: string }).code];
    expect(ca).not.toBe(cb);
    const stored = await env.d1.prepare("SELECT count(*) AS n FROM idempotency_keys WHERE response LIKE ? OR response LIKE ?").bind(`%${ca}%`, `%${cb}%`).first();
    expect(stored).toEqual({ n: 0 });
  });

  it("replays a repeated demo request", async () => {
    const body = { name: "Kavya Rao", school: "Sunrise Public School", role: "principal", phone: "+91 98450 12345", turnstileToken: "x" };
    const text = JSON.stringify(body);
    const send = () => call("/demo-requests", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "demo-key-001", "content-length": String(text.length) }, body: text });
    const first = await send();
    const again = await send();
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const { id } = (await first.json()) as { id: string };
    expect((await again.json()) as { id: string }).toEqual({ id });
  });
});

describe("guardian and assignment views", SLOW, () => {
  it("gives a guardian the plain projection only", async () => {
    const cookie = await signIn("sunita@hallpass.test");
    const w = (await (await call("/work/wi_riya_dec", { headers: { cookie } })).json()) as Record<string, unknown>;
    expect(w).toMatchObject({ view: "guardian", childFirstName: "Riya", title: "Decimals practice", state: "revision_requested" });
    expect(Object.keys(w)).not.toEqual(expect.arrayContaining(["blockedReason"]));
    expect(JSON.stringify(w)).not.toMatch(/Sharma|line up the decimal|Done all 15/);
    expect((await call("/work/wi_riya_dec/submissions", { headers: { cookie } })).status).toBe(403);
    expect((await call("/work/wi_aarav_fr", { headers: { cookie } })).status).toBe(403);
    expect(((await (await call("/guardian/children", { headers: { cookie } })).json()) as GuardianChild[]).sort((a, b) => a.studentId.localeCompare(b.studentId))).toEqual([
      { studentId: "stu_riya", firstName: "Riya", classId: "cls_7b", className: "7-B" },
      { studentId: "stu_meera", firstName: "Meera", classId: "cls_8a", className: "8-A" },
    ].sort((a, b) => a.studentId.localeCompare(b.studentId)));
    expect((await call("/guardian/children", { headers: { cookie: await signIn("rao@hallpass.test") } })).status).toBe(403);
  });

  it("hides unpublished work from guardians", async () => {
    await env.d1.prepare("INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wi_riya_draft', 'sch_demo', 'asg_ratios', 'stu_riya', 'assigned')").run();
    const cookie = await signIn("sunita@hallpass.test");
    expect((await call("/work/wi_riya_draft", { headers: { cookie } })).status).toBe(404);
  });

  it("names who created each assignment", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const list = (await (await call("/assignments?classId=cls_7b", { headers: { cookie } })).json()) as AssignmentSummary[];
    expect(list.find((a) => a.id === "asg_fractions")!.createdBy).toEqual({ id: "usr_rao", name: "Ms. Rao" });
  });
});

describe("why did this happen", SLOW, () => {
  it("explains a chain for an admin and names the denied step as deciding", async () => {
    const rao = await signIn("rao@hallpass.test");
    const text = JSON.stringify({ classId: "cls_8a", title: "Not mine", instructions: "x", dueAt: "2026-12-20T10:00:00+05:30" });
    const denied = await call("/assignments", { method: "POST", headers: { cookie: rao, "content-type": "application/json" }, body: text });
    expect(denied.status).toBe(403);
    const cid = denied.headers.get("x-correlation-id")!;
    const row = await env.d1.prepare("SELECT id FROM audit_events WHERE correlation_id = ? AND outcome = 'denied'").bind(cid).first<{ id: string }>();
    const admin = await signIn("admin@hallpass.test");
    const r = await call(`/trace/${cid}/why`, { headers: { cookie: admin } });
    expect(r.status).toBe(200);
    const why = (await r.json()) as TraceWhy;
    expect(why.decidingEventId).toBe(row!.id);
    expect(["model", "template"]).toContain(why.source);
    expect(why.text.length).toBeGreaterThan(0);
    expect((await call(`/trace/${cid}/why`, { headers: { cookie: rao } })).status).toBe(403);
    expect((await call("/trace/no-such-chain/why", { headers: { cookie: admin } })).status).toBe(404);
  });

  it("does not explain another school's chain", async () => {
    const reg = await call("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ schoolName: "Other School", adminName: "Head", email: "head@other.test", password: "longenough1", turnstileToken: "x" }) });
    const cid = reg.headers.get("x-correlation-id")!;
    const admin = await signIn("admin@hallpass.test");
    expect((await call(`/trace/${cid}/why`, { headers: { cookie: admin } })).status).toBe(404);
  });
});

describe("parent language and translations", SLOW, () => {
  const post = (cookie: string, body: unknown) => {
    const text = JSON.stringify(body);
    return call("/translations", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: text });
  };

  it("lets a user pick one of the school's languages", async () => {
    const cookie = await signIn("sunita@hallpass.test");
    const patch = (locale: string) => call("/me", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ locale }) });
    expect((await patch("hi")).status).toBe(204);
    expect(((await (await call("/me", { headers: { cookie } })).json()) as Me).user.locale).toBe("hi");
    expect((await patch("fr")).status).toBe(400); // not one of the school's languages
  });

  it("translates only values on the parent's own children's pages, by reference", async () => {
    const cookie = await signIn("sunita@hallpass.test");
    const r = await post(cookie, { locale: "hi", refs: [
      { kind: "assignment", id: "asg_fractions" }, // Riya's
      { kind: "assignment", id: "asg_algebra" }, // Meera's
      { kind: "assignment", id: "asg_ratios" }, // a draft: no child has it
      { kind: "feedback", id: "fb_riya_dec" }, // guardians never see feedback text
      { kind: "assignment", id: "nope" },
    ] });
    expect(r.status).toBe(200);
    const out = (await r.json()) as Record<string, string>;
    expect(Object.keys(out).sort()).toEqual(["assignment:asg_algebra", "assignment:asg_fractions"]);
    expect(Object.values(out).every((v) => typeof v === "string" && v.length > 0)).toBe(true);
    expect((await post(await signIn("rao@hallpass.test"), { locale: "hi", refs: [{ kind: "assignment", id: "asg_fractions" }] })).status).toBe(403);
  });

  it("returns the English for English, and once the school's daily AI cap is spent", async () => {
    const cookie = await signIn("sunita@hallpass.test");
    const refs = [{ kind: "assignment", id: "asg_fractions" }];
    expect(await (await post(cookie, { locale: "en", refs })).json()).toEqual({ "assignment:asg_fractions": "Fractions worksheet" });
    await env.d1.prepare("INSERT INTO ai_runs (id, school_id, correlation_id, task, model, prompt_version, cost_usd, ok, cache_hit, at) VALUES ('run1', 'sch_demo', 'c', 'translate', 'm', 'v', 5, 1, 0, ?)").bind(Date.now()).run();
    expect(await (await post(cookie, { locale: "hi", refs })).json()).toEqual({ "assignment:asg_fractions": "Fractions worksheet" });
  });
});


describe("assignment audience", { timeout: 45_000 }, () => { // three scrypt sign-ins per test
  const send = (cookie: string, path: string, method: string, body?: unknown) =>
    call(path, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const publish = async (cookie: string, body: Record<string, unknown>) => {
    const r = await send(cookie, "/assignments", "POST", { classId: "cls_7b", title: "Targeted", instructions: "x", dueAt: "2026-12-20T10:00:00+05:30", ...body });
    expect(r.status, await r.clone().text()).toBe(201);
    const { id } = (await r.json()) as AssignmentSummary;
    for (const event of ["submit", "approve"]) expect((await send(cookie, `/assignments/${id}/transition`, "POST", { event })).status).toBe(200);
    return id;
  };
  const items = async (id: string) => (await env.d1.prepare("SELECT student_id AS s FROM work_items WHERE assignment_id = ? ORDER BY s").bind(id).all()).results.map((r) => r.s);

  it("overlapping groups give one work item per student, and a later group edit changes nothing already set", async () => {
    const rao = await signIn("rao@hallpass.test");
    const g1 = (await (await send(rao, "/classes/cls_7b/groups", "POST", { name: "Both", studentIds: ["stu_riya", "stu_aarav"] })).json()) as { id: string };
    const g2 = (await (await send(rao, "/classes/cls_7b/groups", "POST", { name: "Riya", studentIds: ["stu_riya"] })).json()) as { id: string };
    const targets = [{ kind: "group", id: g1.id }, { kind: "group", id: g2.id }, { kind: "student", id: "stu_riya" }];
    const p = (await (await send(rao, "/assignments/preview", "POST", { classId: "cls_7b", targets })).json()) as { recipients: number; audienceHash: string };
    expect(p.recipients).toBe(2);
    const id = await publish(rao, { targets, audienceHash: p.audienceHash });
    expect(await items(id)).toEqual(["stu_aarav", "stu_riya"]);
    expect((await send(rao, `/groups/${g1.id}`, "PUT", { name: "Both", studentIds: ["stu_riya"] })).status).toBe(200);
    expect(await items(id)).toEqual(["stu_aarav", "stu_riya"]);
    const listed = (await (await send(rao, "/classes/cls_7b/groups", "GET")).json()) as { id: string; inUse: number }[];
    expect(listed.find((g) => g.id === g1.id)?.inUse).toBe(1);
  });

  it("an unselected classmate gets 404 on the assignment; the recipient sees only their own work", async () => {
    const rao = await signIn("rao@hallpass.test");
    const id = await publish(rao, { targets: [{ kind: "student", id: "stu_riya" }] });
    expect((await call(`/assignments/${id}`, { headers: { cookie: await signIn("aarav@hallpass.test") } })).status).toBe(404);
    const mine = await call(`/assignments/${id}`, { headers: { cookie: await signIn("riya@hallpass.test") } });
    expect(mine.status).toBe(200);
    expect(await mine.json()).toMatchObject({ targets: [], work: [{ studentId: "stu_riya" }] });
  });

  it("a stale preview gets 409 with the new audience", async () => {
    const rao = await signIn("rao@hallpass.test");
    const g = (await (await send(rao, "/classes/cls_7b/groups", "POST", { name: "Small", studentIds: ["stu_riya"] })).json()) as { id: string };
    const targets = [{ kind: "group", id: g.id }];
    const before = (await (await send(rao, "/assignments/preview", "POST", { classId: "cls_7b", targets })).json()) as { audienceHash: string };
    await send(rao, `/groups/${g.id}`, "PUT", { name: "Small", studentIds: ["stu_riya", "stu_aarav"] });
    const r = await send(rao, "/assignments", "POST", { classId: "cls_7b", title: "Stale", instructions: "x", dueAt: "2026-12-20T10:00:00+05:30", targets, audienceHash: before.audienceHash });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: "audience_changed", before: before.audienceHash, after: { recipients: 2 } });
  });

  it("keeps groups to staff of the class and members of the class", async () => {
    const das = await signIn("das@hallpass.test");
    expect((await send(das, "/classes/cls_7b/groups", "GET")).status).toBe(403);
    expect((await send(await signIn("riya@hallpass.test"), "/classes/cls_7b/groups", "GET")).status).toBe(403);
    const rao = await signIn("rao@hallpass.test");
    expect((await send(rao, "/classes/cls_7b/groups", "POST", { name: "Mixed", studentIds: ["stu_meera"] })).status).toBe(400);
    expect((await send(rao, "/classes/cls_7b/groups", "POST", { name: " ", studentIds: ["stu_riya"] })).status).toBe(400);
    expect((await send(rao, "/classes/cls_7b/groups", "POST", { name: "Empty", studentIds: [] })).status).toBe(400);
  });
});
