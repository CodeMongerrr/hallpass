// Spend cap: every model call for a school checks what that school was charged in the last 24 hours (ai_runs,
// failed attempts included) and is refused past the cap, so one busy or abused school cannot spend without limit.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelNotConfigured } from "../../packages/core/src";
import { d1RunSink, DEFAULT_DAILY_CAP_USD, openRouterClient, type RunSink } from "../../packages/ai/src";
import { makeEnv, seed } from "./harness";
import { db as makeDb } from "../../packages/db/src";

const NOW = new Date(Date.UTC(2026, 11, 9, 6, 0));
const H = 3_600_000;
let h: ReturnType<typeof makeEnv>;
let sink: RunSink;
const req = { task: "assignment_insight", tier: "fast" as const, promptVersion: "v", system: "s", user: "u", correlationId: "c", schoolId: "schA" };
const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { cost: 0.001 } }));
const run = (id: string, school: string, cost: number, at: number, ok = 1) =>
  h.sql(`INSERT INTO ai_runs (id, school_id, correlation_id, task, model, prompt_version, cost_usd, ok, at) VALUES (?, ?, 'c', 't', 'm', 'v', ?, ?, ?)`, id, school, cost, ok, at);
const client = (f: typeof fetch, extra: { capUsd?: number } = {}, env: Record<string, string> = {}) =>
  openRouterClient({ OPENROUTER_API_KEY: "k", ...env }, sink, { fetch: f, sleep: async () => {}, now: () => NOW, ...extra });

beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  sink = d1RunSink(makeDb(h.env.DB as never));
});

describe("daily spend cap", () => {
  it("refuses a school over the cap without calling the model, counting failed attempts", async () => {
    run("r1", "schA", DEFAULT_DAILY_CAP_USD - 1, NOW.getTime() - H);
    run("r2", "schA", 1, NOW.getTime() - 2 * H, 0); // a cut-off attempt is billed too
    const f = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    const err = await client(f).complete(req).catch((e) => e);
    expect(err).toBeInstanceOf(ModelNotConfigured);
    expect(err.detail.reason).toBe("daily_cap");
    expect(f).not.toHaveBeenCalled();
  });
  it("counts only this school and only the last 24 hours", async () => {
    run("r1", "schB", 100, NOW.getTime() - H);
    run("r2", "schA", 100, NOW.getTime() - 25 * H);
    const f = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    expect((await client(f).complete(req)).data).toBe("hi");
  });
  it("takes the school's latest policy cap, then the env cap, then the default", async () => {
    run("r1", "schA", 1.5, NOW.getTime() - H);
    const f = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    expect(await client(f, {}, { AI_DAILY_CAP_USD: "1" }).complete(req).catch((e) => e)).toBeInstanceOf(ModelNotConfigured);
    expect((await client(f).complete(req)).data).toBe("hi"); // no policy: the $5 default
    h.sql(`INSERT INTO policies (id, school_id, version, ladder, channels, approvals, ai_daily_cap_usd, created_at) VALUES ('p1', 'schA', 1, '{}', '{}', '{}', 10, 0), ('p2', 'schA', 2, '{}', '{}', '{}', 1, 0)`);
    expect(await client(f).complete(req).catch((e) => e)).toBeInstanceOf(ModelNotConfigured); // version 2 says $1
    expect((await client(f, { capUsd: 3 }).complete(req)).data).toBe("hi");
  });
  it("never caps chat routing: it decides what is unsafe, and one sender must not switch it off for the school", async () => {
    run("r1", "schA", 1000, NOW.getTime() - H);
    const f = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    expect((await client(f).complete({ ...req, task: "classify_intent" })).data).toBe("hi");
  });
  it("still answers when the spend can't be read, and never checks calls with no school", async () => {
    const f = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    const broken: RunSink = Object.assign(() => {}, { spentToday: async () => { throw new Error("D1 down"); } });
    expect((await openRouterClient({ OPENROUTER_API_KEY: "k" }, broken, { fetch: f }).complete(req)).data).toBe("hi");
    run("r1", "schA", 1000, NOW.getTime() - H);
    expect((await client(f).complete({ ...req, schoolId: undefined })).data).toBe("hi");
  });
});
