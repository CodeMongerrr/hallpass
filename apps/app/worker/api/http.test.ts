/// <reference types="node" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    // Family approval: turned off explicitly, then kept when a later publish leaves it out.
    const off = await call("/policies", post(cookie, { ...policy, baseVersion: policy.baseVersion + 1, ladder: { ...policy.ladder, guardianApproval: false } }));
    expect(await off.json()).toMatchObject({ ladder: { guardianApproval: false } });
    const kept = await call("/policies", post(cookie, { ...policy, baseVersion: policy.baseVersion + 2 }));
    expect(await kept.json()).toMatchObject({ version: policy.baseVersion + 3, ladder: { guardianApproval: false } });
    expect((await policyFor(runtime, "sch_demo")).ladder.guardianApproval).toBe(false);
    expect(await reminderSweep(runtime, Date.now(), "sch_demo")).toEqual({ decisions: 0, sent: 0, skipped: 0, byOutcome: { queued: {}, held_quiet: {}, waiting_approval: {}, no_destination: {} } });
    const student = await signIn("riya@hallpass.test");
    expect((await call("/policies", { headers: { cookie: student } })).status).toBe(403);
    expect((await call("/policies/preview", post(student, { document: JSON.stringify(settings) }))).status).toBe(403);
  });

  it("previews delivery without sending, and restores an older version as a new one", async () => {
    const cookie = await signIn("admin@hallpass.test");
    type P = { version: number; quietStart: string; quietEnd: string; telegramReminders: boolean; ladder: object };
    const [older] = await (await call("/policies", { headers: { cookie } })).json() as P[];
    const live = await (await call("/policies", post(cookie, { quietStart: "20:00", quietEnd: older!.quietEnd, telegramReminders: older!.telegramReminders, ladder: older!.ladder, baseVersion: older!.version }))).json() as P;
    const outbox = async () => (await env.d1.prepare("SELECT count(*) AS n FROM outbox").first<{ n: number }>())!.n;
    const before = await outbox();
    const sim = await (await call("/policies/simulate", post(cookie, { settings: { quietStart: "22:00", quietEnd: "06:00", telegramReminders: true, ladder: live!.ladder } }))).json() as { preview: boolean; baseVersion: number; cases: { key: string }[]; impact: Record<string, unknown> };
    expect(sim).toMatchObject({ preview: true, baseVersion: live!.version, impact: { openWork: expect.any(Number), queuedReminders: expect.any(Number) } });
    expect(sim.cases.map((c) => c.key)).toEqual(["quiet_hours", "blocked", "submitted", "guardian_opted_out"]);
    expect(await outbox()).toBe(before); // a preview sends nothing
    const restored = await call(`/policies/${older!.version}/restore`, post(cookie, { baseVersion: live!.version }));
    expect(restored.status).toBe(201);
    expect(await restored.json()).toMatchObject({ version: live!.version + 1, restoredFrom: older!.version, quietStart: older!.quietStart });
    const again = await call(`/policies/${older!.version}/restore`, post(cookie, { baseVersion: live!.version }));
    expect(again.status).toBe(409); // an outdated screen: one winner
    expect(((await again.json()) as { title: string }).title).toMatch(/newer version/);
    const audit = await env.d1.prepare("SELECT detail FROM audit_events WHERE action = 'policy.restored'").first<{ detail: string }>();
    expect(JSON.parse(audit!.detail)).toEqual({ version: live!.version + 1, fromVersion: older!.version });
    const student = await signIn("riya@hallpass.test");
    expect((await call("/policies/simulate", post(student, { settings: { quietStart: "22:00", quietEnd: "06:00", telegramReminders: true, ladder: live!.ladder } }))).status).toBe(403);
    expect((await call(`/policies/${older!.version}/restore`, post(student, { baseVersion: live!.version + 1 }))).status).toBe(403);
  });
});

// A sign-in used to return 500 now and then ("TypeError: unusable"): the route cloned the request to read the email, and
// Better Auth's own clone of the same request then found its body unusable. Many at once makes it show.
describe("sign-in", { timeout: 120_000 }, () => {
  it("never fails with a server error when many sign-ins arrive together", async () => {
    const one = () => call("/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "rao@hallpass.test", password: "hallpass-demo" }) });
    for (let round = 0; round < 4; round++) {
      const statuses = (await Promise.all(Array.from({ length: 12 }, one))).map((r) => r.status);
      expect(statuses.filter((x) => x !== 200)).toEqual([]);
    }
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
    // Each body is read exactly once, into a variable, and reused in the failure messages.
    const first = await send();
    const firstBody = await first.text();
    expect(first.status, firstBody).toBe(201);
    const again = await send();
    const againBody = await again.text();
    expect(again.status, againBody).toBe(201);
    expect(again.headers.get("idempotent-replayed"), `${again.status} ${againBody}`).toBe("true");
    expect(againBody).toBe(firstBody);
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
    // Each body is read once, straight after its request.
    const first = await send();
    const firstBody = await first.text();
    const again = await send();
    expect(again.status).toBe(201);
    expect(await again.text()).toBe(firstBody);
    expect(await env.d1.prepare("SELECT count(*) AS n FROM schools WHERE name = 'Idem School'").first()).toEqual({ n: 1 });
  });

  it("refuses a keyed write with no Content-Length, frees the key after a conflict, and recovers an abandoned claim", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const noLen = await call("/assignments", { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": "nolen-key-01" }, body: "{}" });
    expect(noLen.status).toBe(400);
    // A button that posts nothing (Content-Length: 0) still goes through, keyed.
    const admin = await signIn("admin@hallpass.test");
    const empty = await call("/reminders/preview", { method: "POST", headers: { cookie: admin, "idempotency-key": "empty-key-01", "content-length": "0" }, body: "" });
    expect(empty.status).toBe(200);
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

describe("Student timetable", () => {
  it("allows students to see their teachers' schedules without exposing other classes or locations", async () => {
    await env.d1.prepare("INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, end) VALUES ('tt_hidden', 'sch_demo', 'usr_rao', 'cls_8a', 'rm_8a', 'Maths', 1, '15:00', '15:30')").run();
    const student = await signIn("riya@hallpass.test");
    const mine = await (await call("/schedule", { headers: { cookie: student } })).json();
    expect(mine).toMatchObject({ periods: expect.arrayContaining([expect.objectContaining({ teacher: { id: "usr_rao", name: "Ms. Rao" }, className: "7-B" })]) });
    const teacher = await (await call("/schedule?teacherId=usr_rao", { headers: { cookie: student } })).json();
    expect(teacher).toMatchObject({ periods: expect.arrayContaining([expect.objectContaining({ id: "tt_hidden", className: null, roomName: null, subject: null })]) });
    expect((await call("/schedule?teacherId=usr_das", { headers: { cookie: student } })).status).toBe(404);
    const guardian = await signIn("sunita@hallpass.test");
    expect((await call("/schedule", { headers: { cookie: guardian } })).status).toBe(403);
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
    const detail = await call(`/audit?correlationId=${cid}`, { headers: { cookie: admin } });
    expect(await detail.json()).toMatchObject([{ actorName: "Ms. Rao", action: "assignment.create", outcome: "denied" }]);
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
    const detail = await call(`/audit?correlationId=${cid}`, { headers: { cookie: admin } });
    expect(await detail.json()).toEqual([]);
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


describe("activity paging", { timeout: 45_000 }, () => {
  it("returns only events older than before, and rejects a bad time", async () => {
    const rao = await signIn("rao@hallpass.test");
    for (const title of ["One", "Two", "Three"]) {
      await call("/assignments", { method: "POST", headers: { cookie: rao, "content-type": "application/json" }, body: JSON.stringify({ classId: "cls_7b", title, instructions: "x", dueAt: "2026-12-20T10:00:00+05:30" }) });
      await new Promise((r) => setTimeout(r, 5)); // distinct timestamps
    }
    const admin = await signIn("admin@hallpass.test");
    const all = (await (await call("/audit?limit=500", { headers: { cookie: admin } })).json()) as { at: string }[];
    expect(all.length).toBeGreaterThan(1);
    const cut = all[Math.floor(all.length / 2)]!.at;
    const older = (await (await call(`/audit?limit=500&before=${encodeURIComponent(cut)}`, { headers: { cookie: admin } })).json()) as { at: string }[];
    expect(older.every((e) => e.at < cut)).toBe(true);
    expect((await call("/audit?before=yesterday", { headers: { cookie: admin } })).status).toBe(400);
  });
});


describe("Roster CSV", () => {
  const post = (cookie: string, value: unknown) => ({ method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(value) });
  it("previews a scoped CSV and saves only the reviewed roster decisions", async () => {
    const cookie = await signIn("admin@hallpass.test");
    const csv = 'Student name,Class\nAarav Shah,7-B\nRiya Sharm,7-B\n"Kavya, Rao",7-B';
    const response = await call("/classes/cls_7b/roster/file", post(cookie, { csv }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ issues: [], rows: [
      { name: "Aarav Shah", match: "exact" },
      { name: "Riya Sharm", match: "near", candidates: [{ id: "stu_riya", name: "Riya Sharma" }] },
      { name: "Kavya, Rao", match: "none" },
    ] });
    const malformed = await call("/classes/cls_8a/roster/file", post(cookie, { csv }));
    expect(await malformed.json()).toMatchObject({ rows: [], issues: expect.any(Array) });
    const rows = [{ name: "Aarav Shah", decision: "skip" }, { name: "Riya Sharm", decision: { mergeInto: "stu_riya" } }, { name: "Kavya, Rao", decision: "new" }];
    const imported = await call("/classes/cls_7b/roster/commit", post(cookie, { rows }));
    expect(await imported.json()).toMatchObject({ created: 1, skipped: 1, merged: 1 });
    const repeated = await call("/classes/cls_7b/roster/commit", post(cookie, { rows: [rows[2]] }));
    expect(await repeated.json()).toMatchObject({ created: 0, skipped: 1 });
    const otherTeacher = await signIn("das@hallpass.test");
    expect((await call("/classes/cls_7b/roster/file", post(otherTeacher, { csv }))).status).toBe(403);
  });
});

describe("Roster source and review", SLOW, () => {
  const source = "/classes/cls_7b/roster/source";
  const post = (cookie: string, value: unknown) => {
    const body = JSON.stringify(value);
    return { method: "POST", headers: { cookie, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }, body };
  };

  async function upload(cookie: string, file: File, ai?: { run?: unknown; toMarkdown?: unknown }) {
    const form = new FormData();
    form.set("file", file);
    const encoded = new Response(form);
    const bytes = await encoded.arrayBuffer();
    return app.request(`/api${source}`, {
      method: "POST",
      headers: { cookie, "content-type": encoded.headers.get("content-type")!, "content-length": String(bytes.byteLength) },
      body: bytes,
    }, { ...bindings, AI: ai });
  }

  it("reads quoted CSV and spreadsheet paste without a document service or student writes", async () => {
    const cookie = await signIn("admin@hallpass.test");
    const csv = await upload(cookie, new File(['Student name,Class\n"Kavya, Rao",7-B'], "students.csv"));
    expect(csv.status).toBe(200);
    expect(await csv.json()).toMatchObject([{
      fromImage: false, guesses: ["name", "className"], rows: [{ source: "Row 2", cells: ["Kavya, Rao", "7-B"] }],
    }]);
    const tsv = "Student name\tRoom\nRiya Sharma\t7-B";
    for (const response of [await call(source, post(cookie, { text: tsv })), await upload(cookie, new File([tsv], "students.tsv"))]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{ guesses: ["name", null], rows: [{ cells: ["Riya Sharma", "7-B"] }] }]);
    }
    expect(await env.d1.prepare("SELECT id FROM students WHERE name = 'Kavya, Rao'").first()).toBeNull();
  });

  it("preserves separate office tables and checks access before reading a file", async () => {
    const toMarkdown = vi.fn(async (_file: { name: string; blob: Blob }) => ({
      format: "markdown",
      data: "# roster.xlsx\n\n## Class 7-B\n| Student name | Class |\n| --- | --- |\n| Aanya Rao | 7-B |\n| Student name | Guardian name |\n| --- | --- |\n| Kabir Shah | Rani Shah |",
    }));
    const admin = await signIn("admin@hallpass.test");
    const otherTeacher = await signIn("das@hallpass.test");
    const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
    const legacyExcel = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const word = new File([zip], "students.docx");
    expect((await upload(otherTeacher, word, { toMarkdown })).status).toBe(403);
    expect(toMarkdown).not.toHaveBeenCalled();
    for (const file of [word, new File([zip], "students.xlsx"), new File([zip], "students.ods"), new File([legacyExcel], "students.xls")]) {
      const response = await upload(admin, file, { toMarkdown });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([
        { label: "Class 7-B · Table 1", guesses: ["name", "className"], rows: [{ source: "Table 1, row 2", cells: ["Aanya Rao", "7-B"] }] },
        { guesses: ["name", "guardianName"], rows: [{ source: "Table 2, row 2", cells: ["Kabir Shah", "Rani Shah"] }] },
      ]);
    }
    expect(toMarkdown.mock.calls.map(([doc]) => doc.blob.type)).toEqual([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.oasis.opendocument.spreadsheet",
      "application/vnd.ms-excel",
    ]);
  });

  it("requires a recognizable image, keeps uncertain rows, and rejects truncated scan output", async () => {
    const answer = JSON.stringify({ rows: [{ name: "Aanya Rao", className: "7-B", guardianName: null, guardianPhone: null, unclear: true }] });
    const run = vi.fn(async (_model: string, _input: { image: string }) => ({ answer, finish_reason: "stop" }));
    const cookie = await signIn("admin@hallpass.test");
    const images = [
      new File([Uint8Array.from([0xff, 0xd8, 0xff])], "students.jpg"),
      new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "students.png"),
      new File(["RIFF0000WEBP"], "students.webp"),
    ];
    expect((await upload(cookie, new File(["not an image"], "students.jpg"), { run })).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
    for (const image of images) {
      const response = await upload(cookie, image, { run });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{
        fromImage: true, rows: [{ source: "Detected row 1", unclear: true, cells: ["Aanya Rao", "7-B", "", ""] }],
      }]);
    }
    expect(run.mock.calls.map(([, input]) => input.image.split(";")[0])).toEqual(["data:image/jpeg", "data:image/png", "data:image/webp"]);
    run.mockResolvedValueOnce({ answer, finish_reason: "length" });
    expect((await upload(cookie, images[0]!, { run })).status).toBe(400);
  });

  it("commits identical concurrent imports once with one guardian and accurate receipts", async () => {
    const cookie = await signIn("admin@hallpass.test");
    const rows = [{ name: "Aanya Rao", guardianName: "Kiran Rao", guardianPhone: "+919123456789", decision: "new" }];
    const results = await Promise.all(Array.from({ length: 2 }, () => call("/classes/cls_7b/roster/commit", post(cookie, { rows }))));
    const receipts = await Promise.all(results.map(async (response) => {
      expect(response.status).toBe(200);
      return await response.json() as { created: number; skipped: number; merged: number; correlationId: string };
    }));
    expect(receipts.map((receipt) => receipt.created).sort()).toEqual([0, 1]);
    expect(await env.d1.prepare("SELECT count(*) AS count FROM users WHERE phone = '9123456789'").first()).toEqual({ count: 1 });
    expect(await env.d1.prepare("SELECT count(*) AS count FROM student_guardians WHERE student_id IN (SELECT id FROM students WHERE name = 'Aanya Rao')").first()).toEqual({ count: 1 });
    for (const { correlationId, ...counts } of receipts) {
      const event = await env.d1.prepare("SELECT detail FROM audit_events WHERE correlation_id = ? AND action = 'roster.import'").bind(correlationId).first<{ detail: string }>();
      expect(JSON.parse(event!.detail)).toEqual(counts);
    }
  });

  it("flags rows from the wrong class, invalid guardian mobiles, and repeat rows before saving", async () => {
    const cookie = await signIn("admin@hallpass.test");
    const review = (rows: unknown[]) => call("/classes/cls_7b/roster/review", post(cookie, { rows }));
    const bad = await review([
      { name: "Aanya Rao", className: "8-A", guardianPhone: "123" },
      { name: "Kabir Shah" }, { name: "Kabir Shah" },
    ]);
    expect(await bad.json()).toMatchObject({ rows: [], issues: [
      { line: 1, question: expect.stringContaining("different class") },
      { line: 1, question: expect.stringContaining("mobile number") },
      { line: 3, question: expect.stringContaining("appears twice") },
    ] });
    const fixed = await review([{ name: "Aanya Rao", className: "Class 7-B" }, { name: "Riya Sharm" }]);
    expect(await fixed.json()).toMatchObject({ issues: [], rows: [
      { name: "Aanya Rao", match: "none" }, { name: "Riya Sharm", match: "near" },
    ] });
    expect(await env.d1.prepare("SELECT id FROM students WHERE name = 'Aanya Rao'").first()).toBeNull();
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
describe("briefs over HTTP", SLOW, () => {
  it("reads a pasted brief through the harness and leaves it for review, never published", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const text = JSON.stringify({ classId: "cls_7b", text: "Fractions worksheet for 7-B. Do Q1 to Q10. Hand in by Friday." });
    const r = await call("/briefs", { method: "POST", headers: { cookie, "content-type": "application/json", "content-length": String(text.length) }, body: text });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    const b = (await (await call(`/briefs/${id}`, { headers: { cookie } })).json()) as { state: string; classId: string; assignmentId: string | null };
    expect(["needs_input", "ready", "failed"]).toContain(b.state);
    expect(b).toMatchObject({ classId: "cls_7b", assignmentId: null });
    expect((await call(`/briefs/${id}`, { headers: { cookie: await signIn("das@hallpass.test") } })).status).toBe(403);
  });
});


describe("spoken questions", { timeout: 45_000 }, () => {
  const webm = () => new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], "q.webm", { type: "audio/webm" });
  const send = async (cookie: string, file: File) => {
    const form = new FormData(); form.append("file", file);
    const req = new Request("http://x/api/doubts/transcribe", { method: "POST", body: form });
    const raw = await req.arrayBuffer();
    return call("/doubts/transcribe", { method: "POST", headers: { cookie, "content-type": req.headers.get("content-type")!, "content-length": String(raw.byteLength) }, body: raw });
  };
  it("gives a student the words to edit, and nobody else", async () => {
    bindings.AI = { run: async () => ({ text: " Why do we flip the second fraction? " }) };
    const riya = await signIn("riya@hallpass.test");
    const ok = await send(riya, webm());
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await ok.json()).toEqual({ text: "Why do we flip the second fraction?" });
    expect((await send(riya, new File(["not audio"], "x.txt"))).status).toBe(400);
    expect((await send(await signIn("rao@hallpass.test"), webm())).status).toBe(403);
  });
  it("says so when the speech model fails, so the student can type instead", async () => {
    bindings.AI = { run: async () => { throw new Error("model down"); } };
    const r = await send(await signIn("riya@hallpass.test"), webm());
    expect(r.status).toBe(502);
  });
});

describe("similar questions", { timeout: 45_000 }, () => {
  it("cites earlier questions from the same class to its teacher only", async () => {
    const stored: { id: string; metadata?: Record<string, string> }[] = [];
    bindings.AI = { run: async () => ({ data: [[1, 0, 0]] }) };
    bindings.VECTORS = {
      upsert: async (v: typeof stored) => { for (const x of v) { const i = stored.findIndex((s) => s.id === x.id); if (i >= 0) stored[i] = x; else stored.push(x); } },
      deleteByIds: async () => {},
      query: async () => ({ matches: stored.map((s) => ({ id: s.id, score: 0.9, metadata: s.metadata })) }),
    };
    const ask = async (email: string, body: string) => (await (await call("/doubts", { method: "POST", headers: { cookie: await signIn(email), "content-type": "application/json" }, body: JSON.stringify({ body }) })).json()) as { id: string };
    const first = await ask("riya@hallpass.test", "How do I find a common denominator?");
    const other = await ask("meera@hallpass.test", "Same denominator question, but in 8-A");
    const second = await ask("aarav@hallpass.test", "What's the common denominator for 2/3 and 3/4?");
    const rao = await signIn("rao@hallpass.test");
    const r = await call(`/doubts/${second.id}/similar`, { headers: { cookie: rao } });
    expect(r.status, await r.clone().text()).toBe(200);
    const list = (await r.json()) as { id: string; question: string }[];
    expect(list).toEqual([expect.objectContaining({ id: first.id, question: "How do I find a common denominator?" })]);
    expect(other.id).toBeTruthy(); // 8-A question, from another class
    expect(list.some((x) => x.id === other.id)).toBe(false);
    expect((await call(`/doubts/${second.id}/similar`, { headers: { cookie: await signIn("aarav@hallpass.test") } })).status).toBe(403);
  });
});

describe("audience preview chat count", { timeout: 45_000 }, () => {
  it("counts only students the announcement can message in Telegram, not everyone with a web login", async () => {
    const rao = await signIn("rao@hallpass.test");
    const preview = async () => (await (await call("/assignments/preview", { method: "POST", headers: { cookie: rao, "content-type": "application/json" },
      body: JSON.stringify({ classId: "cls_7b", targets: [{ kind: "class", id: "cls_7b" }] }) })).json()) as { recipients: number; chat: number; webOnly: number };
    const before = await preview();
    expect(before).toMatchObject({ chat: 0, webOnly: before.recipients });
    await env.d1.prepare("INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '555', 'usr_riya', 'sch_demo', ?)").bind(Date.now()).run();
    expect(await preview()).toMatchObject({ chat: 1, webOnly: before.recipients - 1 });
    const roster = (await (await call("/classes/cls_7b/students", { headers: { cookie: rao } })).json()) as { id: string; linked: boolean }[];
    expect(roster.filter((s) => s.linked).map((s) => s.id)).toEqual(["stu_riya"]);
  });
});

describe("teaching drafts over HTTP (#81)", SLOW, () => {
  it("drafts from the insight the teacher saw, says who a reply would reach, audits it, and refuses a refreshed one", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const ev = (await (await call("/assignments/asg_fractions/evidence", { headers: { cookie } })).json()) as { evidenceHash: string; items: { id: string; studentId: string }[] };
    const item = ev.items.find((i) => i.id === "wi_aarav_fr")!;
    const payload = { summary: "One student is stuck on Q3.", groups: [{ issue: "Finding a common denominator.", questionRef: "Q3", basis: "confirmed", students: [{ id: item.studentId, name: "Aarav" }], evidenceIds: [item.id] }] };
    await env.d1.prepare("INSERT INTO assignment_insights (assignment_id, school_id, evidence_hash, evidence_count, payload, model, prompt_version, generated_at) VALUES (?, 'sch_demo', ?, ?, ?, 'test', 'insight-v1', ?)")
      .bind("asg_fractions", ev.evidenceHash, ev.items.length, JSON.stringify(payload), Date.now()).run();
    const post = (body: unknown, key: string) => {
      const text = JSON.stringify(body);
      return call("/assignments/asg_fractions/insight/draft", { method: "POST", headers: { cookie, "content-type": "application/json", "idempotency-key": key, "content-length": String(text.length) }, body: text });
    };
    const reply = await post({ group: 0, kind: "reply", evidenceHash: ev.evidenceHash }, "draft-key-0001");
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ kind: "reply", audience: "group_students", recipients: [{ id: item.studentId }], stale: false });
    const recap = (await (await post({ group: 0, kind: "recap", evidenceHash: ev.evidenceHash }, "draft-key-0002")).json()) as { recipients: unknown[]; source: string };
    expect(recap.recipients).toEqual([]);
    expect((await post({ group: 0, kind: "letter", evidenceHash: ev.evidenceHash }, "draft-key-0003")).status).toBe(400);
    expect((await post({ group: 3, kind: "recap", evidenceHash: ev.evidenceHash }, "draft-key-0004")).status).toBe(404);
    const old = await post({ group: 0, kind: "recap", evidenceHash: "an-older-summary" }, "draft-key-0005");
    expect(old.status).toBe(409);
    expect(old.headers.get("content-type")).toContain("application/problem+json");
    const audited = await env.d1.prepare("SELECT count(*) AS n FROM audit_events WHERE action = 'insight.draft' AND resource_id = 'asg_fractions'").first<{ n: number }>();
    expect(audited!.n).toBe(2);
  });
});

describe("model fallbacks in Activity", { timeout: 45_000 }, () => {
  it("a translation the model couldn't make goes out in English and is recorded as recovered, with no text", async () => {
    const cookie = await signIn("sunita@hallpass.test");
    const r = await call("/translations", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ locale: "hi", refs: [{ kind: "assignment", id: "asg_fractions" }] }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ "assignment:asg_fractions": "Fractions worksheet" }); // no model key in tests: English
    const rows = (await env.d1.prepare(`SELECT outcome, detail FROM audit_events WHERE action = 'model.fallback'`).all<{ outcome: string; detail: string }>()).results;
    expect(rows).toEqual([{ outcome: "ok", detail: JSON.stringify({ task: "translate", result: "recovered", count: 1 }) }]);
  });
});

describe("Activity sources", { timeout: 45_000 }, () => {
  const rows = (where: string) => env.d1.prepare(`SELECT action, outcome, correlation_id AS cid, school_id AS school, detail FROM audit_events WHERE ${where} ORDER BY created_at`).all<{ action: string; outcome: string; cid: string; school: string; detail: string }>().then((r) => r.results);
  const signInRaw = (email: string, password: string) => call("/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });

  it("records a sign-in and a wrong password in the account's school, and nothing for an unknown address", async () => {
    expect((await signInRaw("rao@hallpass.test", "hallpass-demo")).status).toBe(200);
    expect((await signInRaw("rao@hallpass.test", "wrong-password")).status).toBe(401);
    expect((await signInRaw("nobody@nowhere.test", "whatever1")).status).toBe(401);
    const got = await rows("action = 'auth.sign_in'");
    expect(got.map((r) => [r.outcome, r.school])).toEqual([["ok", "sch_demo"], ["denied", "sch_demo"]]);
    expect(JSON.stringify(got)).not.toMatch(/@|password"/); // no address, no password
  });

  it("keeps one brief's steps under the reference it was created with", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const created = await call("/briefs", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ classId: "cls_7b", text: "Fractions worksheet, due Friday" }) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    await call(`/briefs/${id}/read`, { method: "POST", headers: { cookie } }); // a second request, a second read
    await call(`/briefs/${id}/reject`, { method: "POST", headers: { cookie } });
    const got = await rows(`resource_kind = 'brief' AND resource_id = '${id}'`);
    expect(got.map((r) => r.action)).toEqual(expect.arrayContaining(["brief.create", "brief.read", "brief.reject"]));
    expect(new Set(got.map((r) => r.cid)).size).toBe(1);
  });
});

describe("a student's day", { timeout: 45_000 }, () => {
  it("shows a room move on the student's own class only, with when it was published", async () => {
    const slot = await env.d1.prepare(`SELECT id, weekday, start, room_id AS roomId FROM timetable_slots WHERE class_id = 'cls_7b' ORDER BY weekday, start LIMIT 1`).first<{ id: string; weekday: number; start: string; roomId: string }>();
    const room = await env.d1.prepare(`SELECT id FROM rooms WHERE id NOT IN (SELECT room_id FROM timetable_slots WHERE weekday = ? AND start = ? AND room_id IS NOT NULL) AND kind <> 'staff' LIMIT 1`).bind(slot!.weekday, slot!.start).first<{ id: string }>();
    const date = new Date(Date.UTC(2026, 11, 13 + slot!.weekday)).toISOString().slice(0, 10); // 14 Dec 2026 is a Monday
    const admin = await signIn("admin@hallpass.test");
    const moved = await call("/room-changes", { method: "POST", headers: { cookie: admin, "content-type": "application/json" }, body: JSON.stringify({ slotId: slot!.id, date, roomId: room!.id }) });
    expect(moved.status, await moved.clone().text()).toBeLessThan(300);
    const day = async (email: string) => (await (await call(`/me/day?date=${date}`, { headers: { cookie: await signIn(email) } })).json()) as { changes: { slotId: string; kind: string; publishedAt: string | null; className: string | null }[] };
    const riya = await day("riya@hallpass.test");
    expect(riya.changes).toEqual([expect.objectContaining({ slotId: slot!.id, kind: "room", className: null })]);
    expect(riya.changes[0]!.publishedAt).toBeTruthy();
    expect((await day("meera@hallpass.test")).changes).toEqual([]); // 8-A: not her class
  });
});

describe("family updates and consent", { timeout: 45_000 }, () => {
  const json = (cookie: string, path: string, method = "GET", body?: unknown) => call(path, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  it("shows a family the messages about their own children, keeps the first Seen time, and hides them from other families", async () => {
    await env.d1.prepare(`INSERT INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, outbox_id, at) VALUES ('rd1', 'sch_demo', 'wi_riya_fr', 'overdue_guardian', 'x', 'send', 1, NULL, ?)`).bind(Date.now()).run();
    const sunita = await signIn("sunita@hallpass.test");
    const list = (await (await json(sunita, "/guardian/updates")).json()) as { id: string; firstName: string; kind: string; seenAt: string | null }[];
    expect(list[0]).toEqual(expect.objectContaining({ id: "rd1", firstName: "Riya", kind: "overdue", seenAt: null })); // newest first, then the seed's demo rows
    expect(list.every((u) => u.firstName === "Riya")).toBe(true);
    const first = (await (await json(sunita, "/guardian/updates/rd1/seen", "POST")).json()) as { seenAt: string };
    expect(first.seenAt).toBeTruthy();
    expect(((await (await json(sunita, "/guardian/updates/rd1/seen", "POST")).json()) as { seenAt: string }).seenAt).toBe(first.seenAt);
    expect(await env.d1.prepare(`SELECT state FROM work_items WHERE id = 'wi_riya_fr'`).first()).toEqual({ state: expect.not.stringMatching(/completed/) }); // Seen closes nothing
    const neha = await signIn("neha@hallpass.test");
    expect(await (await json(neha, "/guardian/updates")).json()).toEqual([]);
    expect((await json(neha, "/guardian/updates/rd1/seen", "POST")).status).toBe(404);
  });
  it("pausing messages about one child keeps that child's page", async () => {
    const sunita = await signIn("sunita@hallpass.test");
    const before = (await (await json(sunita, "/guardian/delivery")).json()) as { children: { studentId: string; messages: boolean }[] };
    expect(before.children.every((c) => c.messages)).toBe(true);
    const after = (await (await json(sunita, "/guardian/delivery", "PUT", { studentId: "stu_riya", messages: false })).json()) as { children: { studentId: string; messages: boolean }[] };
    expect(after.children.find((c) => c.studentId === "stu_riya")!.messages).toBe(false);
    expect(((await (await json(sunita, "/guardian/children")).json()) as { studentId: string }[]).map((c) => c.studentId)).toContain("stu_riya");
    expect((await json(await signIn("neha@hallpass.test"), "/guardian/delivery", "PUT", { studentId: "stu_riya", messages: false })).status).toBe(404);
  });
});

describe("hand-ins and attempts", { timeout: 45_000 }, () => {
  const send = async (cookie: string, file: File, key: string) => {
    const form = new FormData(); form.append("file", file);
    const req = new Request("http://x/", { method: "POST", body: form }); const raw = await req.arrayBuffer();
    return call("/work/wi_riya_fr/submissions", { method: "POST", headers: { cookie, "idempotency-key": key, "content-type": req.headers.get("content-type")!, "content-length": String(raw.byteLength) }, body: raw });
  };
  it("a voice note keeps its type, attempts number up, and only the student and their teacher can see them", async () => {
    const riya = await signIn("riya@hallpass.test");
    const voice = new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], "voice-note.webm", { type: "audio/webm" });
    expect((await send(riya, voice, "voice-0001")).status).toBe(201);
    const rao = await signIn("rao@hallpass.test");
    const [first] = (await (await call("/work/wi_riya_fr/submissions", { headers: { cookie: rao } })).json()) as { id: string; attempt: number; mime: string | null }[];
    expect(first).toMatchObject({ attempt: 1, mime: "audio/webm" });
    await env.d1.prepare("INSERT OR IGNORE INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '555', 'usr_riya', 'sch_demo', ?)").bind(Date.now()).run();
    await call(`/submissions/${first!.id}/feedback`, { method: "POST", headers: { cookie: rao, "content-type": "application/json" }, body: JSON.stringify({ decision: "revision", body: "Say the food chain in order." }) });
    // The page says the student gets this in chat: a private message is queued to their linked Telegram.
    const dm = await env.d1.prepare("SELECT chat_id AS chat, json_extract(payload, '$.text') AS text FROM outbox WHERE idem_key LIKE 'feedback:%'").all<{ chat: string; text: string }>();
    expect(dm.results.map((r) => [r.chat, r.text.includes("Say the food chain in order.")])).toEqual([["555", true]]);
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "p.png", { type: "image/png" });
    expect((await send(riya, png, "photo-0002")).status).toBe(201);
    const mine = (await (await call("/work/wi_riya_fr/submissions", { headers: { cookie: riya } })).json()) as { attempt: number; mime: string | null; feedback: { decision: string }[] }[];
    expect(mine.map((x) => [x.attempt, x.mime, x.feedback.map((f) => f.decision)])).toEqual([[1, "audio/webm", ["revision"]], [2, "image/png", []]]);
    expect((await call("/work/wi_riya_fr/submissions", { headers: { cookie: await signIn("aarav@hallpass.test") } })).status).toBe(403);
    expect((await call("/work/wi_riya_fr/submissions", { headers: { cookie: await signIn("das@hallpass.test") } })).status).toBe(403);
  });
});

describe("staff search", { timeout: 45_000 }, () => {
  const find = async (email: string, q: string) => { const r = await call(`/search?q=${encodeURIComponent(q)}`, { headers: { cookie: await signIn(email) } }); return { status: r.status, body: r.status === 200 ? ((await r.json()) as { kind: string; title: string }[]) : [] }; };
  it("finds only what the person can already open", async () => {
    expect((await find("rao@hallpass.test", "riy")).body).toEqual([expect.objectContaining({ kind: "student", title: "Riya Sharma" })]);
    expect((await find("rao@hallpass.test", "meer")).body).toEqual([]); // 8-A is not Ms. Rao's class
    expect((await find("admin@hallpass.test", "meer")).body.map((x) => x.title)).toContain("Meera Sharma");
    expect((await find("rao@hallpass.test", "%")).body).toEqual([]); // too short, and % is a letter here
    expect((await find("riya@hallpass.test", "riy")).status).toBe(403);
  });
});
