// Forged and replayed webhooks. Exactly-once from Telegram update to handler.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps } from "../../apps/app/worker/channels/deps";
import { reconcile } from "../../apps/app/worker/jobs/reconcile";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const handled = vi.fn();
const original = { ...deps };
beforeEach(() => {
  h = makeEnv(); seed(h.sql); fakeTelegram();
  deps.handle = async (ctx) => { handled(ctx.envelope.providerMessageId); };
});
afterEach(() => { Object.assign(deps, original); handled.mockReset(); vi.unstubAllGlobals(); });

describe("forged webhook", () => {
  for (const [label, secret] of [["no header", ""], ["wrong secret", "nope"], ["same length, one char off", "s3cret-webhook-tokeN"], ["prefix", "s3cret"]] as const) {
    it(`rejects ${label} and stores nothing`, async () => {
      const res = await telegramWebhook(post(msgUpdate({ from: 501, chat: -1001, text: "hi" }), secret), h.env);
      expect(res.status).toBe(401);
      expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
      expect(h.inbound).toHaveLength(0);
    });
  }
  it("refuses when the server has no secret configured", async () => {
    (h.env as any).TELEGRAM_WEBHOOK_SECRET = "";
    expect((await telegramWebhook(post(msgUpdate({ from: 501, chat: -1001, text: "hi" }), ""), h.env)).status).toBe(401);
  });
  it("rejects an oversized body before parsing it", async () => {
    const req = new Request("https://x/webhooks/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "s3cret-webhook-token" }, body: "x".repeat(1_000_001) });
    expect((await telegramWebhook(req, h.env)).status).toBe(413);
  });
  it("rejects malformed JSON", async () => {
    const req = new Request("https://x/webhooks/telegram", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "s3cret-webhook-token" }, body: "{not json" });
    expect((await telegramWebhook(req, h.env)).status).toBe(400);
  });
});

describe("replayed update", () => {
  it("a message in a linked group reaches the handler exactly once, however often Telegram retries", async () => {
    const u = msgUpdate({ from: 501, chat: -1001, text: "stuck on Q3", id: 77 });
    for (let i = 0; i < 3; i++) expect((await telegramWebhook(post(u), h.env)).status).toBe(200);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(1);
    expect(h.inbound).toHaveLength(1);
    // the queue may deliver the same message twice; the claim lets only one through
    const id = h.inbound[0]!.body.inboundId;
    expect(await processInbound(h.env, id)).toBe("done");
    expect(await processInbound(h.env, id)).toBe("skipped");
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it("the same message under a new update_id is still one message", async () => {
    const a = msgUpdate({ from: 501, chat: -1001, text: "hello", id: 88 });
    const b = { ...a, update_id: a.update_id + 1000 };
    await telegramWebhook(post(a), h.env); await telegramWebhook(post(b), h.env);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(1);
  });

  it("a stored update whose enqueue failed is still answered 200 and picked up by the reconciler", async () => {
    const u = msgUpdate({ from: 501, chat: -1001, text: "hi", id: 99 });
    const send = (h.env as any).INBOUND.send;
    (h.env as any).INBOUND.send = async () => { throw new Error("queue down"); };
    expect((await telegramWebhook(post(u), h.env)).status).toBe(200); // stored = safe
    (h.env as any).INBOUND.send = send;
    expect(await reconcile(h.env)).toMatchObject({ inbound: 0, outbox: 0 }); // too fresh: may still be in flight
    expect(await reconcile(h.env, Date.now() + 120_000)).toMatchObject({ inbound: 1, outbox: 0 });
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(await reconcile(h.env, Date.now() + 120_000)).toMatchObject({ inbound: 0, outbox: 0 }); // done rows stay done
  });

  it("a consumer that crashed mid-message is retried once its lease runs out", async () => {
    await telegramWebhook(post(msgUpdate({ from: 501, chat: -1001, text: "x", id: 5 })), h.env);
    const id = h.inbound[0]!.body.inboundId;
    h.sql(`UPDATE inbound_messages SET status = 'processing', locked_until = ? WHERE id = ?`, Date.now() + 60_000, id);
    expect(await processInbound(h.env, id)).toBe("skipped");
    h.sql(`UPDATE inbound_messages SET locked_until = ? WHERE id = ?`, Date.now() - 1, id);
    expect(await processInbound(h.env, id)).toBe("done");
  });

  it("a replayed button press decides a proposal once", async () => {
    h.sql(`INSERT INTO proposals (id, school_id, correlation_id, source, source_id, intent, payload, ambiguities, state, requested_by, workflow_id, created_at)
      VALUES ('p1', 'schA', 'c', 'document', 'd1', 'create_assignment', '{"classId":"clsA"}', '[]', 'pending', 'tchA', 'wf1', 0)`);
    const press = (n: number) => ({ update_id: 9000 + n, callback_query: { id: `cbq${n}`, from: { id: 502, is_bot: false, first_name: "T" }, data: "p:p1:approve", message: { message_id: 1, chat: { id: 502, type: "private" } } } });
    for (const n of [1, 2]) { await telegramWebhook(post(press(n)), h.env); }
    for (const m of h.inbound) await processInbound(h.env, m.body.inboundId);
    expect(h.sql(`SELECT state, decided_by FROM proposals WHERE id = 'p1'`)[0]).toEqual({ state: "approved", decided_by: "tchA" });
    expect(h.workflowEvents).toHaveLength(1);
  });
});
