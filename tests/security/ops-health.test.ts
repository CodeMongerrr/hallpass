// #88: an admin can tell from Operations what a stalled job, an exhausted budget or a provider outage affects, and
// whether a retry is safe, without SQL or provider logs. One school's view never shows another school's rows.
import { beforeEach, describe, expect, it } from "vitest";
import { health } from "../../apps/app/worker/jobs/health";
import { listDead, retryDead } from "../../apps/app/worker/jobs/dlq";
import { makeEnv, seed } from "./harness";

const NOW = Date.UTC(2026, 11, 9, 5, 0); // 10:30 IST
const MIN = 60_000;
let h: ReturnType<typeof makeEnv>;
beforeEach(() => { h = makeEnv(); seed(h.sql); });

const out = (id: string, key: string, o: { school?: string; status?: string; error?: string | null; at?: number; chat?: string; payload?: object; provider?: string } = {}) =>
  h.sql(`INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, error, provider_message_id, created_at) VALUES (?, ?, ?, 'c', 'telegram', ?, ?, ?, 3, ?, ?, ?)`,
    id, key, o.school ?? "schA", o.chat ?? "501", JSON.stringify(o.payload ?? { kind: "text", text: "x" }), o.status ?? "pending", o.error ?? null, o.provider ?? null, o.at ?? NOW - MIN);

describe("health", () => {
  it("all quiet is healthy; the clock without a binding is unknown, not an error", async () => {
    const r = await health(h.env, "schA", NOW);
    expect(r).toMatchObject({ overall: "healthy", clock: { status: "unknown" }, sends: { status: "healthy", pending: 0, oldestPending: null } });
  });

  it("a stalled send is delayed, with its age and the workflow it holds up; another school's backlog doesn't count", async () => {
    out("o1", "remind:w1:overdue:2026-12-08T00:00:00.000Z:501", { at: NOW - 30 * MIN });
    out("o2", "announce:a1:telegram:-1002", { school: "schB", at: NOW - 60 * MIN });
    const r = await health(h.env, "schA", NOW);
    expect(r.overall).toBe("delayed");
    expect(r.sends).toMatchObject({ status: "delayed", pending: 1, oldestPending: new Date(NOW - 30 * MIN).toISOString() });
    expect(r.impact).toEqual([{ key: "reminders", label: "Reminders to students and families", failed: 0, late: 1 }]);
  });

  it("a quiet-hours hold is not a delay", async () => {
    h.sql(`INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, not_before, created_at) VALUES ('q1', 'remind:x', 'schA', 'c', 'telegram', '501', '{}', 'pending', 0, ?, ?)`, NOW + 8 * 60 * MIN, NOW - 60 * MIN);
    expect((await health(h.env, "schA", NOW)).sends).toMatchObject({ status: "healthy", pending: 0, heldForQuietHours: 1 });
  });

  it("an exhausted budget says so, with what still works", async () => {
    h.sql(`INSERT INTO ai_runs (id, school_id, correlation_id, task, model, prompt_version, cost_usd, ok, at) VALUES ('r1', 'schA', 'c', 'assignment_insight', 'm', 'v', 0.6, 1, ?)`, NOW - 30 * MIN);
    h.sql(`INSERT INTO ai_runs (id, school_id, correlation_id, task, model, prompt_version, cost_usd, ok, at) VALUES ('r2', 'schB', 'c', 'gen_parent_digest', 'm', 'v', 5, 1, ?)`, NOW - 30 * MIN);
    const r = await health(h.env, "schA", NOW);
    expect(r.overall).toBe("budget");
    expect(r.budgets.find((b) => b.task === "assignment_insight")).toMatchObject({ status: "budget", spentUsd: 0.6, limitUsd: 0.5, fallback: expect.stringMatching(/last summary/) });
    expect(r.budgets.find((b) => b.task === "gen_parent_digest")).toMatchObject({ status: "healthy", spentUsd: 0 });
  });

  it("repeated provider errors in the last hour read as the provider being unavailable", async () => {
    for (const n of [1, 2, 3]) out(`p${n}`, `reply:e${n}:0`, { error: "502 Bad Gateway" });
    const r = await health(h.env, "schA", NOW);
    expect(r).toMatchObject({ overall: "provider", sends: { status: "provider" } });
  });
});

describe("failed deliveries", () => {
  it("each says its workflow, who would get it and whether a retry can work, with no chat ids", async () => {
    out("f1", "remind:w1:overdue:2026-12-08T00:00:00.000Z:501", { status: "failed", error: "403 Forbidden: bot was blocked by the user" });
    out("f2", "reply:e1:0", { status: "dead", payload: { kind: "followup", token: "t", text: "x" }, chat: "dm:801" });
    out("f3", "announce:a1:telegram:-1001", { status: "dead", provider: "77", chat: "-1001" });
    out("f4", "reply:e9:0", { school: "schB", status: "failed" });
    const items = await listDead(h.env, "schA");
    const by = Object.fromEntries(items.map((x) => [x.id, x]));
    expect(Object.keys(by).sort()).toEqual(["f1", "f2", "f3"]);
    expect(by.f1).toMatchObject({ workflow: "Reminders to students and families", audience: "To a student", retry: { ok: true, note: expect.stringMatching(/Rechecked first/) } });
    expect(by.f2!.retry).toMatchObject({ ok: false });
    expect(by.f3).toMatchObject({ workflow: "New assignments posted to classes", audience: "To a class chat", retry: { ok: false } });
    expect(JSON.stringify(items)).not.toMatch(/501|801|-1001/);
  });

  it("a retry queues once even if clicked twice; an expired or delivered one is refused; recovery can be partial", async () => {
    out("f1", "remind:a", { status: "failed" }); out("f2", "remind:b", { status: "dead" });
    out("x1", "reply:e1:0", { status: "dead", payload: { kind: "followup", token: "t", text: "x" } });
    out("x2", "announce:a1:telegram:-1001", { status: "dead", provider: "77" });
    await retryDead(h.env, "schA", "outbox", "f1", "admA", "c1");
    await expect(retryDead(h.env, "schA", "outbox", "f1", "admA", "c2")).rejects.toThrow();
    expect(h.outbox.filter((m) => m.body.outboxId === "f1")).toHaveLength(1);
    await expect(retryDead(h.env, "schA", "outbox", "x1", "admA", "c3")).rejects.toThrow(/expired/);
    await expect(retryDead(h.env, "schA", "outbox", "x2", "admA", "c4")).rejects.toThrow(/already delivered/);
    await expect(retryDead(h.env, "schB", "outbox", "f2", "admB", "c5")).rejects.toThrow(); // another school's admin
    expect((await listDead(h.env, "schA")).map((x) => x.id).sort()).toEqual(["f2", "x1", "x2"]);
  });
});
