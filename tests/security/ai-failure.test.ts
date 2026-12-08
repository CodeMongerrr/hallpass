// Model failures never leave anything pending: retry while it can, then tell the person, audit, park it for a retry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkflowEntrypoint: class { constructor(_c: unknown, readonly env: unknown) {} } }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error { constructor(m: string, n?: string) { super(m); this.name = n ?? "NonRetryableError"; } } }));
const { ParseDocument } = await import("../../apps/app/worker/jobs/parse-document");
const { processInbound, MODEL_BUSY_REPLY, MODEL_UNREADABLE_REPLY, MAX_INBOUND_ATTEMPTS } = await import("../../apps/app/worker/channels/inbound");
const { telegramWebhook } = await import("../../apps/app/worker/channels/gateway");
const { deps } = await import("../../apps/app/worker/channels/deps");
const { UpstreamError, ValidationError } = await import("../../packages/core/src/index");
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
beforeEach(() => { h = makeEnv(); seed(h.sql); fakeTelegram(); });
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });
const texts = () => h.sql(`SELECT payload FROM outbox`).map((r) => JSON.parse(r.payload).text as string);

describe("inbound message, model failure", () => {
  async function arrive() {
    await telegramWebhook(post(msgUpdate({ from: 501, chat: 501, text: "stuck on Q3" })), h.env);
    return h.inbound.at(-1)!.body.inboundId as string;
  }

  it("UpstreamError before the last attempt: retried quietly", async () => {
    deps.classify = async () => { throw new UpstreamError("model down"); };
    const id = await arrive();
    await expect(processInbound(h.env, id)).rejects.toThrow("model down");
    expect(h.sql(`SELECT status FROM inbound_messages`)[0].status).toBe("failed");
    expect(texts()).toEqual([]);
  });

  it("UpstreamError on the last attempt: plain-words reply, audit, parked dead for a dashboard retry", async () => {
    deps.classify = async () => { throw new UpstreamError("model down"); };
    const id = await arrive();
    h.sql(`UPDATE inbound_messages SET attempts = ?`, MAX_INBOUND_ATTEMPTS - 1);
    await expect(processInbound(h.env, id)).rejects.toMatchObject({ code: "model_failure", retryable: false });
    expect(h.sql(`SELECT status, school_id FROM inbound_messages`)[0]).toEqual({ status: "dead", school_id: "schA" });
    expect(texts()).toEqual([MODEL_BUSY_REPLY]);
    expect(h.sql(`SELECT action, outcome FROM audit_events`)).toEqual([{ action: "model_failure", outcome: "failed" }]);
  });

  it("ValidationError: no retry, asks for a readable resend", async () => {
    deps.classify = async () => { throw new ValidationError("unreadable"); };
    const id = await arrive();
    await expect(processInbound(h.env, id)).rejects.toMatchObject({ retryable: false });
    expect(h.sql(`SELECT status FROM inbound_messages`)[0].status).toBe("dead");
    expect(texts()).toEqual([MODEL_UNREADABLE_REPLY]);
  });

  it("a dashboard retry after the failure gets a real answer, not a deduped one", async () => {
    deps.classify = async () => { throw new ValidationError("unreadable"); };
    const id = await arrive();
    await processInbound(h.env, id).catch(() => undefined);
    deps.classify = original.classify;
    deps.handle = async (ctx) => { await ctx.reply("Here is your work"); };
    h.sql(`UPDATE inbound_messages SET status = 'received', attempts = 0`);
    expect(await processInbound(h.env, id)).toBe("done");
    expect(texts()).toEqual([MODEL_UNREADABLE_REPLY, "Here is your work"]);
  });
});

describe("ParseDocument, model failure", () => {
  // A minimal Workflows step: runs each step, retries `limit` times unless the error is NonRetryable.
  const step = (decision = "rejected") => ({
    do: async (_n: string, a: unknown, b?: () => Promise<unknown>) => {
      const fn = (b ?? a) as () => Promise<unknown>;
      const limit = b ? ((a as { retries?: { limit: number } }).retries?.limit ?? 0) : 0;
      for (let i = 0; ; i++) {
        try { return await fn(); } catch (err) { if ((err as Error).name === "ValidationError" || i >= limit) throw err; }
      }
    },
    waitForEvent: async () => ({ payload: { decision, by: "tchA" } }),
  });
  const run = (instanceId: string) => new (ParseDocument as any)({}, h.env).run(
    { instanceId, payload: { schoolId: "schA", documentId: "doc1", correlationId: "c1", requestedBy: "tchA" } }, step());

  it("UpstreamError after the step's retries: proposal failed, audited, teacher told to press Retry", async () => {
    let calls = 0;
    deps.extract = async () => { calls++; throw new UpstreamError("model down"); };
    expect(await run("wf1")).toEqual({ proposalId: "doc_doc1", state: "failed" });
    expect(calls).toBe(4);
    expect(h.sql(`SELECT state, workflow_id FROM proposals`)).toEqual([{ state: "failed", workflow_id: "wf1" }]);
    expect(h.sql(`SELECT action FROM audit_events`)).toEqual([{ action: "model_failure" }]);
    expect(texts()[0]).toMatch(/approvals list; press Retry/);
  });

  it("ValidationError: one try, asks for a readable file", async () => {
    let calls = 0;
    deps.extract = async () => { calls++; throw new ValidationError("unreadable"); };
    expect(await run("wf2")).toMatchObject({ state: "failed" });
    expect(calls).toBe(1);
    expect(texts()[0]).toMatch(/send it again as a PDF/);
  });

  it("Retry starts over on the same proposal row", async () => {
    deps.extract = async () => { throw new UpstreamError("down"); };
    await run("wf3");
    deps.extract = async () => ({ intent: "create_assignment", payload: { classId: "clsA" }, ambiguities: [], summary: "Essay due Friday" });
    expect(await run("wf4")).toMatchObject({ state: "rejected" });
    expect(h.sql(`SELECT state, workflow_id, intent FROM proposals`)).toEqual([{ state: "pending", workflow_id: "wf4", intent: "create_assignment" }]);
  });
});
