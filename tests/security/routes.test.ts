// The Worker's own routes: /ops/run and /live. Session and school always come from the server side.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkflowEntrypoint: class {} }));
const worker = (await import("../../apps/app/worker/index")).default;
const { deps } = await import("../../apps/app/worker/channels/deps");
import { makeEnv, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
// Backend's Better Auth hook is wired by index.ts; here sessions are stubbed per test (none by default).
beforeEach(() => { h = makeEnv(); seed(h.sql); deps.session = async () => null; });
afterEach(() => Object.assign(deps, original));
const call = (path: string, init?: RequestInit) => worker.fetch!(new Request(`https://x${path}`, init) as any, h.env, {} as any);

describe("/ops/run", () => {
  it("refuses with no session and no token, a wrong token, or a non-admin session", async () => {
    expect((await call("/ops/run", { method: "POST" })).status).toBe(401);
    expect((await call("/ops/run", { method: "POST", headers: { Authorization: "Bearer guess" } })).status).toBe(401);
    deps.session = async () => ({ userId: "tchA", schoolId: "schA", role: "teacher" });
    expect((await call("/ops/run", { method: "POST" })).status).toBe(403);
  });

  it("an admin session runs its own school only, whatever ?school= says", async () => {
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asgB', 'schB', 'clsB', 'tchB', 'E', 'x', ?, 'published', 0)`, Date.now() - 3_600_000);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wiB', 'schB', 'asgB', 'stuB', 'assigned')`);
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    const res = await call("/ops/run?job=sweep&school=schB", { method: "POST" });
    expect(res.status).toBe(200);
    expect(h.sql(`SELECT count(*) AS n FROM reminder_decisions`)[0].n).toBe(0);
  });

  it("the ops token may run everything", async () => {
    const res = await call("/ops/run?job=sweep", { method: "POST", headers: { Authorization: "Bearer ops-token" } });
    expect(res.status).toBe(200);
  });

  it("is POST only", async () => {
    expect((await call("/ops/run", { headers: { Authorization: "Bearer ops-token" } })).status).toBe(404);
  });
});

describe("/live", () => {
  const ws = { headers: { Upgrade: "websocket" } };
  it("refuses an upgrade without a session", async () => {
    expect((await call("/live", ws)).status).toBe(401);
  });
  it("routes to the session's school and stamps the user, ignoring anything the client sends", async () => {
    deps.session = async () => ({ userId: "tchA", schoolId: "schA", role: "teacher" });
    const picked: string[] = [];
    const get = h.env.SCHOOL_LIVE.get.bind(h.env.SCHOOL_LIVE);
    (h.env as any).SCHOOL_LIVE.get = (id: string) => { picked.push(id); return get(id as any); };
    const res = await call("/live?school=schB", { headers: { Upgrade: "websocket", "X-Hallpass-User": "admB" } });
    expect(picked).toEqual(["schA"]);
    expect(await res.text()).toBe("tchA");
  });
});
