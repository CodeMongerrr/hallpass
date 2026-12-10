// The clock without cron: the Ticker alarm runs the minute and quarter-hour jobs, re-arms first, and heals itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} }, WorkflowEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
const tick = await import("../../apps/app/worker/jobs/tick");
const { Ticker } = await import("../../apps/app/worker/jobs/ticker");
import { makeEnv, seed } from "./harness";

const T = (hh: number, mm: number, ss = 0) => Date.UTC(2026, 11, 8, hh, mm, ss);
let store: Map<string, unknown>, alarm: number | null;
function ticker(env: unknown = {}) {
  store = new Map(); alarm = null;
  const ctx = { storage: {
    get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); },
    getAlarm: async () => alarm, setAlarm: async (t: number) => { alarm = t; }, deleteAlarm: async () => { alarm = null; },
  } };
  return new (Ticker as any)(ctx, env);
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("runTick", () => {
  it("runs the reconciler, doubt replies and lesson prompts every minute and the rest on quarter hours", async () => {
    const h = makeEnv(); seed(h.sql);
    expect(await tick.runTick(h.env, T(10, 7), false)).toEqual(["reconcile", "doubt_replies", "announce", "lesson_prompt"]);
    expect(await tick.runTick(h.env, T(10, 15), true)).toEqual(["reconcile", "doubt_replies", "announce", "lesson_prompt", "reminders", "briefing", "checkins", "discord_roles", "idempotency_purge", "insights", "family_digests"]);
  });
  it("one failing job doesn't stop the others or throw", async () => {
    const h = makeEnv(); seed(h.sql);
    (h.env as any).INBOUND.sendBatch = async () => { throw new Error("queue down"); };
    h.sql(`INSERT INTO inbound_messages (id, channel, provider_message_id, correlation_id, envelope, status, attempts, received_at) VALUES ('i', 'telegram', 'x', 'c', '{}', 'received', 0, 0)`);
    await expect(tick.runTick(h.env, T(10, 15), true)).resolves.toContain("reminders");
  });
});

describe("Ticker", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));

  it("ensure arms the next minute boundary once, and is idempotent", async () => {
    vi.setSystemTime(T(10, 7, 20));
    const t = ticker();
    await t.ensure();
    expect(alarm).toBe(T(10, 8));
    vi.setSystemTime(T(10, 7, 40));
    await t.ensure();
    expect(alarm).toBe(T(10, 8)); // unchanged
  });

  it("the alarm re-arms first, then runs that minute's jobs with the planned time as 'now'", async () => {
    const run = vi.spyOn(tick, "runTick").mockResolvedValue([]);
    const t = ticker({});
    vi.setSystemTime(T(10, 7, 50)); await t.ensure(); // armed for 10:08
    vi.setSystemTime(T(10, 8, 3)); // fired 3 s late
    await t.alarm();
    expect(alarm).toBe(T(10, 9));
    expect(run).toHaveBeenCalledWith({}, T(10, 8), expect.any(Boolean));
  });

  it("runs the quarter-hour jobs on :15, not on :16, and catches up a missed quarter on the next tick", async () => {
    const run = vi.spyOn(tick, "runTick").mockResolvedValue([]);
    const t = ticker({});
    const fire = async (at: number) => { store.set("state", { ...(store.get("state") as object), next: at }); vi.setSystemTime(at); await t.alarm(); };
    await fire(T(10, 15)); await fire(T(10, 16));
    expect(run.mock.calls.map((c) => c[2])).toEqual([true, false]);
    await fire(T(10, 31)); // 10:30 never fired
    expect(run.mock.calls.at(-1)![2]).toBe(true);
    await fire(T(10, 32));
    expect(run.mock.calls.at(-1)![2]).toBe(false);
  });

  it("a crashing job can't stop the clock: the next alarm is set before the jobs run", async () => {
    vi.spyOn(tick, "runTick").mockRejectedValue(new Error("boom"));
    const t = ticker({});
    vi.setSystemTime(T(10, 7, 50)); await t.ensure();
    vi.setSystemTime(T(10, 8));
    await expect(t.alarm()).resolves.toBeUndefined(); // never throws, so Cloudflare won't run the minute twice
    expect(alarm).toBe(T(10, 9));
  });

  it("stop holds against the self-healing ensure until start", async () => {
    const run = vi.spyOn(tick, "runTick").mockResolvedValue([]);
    vi.setSystemTime(T(10, 7));
    const t = ticker({});
    await t.ensure();
    expect(await t.stop()).toMatchObject({ stopped: true, nextAlarm: null });
    await t.ensure();
    expect(alarm).toBeNull();
    await t.alarm(); // a stray alarm while stopped does nothing
    expect(run).not.toHaveBeenCalled();
    expect(await t.start()).toMatchObject({ stopped: false, nextAlarm: new Date(T(10, 8)).toISOString() });
  });
});

describe("self-healing start", () => {
  it("the first request an isolate serves calls ensure(); later ones don't", async () => {
    const worker = (await import("../../apps/app/worker/index")).default;
    const h = makeEnv(); seed(h.sql);
    const ensure = vi.fn(async () => ({}));
    (h.env as any).TICKER = { idFromName: () => "ticker", get: () => ({ ensure }) };
    await worker.fetch!(new Request("https://x/api/health") as any, h.env, {} as any);
    await worker.fetch!(new Request("https://x/api/health") as any, h.env, {} as any);
    expect(ensure).toHaveBeenCalledTimes(1);
  });
});
