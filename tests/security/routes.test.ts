// The Worker's own routes: /ops/run and /live. Session and school always come from the server side.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkflowEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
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
    expect((await call("/ops/run", { method: "POST" })).status).toBe(401); // outside dev a session never runs jobs
    (h.env as any).ENVIRONMENT = "dev";
    expect((await call("/ops/run", { method: "POST" })).status).toBe(403); // in dev, admins only
  });

  it("outside dev, an admin session cannot run jobs or Discord setup; only the ops token can", async () => {
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    for (const value of [undefined, "staging", "production"]) {
      (h.env as any).ENVIRONMENT = value; // staging allows test personas, but never ops by session
      expect((await call("/ops/run?job=sweep", { method: "POST" })).status).toBe(401);
      expect((await call("/ops/discord/setup?guild=12345678", { method: "POST" })).status).toBe(401);
    }
    (h.env as any).ENVIRONMENT = undefined;
    expect((await call("/ops/run?job=sweep", { method: "POST", headers: { Authorization: "Bearer ops-token" } })).status).toBe(200);
    expect((await call("/ops/dead", {})).status).toBe(200); // read-only dead letters stay open to the admin
    expect((await call("/ops/dead/outbox/none/retry", { method: "POST" })).status).toBe(404); // retry too: reaches the lookup, not 401
  });

  it("an admin session runs its own school only, whatever ?school= says", async () => {
    (h.env as any).ENVIRONMENT = "dev";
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
    const res = await call("/live?school=schB", { headers: { Upgrade: "websocket", "X-Hallpass-Scope": JSON.stringify({ userId: "admB", schoolId: "schB", role: "admin" }) } });
    expect(picked).toEqual(["schA"]);
    expect(await res.text()).toBe("tchA");
  });
});

describe("dead letters", () => {
  const deadRow = (id: string, school: string) => h.sql(`INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, error, created_at)
    VALUES (?, ?, ?, 'c', 'telegram', '1', '{"kind":"text","text":"x"}', 'dead', 8, '502 Bad Gateway', 0)`, id, id, school);
  beforeEach(() => { deadRow("oA", "schA"); deadRow("oB", "schB"); });

  it("an admin lists only their school's dead letters, as problem+json when refused", async () => {
    const refused = await call("/ops/dead");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("content-type")).toBe("application/problem+json");
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    const body = (await (await call("/ops/dead?school=schB")).json()) as { items: { id: string }[] };
    expect(body.items.map((x) => x.id)).toEqual(["oA"]);
  });

  it("retry requeues its own school's row once; another school's id is not found", async () => {
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    expect((await call("/ops/dead/outbox/oB/retry", { method: "POST" })).status).toBe(404);
    expect((await call("/ops/dead/outbox/oA/retry", { method: "POST" })).status).toBe(204);
    expect((await call("/ops/dead/outbox/oA/retry", { method: "POST" })).status).toBe(404); // already pending
    expect(h.sql(`SELECT id, status, attempts FROM outbox ORDER BY id`)).toEqual([{ id: "oA", status: "pending", attempts: 0 }, { id: "oB", status: "dead", attempts: 8 }]);
    expect(h.outbox.map((m) => m.body.outboxId)).toEqual(["oA"]);
    expect(h.sql(`SELECT action, resource_id FROM audit_events`)).toEqual([{ action: "dlq.retry", resource_id: "oA" }]);
  });
});

describe("dead outbox retry", () => {
  it("a dead send the provider confirmed is not resent (409); unconfirmed dead and failed rows are", async () => {
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    const row = (id: string, status: string, pid: string | null) => h.sql(`INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, provider_message_id, created_at)
      VALUES (?, ?, 'schA', 'c', 'telegram', '1', '{"kind":"text","text":"x"}', ?, 8, ?, 0)`, id, id, status, pid);
    row("sent1", "dead", "777"); row("lost1", "dead", null); row("fail1", "failed", null);
    const r = await call("/ops/dead/outbox/sent1/retry", { method: "POST" });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { title: string }).title).toBe("already delivered, not resent");
    expect((await call("/ops/dead/outbox/lost1/retry", { method: "POST" })).status).toBe(204);
    expect((await call("/ops/dead/outbox/fail1/retry", { method: "POST" })).status).toBe(204);
    expect(h.sql(`SELECT id, status FROM outbox ORDER BY id`)).toEqual([{ id: "fail1", status: "pending" }, { id: "lost1", status: "pending" }, { id: "sent1", status: "dead" }]);
  });
});

describe("forced briefing", () => {
  it("a routine run outside 07:30-07:59 doesn't send the briefing; force=1 does", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 8, 0, 30)); // 06:00 IST
    // A period today: a teacher with nothing today and nothing pending gets no briefing (#86).
    h.sql(`INSERT INTO buildings (id, school_id, name) VALUES ('bA', 'schA', 'Main')`);
    h.sql(`INSERT INTO rooms (id, school_id, building_id, name, x, y, w, h) VALUES ('rA', 'schA', 'bA', '101', 0, 0, 1, 1)`);
    h.sql(`INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end") VALUES ('tsA', 'schA', 'tchA', 'clsA', 'rA', 'Maths', 2, '09:00', '09:45')`);
    try {
      const auth = { method: "POST", headers: { Authorization: "Bearer ops-token" } };
      expect(((await (await call("/ops/run?job=all&school=schA", auth)).json()) as any).briefing).toEqual({ sent: 0 });
      expect(((await (await call("/ops/run?job=briefing&school=schA&force=1", auth)).json()) as any).briefing).toEqual({ sent: 1 });
    } finally { vi.useRealTimers(); }
  });
});

describe("ops hardening", () => {
  it("refuses a cross-site POST even with an admin session", async () => {
    (h.env as any).ENVIRONMENT = "dev";
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    expect((await call("/ops/run?job=sweep", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("/ops/run?job=sweep", { method: "POST", headers: { origin: "https://x" } })).status).toBe(200);
  });
});

const { telegramWebhook } = await import("../../apps/app/worker/channels/gateway");
const { fakeTelegram, msgUpdate, post, queueMsg } = await import("./harness");
describe("queue consumer under deployed queue names", () => {
  for (const env of ["", "-staging", "-production", "-pr-12"]) {
    it(`processes hallpass-inbound${env} and hallpass-outbox${env}`, async () => {
      fakeTelegram();
      await telegramWebhook(post(msgUpdate({ from: 502, chat: -1009, text: "/link JOINA" })), h.env);
      const m = queueMsg(h.inbound[0]!.body);
      await worker.queue!({ queue: `hallpass-inbound${env}`, messages: [m] } as any, h.env, {} as any);
      expect(m.acked).toBe(true);
      expect(h.sql(`SELECT status, attempts FROM inbound_messages`)[0]).toEqual({ status: "done", attempts: 1 });
      expect(h.sql(`SELECT class_id FROM class_chats WHERE chat_id = '-1009'`)).toEqual([{ class_id: "clsA" }]);
      const out = queueMsg(h.outbox[0]!.body);
      await worker.queue!({ queue: `hallpass-outbox${env}`, messages: [out] } as any, h.env, {} as any);
      expect(h.sql(`SELECT status FROM outbox`)[0].status).toBe("sent");
    });
  }
  it("an unknown queue is not acked silently", async () => {
    const m = queueMsg({ inboundId: "x" });
    await expect(worker.queue!({ queue: "hallpass-dlq-staging", messages: [m] } as any, h.env, {} as any)).rejects.toThrow(/no consumer/);
    expect(m.acked).toBe(false);
  });
});

describe("gateway control", () => {
  it("a school admin cannot start or stop the shared Discord connection; only the ops token can", async () => {
    deps.session = async () => ({ userId: "admA", schoolId: "schA", role: "admin" });
    expect((await call("/ops/discord/gateway?action=stop", { method: "POST" })).status).toBe(401);
    (h.env as any).DISCORD_GW = { idFromName: () => "main", get: () => ({ status: async () => ({ enabled: false }) }) };
    expect((await call("/ops/discord/gateway", { method: "POST", headers: { Authorization: "Bearer ops-token" } })).status).toBe(200);
  });
});
