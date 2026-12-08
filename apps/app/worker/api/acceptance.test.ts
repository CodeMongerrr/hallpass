/// <reference types="node" />
// Deep suite (#93): the real Hono API on a local D1 (Miniflare) with seed.sql and real sign-ins.
// Table-driven: every route without a session, staff-only routes as a student and a parent, the seeded school's
// records as another school's admin and as a teacher of another class, and a concurrent write under one key.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { loadSeed, testDb } from "./test-db";
import { api } from "./index";

let env: Awaited<ReturnType<typeof testDb>>;
let bindings: Record<string, unknown>;
const app = new Hono().route("/api", api);
const call = (path: string, init: RequestInit = {}) => app.request(`/api${path}`, init, bindings);
const cookies: Record<string, string> = {};
const json = (method: string, cookie: string, body: unknown = {}, key?: string) => {
  const text = JSON.stringify(body);
  return { method, headers: { cookie, "content-type": "application/json", "content-length": String(text.length), ...(key ? { "idempotency-key": key } : {}) }, body: text };
};

beforeAll(async () => {
  env = await testDb();
  await loadSeed(env.d1);
  bindings = {
    DB: env.d1, FILES: env.files, APP_URL: "http://localhost:5173", BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-1234",
    SCHOOL_LIVE: { idFromName: () => "x", get: () => ({ broadcast: async () => {} }) },
  };
  for (const [who, email] of [["student", "riya@hallpass.test"], ["guardian", "sunita@hallpass.test"], ["teacher7b", "rao@hallpass.test"]] as const) {
    const r = await call("/auth/sign-in/email", json("POST", "", { email, password: "hallpass-demo" }));
    expect(r.status, `sign-in for ${email}`).toBe(200);
    cookies[who] = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  }
  const r = await call("/register", json("POST", "", { schoolName: "Other School", adminName: "Other Head", email: "head@other.test", password: "longenough1", turnstileToken: "x" }));
  expect(r.status, "registering a second school").toBe(201);
  cookies.otherAdmin = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}, 60_000);
afterAll(async () => { await env?.mf.dispose(); }, 30_000);

const PUBLIC = new Set(["GET /auth/*", "POST /auth/*", "POST /auth/sign-in/email", "POST /register", "POST /redeem", "POST /demo-requests",
  "GET /invites/preview"]); // an invite link's landing page: rate limited, shows the school and role, never names
const routes = api.routes.filter((r) => r.method !== "ALL").map((r) => ({ method: r.method, path: r.path.replace(/^\/api/, "") }));
const concrete = (p: string) => p.replace(/:[A-Za-z]+/g, "x").replace(/\*$/, "x");

describe("AUTH-1 no session", { timeout: 120_000 }, () => {
  it("every API route outside the public sign-in/registration set answers 401", async () => {
    const wrong: string[] = [];
    for (const r of routes) {
      if (PUBLIC.has(`${r.method} ${r.path}`)) continue;
      const res = await call(concrete(r.path), r.method === "GET" ? {} : json(r.method, ""));
      if (res.status !== 401) wrong.push(`${r.method} ${r.path} -> ${res.status}`);
    }
    expect(routes.length, "found the API route table").toBeGreaterThan(40);
    expect(wrong, "routes reachable without a session").toEqual([]);
  });
});

const denied = (s: number) => s === 403 || s === 404;
async function sweep(who: string, list: [string, string, unknown?][]) {
  const leaks: string[] = [];
  for (const [method, path, body] of list) {
    const res = await call(path, method === "GET" ? { headers: { cookie: cookies[who]! } } : json(method, cookies[who]!, body ?? {}, crypto.randomUUID()));
    if (!denied(res.status)) leaks.push(`${method} ${path} -> ${res.status} ${(await res.text()).slice(0, 120)}`);
  }
  return leaks;
}

describe("AUTH-2 staff-only routes as a student and as a parent", { timeout: 120_000 }, () => {
  const STAFF_ONLY: [string, string, unknown?][] = [
    ["GET", "/audit"], ["GET", "/tracker"], ["GET", "/tracker/usr_rao"], ["GET", "/classes/cls_7b/students"],
    ["POST", "/grades", { name: "Grade 9" }], ["POST", "/classes", { name: "9-A", gradeId: "grd_7" }], ["POST", "/assignments", { classId: "cls_7b", title: "X", instructions: "x", dueAt: "2026-12-20T17:00:00+05:30" }],
    ["POST", "/assignments/asg_fractions/transition", { event: "cancel" }], ["POST", "/classes/cls_7b/roster/commit", { rows: [] }], ["POST", "/cover", { date: "2026-12-20", teacherId: "usr_rao" }],
    ["DELETE", "/rooms/rm_7b"], ["GET", "/trace/cor_x/why"], ["GET", "/assignments/asg_fractions/evidence"],
  ];
  it.each(["student", "guardian"])("%s is refused (403/404) on every staff-only route", async (who) => {
    expect(await sweep(who, STAFF_ONLY), `staff-only routes a ${who} could use`).toEqual([]);
  });
  it("a student cannot open an assignment she was not given (another class's)", async () => {
    expect(await sweep("student", [["GET", "/assignments/asg_algebra"]]), "assignments outside the student's own work").toEqual([]);
  });
});

describe("SCOPE-1 another school's admin and a teacher of another class", { timeout: 120_000 }, () => {
  it("another school's admin cannot read or change any of the seeded school's records by id", async () => {
    expect(await sweep("otherAdmin", [
      ["GET", "/classes/cls_7b/students"], ["GET", "/assignments/asg_fractions"], ["GET", "/assignments/asg_fractions/evidence"], ["GET", "/work/wi_aarav_fr"],
      ["GET", "/work/wi_aarav_fr/submissions"], ["GET", "/students/stu_riya/work"], ["GET", "/doubts/dbt_aarav_fr"], ["GET", "/tracker/usr_rao"], ["GET", "/classes/cls_7b/notes"],
      ["POST", "/assignments/asg_fractions/transition", { event: "cancel" }], ["POST", "/work/wi_aarav_fr/transition", { event: "stuck", reason: "x" }],
      ["POST", "/doubts/dbt_aarav_fr/messages", { body: "hi" }],
    ]), "cross-school reads or writes that were not refused").toEqual([]);
  });
  it("another school's admin deleting a seeded room by id is refused, leaves it in place and logs no delete", async () => {
    const res = await call("/rooms/rm_7b", { method: "DELETE", headers: { cookie: cookies.otherAdmin!, "idempotency-key": crypto.randomUUID() } });
    expect(denied(res.status), `cross-school room delete answered ${res.status}`).toBe(true);
    expect(await env.d1.prepare(`SELECT count(*) AS n FROM audit_events WHERE action = 'room.delete' AND outcome = 'ok' AND resource_id = 'rm_7b'`).first(), "false room.delete ok audit rows").toEqual({ n: 0 });
    expect(await env.d1.prepare(`SELECT school_id AS schoolId FROM rooms WHERE id = 'rm_7b'`).first(), "seeded room after another school's delete").toEqual({ schoolId: "sch_demo" });
  });
  it("the 7-B teacher cannot read or change 8-A's roster and work", async () => {
    expect(await sweep("teacher7b", [
      ["GET", "/classes/cls_8a/students"], ["GET", "/work/wi_kabir_al"], ["GET", "/students/stu_kabir/work"],
      ["GET", "/assignments/asg_algebra"], ["GET", "/assignments/asg_algebra/evidence"],
      ["POST", "/work/wi_kabir_al/transition", { event: "stuck", reason: "x" }],
    ]), "another class's records the teacher could reach").toEqual([]);
  });
});

const RACE_KEY = crypto.randomUUID();
describe("RACE-2 the same write sent twice at once", { timeout: 120_000 }, () => {
  it("two concurrent requests with one Idempotency-Key apply the change once", async () => {
    const send = () => call("/work/wi_riya_fr/transition", json("POST", cookies.student!, { event: "stuck", reason: "Q3" }, RACE_KEY));
    const before = await env.d1.prepare(`SELECT count(*) AS n FROM audit_events WHERE resource_id = 'wi_riya_fr'`).first<{ n: number }>();
    const res = await Promise.all([send(), send()]);
    const codes = res.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 200).length, `statuses ${codes.join(", ")}: at least one must succeed`).toBeGreaterThanOrEqual(1);
    expect(codes.every((c) => c === 200 || c === 409), `statuses ${codes.join(", ")}: a duplicate is replayed or refused, never a 5xx`).toBe(true);
    const after = await env.d1.prepare(`SELECT count(*) AS n FROM audit_events WHERE resource_id = 'wi_riya_fr'`).first<{ n: number }>();
    expect(after!.n - before!.n, "audit rows written for one logical change").toBe(1);
    expect(await env.d1.prepare(`SELECT state FROM work_items WHERE id = 'wi_riya_fr'`).first()).toEqual({ state: "blocked" });
  });
});
