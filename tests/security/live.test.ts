// /live: every broadcast is filtered by the viewer's role and links, resolved by the Worker, never by the client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} }, WorkflowEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
const { SchoolLive, visible } = await import("../../apps/app/worker/live/school-live");
const worker = (await import("../../apps/app/worker/index")).default;
const { deps } = await import("../../apps/app/worker/channels/deps");
import { makeEnv, seed } from "./harness";

const work = (classId: string, studentId: string) => ({ type: "work.changed", workItemId: "w", assignmentId: "a", classId, studentId, state: "blocked" });
const admin = { userId: "a", role: "admin" as const, classIds: [], studentIds: [] };
const teacher = { userId: "t", role: "teacher" as const, classIds: ["c1"], studentIds: [] };
const student = { userId: "s", role: "student" as const, classIds: [], studentIds: ["st1"] };
const guardian = { userId: "g", role: "guardian" as const, classIds: [], studentIds: ["st1", "st9"] };

describe("visible", () => {
  it("admins see everything in their school", () => {
    expect(visible(admin, work("c2", "st2"))).toBe(true);
  });
  it("teachers see their classes and staff-wide tracker and cover events, not other classes", () => {
    expect(visible(teacher, work("c1", "st1"))).toBe(true);
    expect(visible(teacher, work("c2", "st2"))).toBe(false);
    expect(visible(teacher, { type: "tracker.checkin", teacherId: "t2" })).toBe(true);
    expect(visible(teacher, { type: "cover.changed", coverRequestId: "x" })).toBe(true);
  });
  it("students see only their own work; nothing class-wide, nothing about classmates, no tracker", () => {
    expect(visible(student, work("c1", "st1"))).toBe(true);
    expect(visible(student, work("c1", "st2"))).toBe(false);
    expect(visible(student, { type: "assignment.changed", assignmentId: "a", classId: "c1" })).toBe(false);
    expect(visible(student, { type: "roster.changed", classId: "c1" })).toBe(false);
    expect(visible(student, { type: "tracker.checkin", teacherId: "t" })).toBe(false);
  });
  it("guardians see only their linked children's work", () => {
    expect(visible(guardian, work("c1", "st9"))).toBe(true);
    expect(visible(guardian, work("c1", "st2"))).toBe(false);
    expect(visible(guardian, { type: "submission.created", workItemId: "w", submissionId: "s", classId: "c1" })).toBe(false); // no studentId: not sent
  });
});

describe("broadcast", () => {
  it("sends each socket only what its viewer may see; a socket with no scope gets nothing", async () => {
    const got: Record<string, string[]> = {};
    const sock = (name: string, scope: unknown) => ({ deserializeAttachment: () => scope, send: (m: string) => { (got[name] ??= []).push(JSON.parse(m).studentId); } });
    const sockets = [sock("admin", admin), sock("teacher", teacher), sock("student", student), sock("guardian", guardian), sock("none", null)];
    const live = new (SchoolLive as any)({ getWebSockets: () => sockets }, {});
    await live.broadcast(work("c1", "st1"));
    await live.broadcast(work("c2", "st2"));
    expect(got).toEqual({ admin: ["st1", "st2"], teacher: ["st1"], student: ["st1"], guardian: ["st1"] });
  });
});

describe("/live upgrade", () => {
  let h: ReturnType<typeof makeEnv>;
  const original = { ...deps };
  beforeEach(() => { h = makeEnv(); seed(h.sql); });
  afterEach(() => Object.assign(deps, original));
  async function scopeFor(session: { userId: string; schoolId: string; role: "admin" | "teacher" | "student" | "guardian" }, headers: Record<string, string> = {}) {
    deps.session = async () => session;
    (h.env as any).SCHOOL_LIVE.get = () => ({ fetch: async (r: Request) => new Response(r.headers.get("X-Hallpass-Scope")) });
    const res = await worker.fetch!(new Request("https://x/live", { headers: { Upgrade: "websocket", ...headers } }) as any, h.env, {} as any);
    return JSON.parse(await res.text());
  }

  it("builds the scope from the session and the database for each role", async () => {
    expect(await scopeFor({ userId: "tchA", schoolId: "schA", role: "teacher" })).toMatchObject({ role: "teacher", classIds: ["clsA"], studentIds: [] });
    expect(await scopeFor({ userId: "usrA", schoolId: "schA", role: "student" })).toMatchObject({ role: "student", studentIds: ["stuA"] });
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('gA', 'schA', 'guardian', 'P', 'en', 0)`);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', 'stuA', 'gA', 1)`);
    expect(await scopeFor({ userId: "gA", schoolId: "schA", role: "guardian" })).toMatchObject({ role: "guardian", studentIds: ["stuA"] });
  });

  it("a guardian who has not opted in gets no children in scope", async () => {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('gB', 'schA', 'guardian', 'P', 'en', 0)`);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id) VALUES ('schA', 'stuA', 'gB')`);
    expect(await scopeFor({ userId: "gB", schoolId: "schA", role: "guardian" })).toMatchObject({ studentIds: [] });
  });

  it("a scope header sent by the client is overwritten", async () => {
    const forged = JSON.stringify({ userId: "usrA", role: "admin", classIds: [], studentIds: [] });
    expect(await scopeFor({ userId: "usrA", schoolId: "schA", role: "student" }, { "X-Hallpass-Scope": forged })).toMatchObject({ role: "student" });
  });
});

describe("review fixes", () => {
  it("a work event without a studentId still reaches that student and their guardian, and nobody else's", async () => {
    const h = makeEnv(); seed(h.sql);
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('as', 'schA', 'clsA', 'tchA', 't', 'x', 0, 'published', 0)`);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wiA', 'schA', 'as', 'stuA', 'blocked')`);
    const got: string[] = [];
    const sock = (name: string, scope: unknown) => ({ deserializeAttachment: () => scope, send: () => got.push(name) });
    const live = new (SchoolLive as any)({ getWebSockets: () => [
      sock("riya", { userId: "u", role: "student", classIds: [], studentIds: ["stuA"] }),
      sock("parent", { userId: "g", role: "guardian", classIds: [], studentIds: ["stuA"] }),
      sock("classmate", { userId: "c", role: "student", classIds: [], studentIds: ["stuX"] }),
    ] }, h.env);
    // the shape Backend sends today: no studentId
    await live.broadcast({ type: "work.changed", workItemId: "wiA", assignmentId: "as", classId: "clsA", state: "blocked" });
    expect(got.sort()).toEqual(["parent", "riya"]);
  });

  it("a scope too large to attach closes the socket instead of leaving it without one", async () => {
    const closed = vi.fn();
    const pair = { 0: { }, 1: { serializeAttachment: () => { throw new Error("too large"); }, close: closed } };
    vi.stubGlobal("WebSocketPair", function () { return pair; });
    const live = new (SchoolLive as any)({ acceptWebSocket: () => {} }, {});
    const scope = { userId: "t", role: "teacher", classIds: Array.from({ length: 80 }, (_, i) => crypto.randomUUID() + i), studentIds: [] };
    const res = await live.fetch(new Request("https://x", { headers: { Upgrade: "websocket", "X-Hallpass-Scope": JSON.stringify(scope) } }));
    expect(res.status).toBe(500);
    expect(closed).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
