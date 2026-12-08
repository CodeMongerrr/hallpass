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

// A Durable Object with real-shaped sockets: tags, attachments, and storage for the scope lists.
function liveObject(env: unknown = {}) {
  const store = new Map<string, unknown>();
  const sockets: any[] = [];
  const ctx = {
    storage: { put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); }, delete: async (k: string) => store.delete(k),
      get: async (keys: string[]) => new Map(keys.filter((k) => store.has(k)).map((k) => [k, store.get(k)])) },
    acceptWebSocket: (ws: any, tags: string[]) => { ws.tags = tags; sockets.push(ws); },
    getWebSockets: (tag?: string) => sockets.filter((w) => !w.closed && (!tag || w.tags.includes(tag))),
  };
  const live = new (SchoolLive as any)(ctx, env);
  const got: Record<string, string[]> = {};
  async function connect(name: string, scope: object, connectedAgoMs = 0) {
    const server: any = { send: (m: string) => { (got[name] ??= []).push(JSON.parse(m).studentId ?? JSON.parse(m).type); }, close: vi.fn(function (this: any) { server.closed = true; }),
      serializeAttachment: (a: any) => { server.att = { ...a, connectedAt: a.connectedAt - connectedAgoMs }; }, deserializeAttachment: () => server.att };
    vi.stubGlobal("WebSocketPair", function () { return { 0: {}, 1: server }; });
    // workerd allows a 101 response; Node's Response doesn't, so stand in for it during the upgrade
    vi.stubGlobal("Response", class { status: number; constructor(_b: unknown, init?: { status?: number }) { this.status = init?.status ?? 200; } });
    const res = await live.fetch(new Request("https://x", { headers: { Upgrade: "websocket", "X-Hallpass-Scope": JSON.stringify(scope) } }));
    vi.unstubAllGlobals();
    return { res, server };
  }
  return { live, got, connect, store, sockets };
}
const sc = (userId: string, role: string, classIds: string[], studentIds: string[]) => ({ userId, schoolId: "schA", role, classIds, studentIds });

describe("broadcast", () => {
  it("sends each socket only what its viewer may see", async () => {
    const o = liveObject();
    await o.connect("admin", sc("a", "admin", [], []));
    await o.connect("teacher", sc("t", "teacher", ["c1"], []));
    await o.connect("student", sc("s", "student", [], ["st1"]));
    await o.connect("guardian", sc("g", "guardian", [], ["st1", "st9"]));
    await o.live.broadcast(work("c1", "st1"));
    await o.live.broadcast(work("c2", "st2"));
    expect(o.got).toEqual({ admin: ["st1", "st2"], teacher: ["st1"], student: ["st1"], guardian: ["st1"] });
  });

  it("a teacher with many classes is fine: the lists live in storage, not the 2 KB attachment", async () => {
    const o = liveObject();
    const many = Array.from({ length: 300 }, () => crypto.randomUUID());
    const { res } = await o.connect("teacher", sc("t", "teacher", [...many, "c1"], []));
    expect(res.status).toBe(101);
    await o.live.broadcast(work("c1", "st1"));
    expect(o.got.teacher).toEqual(["st1"]);
  });

  it("a malformed scope is a 400, so the client doesn't retry it forever", async () => {
    const o = liveObject();
    expect((await o.live.fetch(new Request("https://x", { headers: { Upgrade: "websocket", "X-Hallpass-Scope": "{" } }))).status).toBe(400);
    expect((await o.live.fetch(new Request("https://x", { headers: { Upgrade: "websocket", "X-Hallpass-Scope": "{\"userId\":\"u\"}" } }))).status).toBe(400);
  });

  it("after hibernation the lists come back from storage", async () => {
    const o = liveObject();
    await o.connect("teacher", sc("t", "teacher", ["c1"], []));
    (o.live as any).lists.clear(); // what waking from hibernation looks like
    await o.live.broadcast(work("c1", "st1"));
    expect(o.got.teacher).toEqual(["st1"]);
  });
});

describe("stale scope", () => {
  it("closeUser drops every socket of that user, and nothing reaches them afterwards", async () => {
    const o = liveObject();
    const a = await o.connect("g1", sc("g", "guardian", [], ["st1"]));
    const b = await o.connect("g2", sc("g", "guardian", [], ["st1"]));
    await o.connect("other", sc("s", "student", [], ["st1"]));
    expect(await o.live.closeUser("g")).toBe(2);
    expect(a.server.close).toHaveBeenCalledWith(4401, "scope changed");
    expect(b.server.close).toHaveBeenCalled();
    await o.live.broadcast(work("c1", "st1"));
    expect(o.got).toEqual({ other: ["st1"] });
  });

  it("a socket older than the session is closed on its next ping, and gets no broadcasts", async () => {
    const { MAX_SOCKET_AGE_MS } = await import("../../apps/app/worker/live/school-live");
    const o = liveObject();
    const old = await o.connect("old", sc("t", "teacher", ["c1"], []), MAX_SOCKET_AGE_MS + 1);
    await o.live.webSocketMessage(old.server, "ping");
    expect(old.server.close).toHaveBeenCalledWith(4401, "session expired");
    await o.live.broadcast(work("c1", "st1"));
    expect(o.got.old).toBeUndefined();
  });

  it("signing out closes that person's live sockets", async () => {
    const h = makeEnv(); seed(h.sql);
    const original2 = { ...deps };
    deps.session = async () => ({ userId: "usrA", schoolId: "schA", role: "student" });
    try {
      await worker.fetch!(new Request("https://x/api/auth/sign-out", { method: "POST" }) as any, h.env, {} as any);
    } finally { Object.assign(deps, original2); }
    expect(h.closedUsers).toEqual([{ school: "schA", userId: "usrA" }]);
  });
});

describe("student lookup", () => {
  it("a work event without a studentId reaches that student and guardian only, looked up within the school", async () => {
    const h = makeEnv(); seed(h.sql);
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('as', 'schA', 'clsA', 'tchA', 't', 'x', 0, 'published', 0)`);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wiA', 'schA', 'as', 'stuA', 'blocked')`);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wiB', 'schB', 'asB', 'stuA', 'blocked')`); // same student id, other school
    const o = liveObject(h.env);
    await o.connect("riya", sc("u", "student", [], ["stuA"]));
    await o.connect("classmate", sc("c", "student", [], ["stuX"]));
    await o.live.broadcast({ type: "work.changed", workItemId: "wiA", assignmentId: "as", classId: "clsA", state: "blocked" });
    await o.live.broadcast({ type: "work.changed", workItemId: "wiB", assignmentId: "as", classId: "clsA", state: "blocked" }); // another school's item
    expect(o.got).toEqual({ riya: ["stuA"] });
  });
});
