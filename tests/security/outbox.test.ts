// Outbox: no double sends, 429 back-off, permanent failures stop, quiet hours hold.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliver, enqueue, MAX_SEND_ATTEMPTS } from "../../apps/app/worker/channels/outbox";
import { reconcile } from "../../apps/app/worker/jobs/reconcile";
import { fakeTelegram, makeEnv, queueMsg } from "./harness";

let h: ReturnType<typeof makeEnv>;
beforeEach(() => { h = makeEnv(); });
afterEach(() => vi.unstubAllGlobals());

const put = (idemKey = "k1", notBefore?: number) =>
  enqueue(h.env, { idemKey, schoolId: "schA", correlationId: "c1", chatId: "501", payload: { kind: "text", text: "hi" }, notBefore });
const row = (id: string) => h.sql(`SELECT status, attempts, error, provider_message_id, not_before FROM outbox WHERE id = ?`, id)[0];

describe("outbox", () => {
  it("the same idempotency key is one row and one send, even when delivered twice", async () => {
    const api = fakeTelegram();
    const id = await put(); expect(await put()).toBe(id);
    expect(h.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(1);
    const m1 = queueMsg({ outboxId: id }), m2 = queueMsg({ outboxId: id });
    await deliver(h.env, m1 as any); await deliver(h.env, m2 as any);
    expect(api.sends()).toHaveLength(1);
    expect(m1.acked && m2.acked).toBe(true);
    expect(row(id)).toMatchObject({ status: "sent", provider_message_id: "1000" });
    await put(); expect(h.outbox).toHaveLength(2); // a sent row is not queued again
  });

  it("Activity: a send the chat app took is 'accepted'; a send with no answer at all is 'uncertain', under the message's reference", async () => {
    fakeTelegram();
    const id = await put();
    await deliver(h.env, queueMsg({ outboxId: id }) as any);
    expect(h.sql(`SELECT action, outcome, correlation_id FROM audit_events`)).toEqual([{ action: "delivery.accepted", outcome: "ok", correlation_id: "c1" }]);
    expect(JSON.stringify(h.sql(`SELECT detail FROM audit_events`))).not.toMatch(/501|hi/); // never the chat id or the text
    h.sql(`DELETE FROM audit_events`);
    vi.stubGlobal("fetch", async () => { throw new TypeError("network down"); });
    const id2 = await put("k2");
    const m = queueMsg({ outboxId: id2 }); await deliver(h.env, m as any);
    expect(m.retried).toBeTruthy();
    expect(h.sql(`SELECT action, outcome FROM audit_events`)).toEqual([{ action: "delivery.uncertain", outcome: "skipped" }]);
  });

  it("a concurrent delivery holding the lease is not doubled", async () => {
    const api = fakeTelegram();
    const id = await put();
    h.sql(`UPDATE outbox SET locked_until = ? WHERE id = ?`, Date.now() + 30_000, id);
    const m = queueMsg({ outboxId: id });
    await deliver(h.env, m as any);
    expect(api.sends()).toHaveLength(0);
    expect(m.retried).toEqual({ delaySeconds: 30 });
  });

  it("429 waits exactly what Telegram says", async () => {
    fakeTelegram((method) => (method === "sendMessage" ? { status: 429, json: { ok: false, description: "Too Many Requests", parameters: { retry_after: 17 } } } : undefined));
    const id = await put(); const m = queueMsg({ outboxId: id });
    await deliver(h.env, m as any);
    expect(m.retried).toEqual({ delaySeconds: 17 });
    expect(row(id)).toMatchObject({ status: "pending", error: "429 Too Many Requests" });
    expect(await reconcile(h.env, Date.now() + 5_000)).toMatchObject({ inbound: 0, outbox: 0 }); // reconciler leaves backoff alone
  });

  it("403 (blocked the bot) fails for good, is audited, and is not retried", async () => {
    fakeTelegram((method) => (method === "sendMessage" ? { status: 403, json: { ok: false, description: "Forbidden: bot was blocked by the user" } } : undefined));
    const id = await put(); const m = queueMsg({ outboxId: id });
    await deliver(h.env, m as any);
    expect(m.acked).toBe(true); expect(m.retried).toBeUndefined();
    expect(row(id).status).toBe("failed");
    expect(h.sql(`SELECT action, outcome FROM audit_events`)).toEqual([{ action: "send_failure", outcome: "failed" }]);
  });

  it("5xx backs off, then goes dead after the last attempt", async () => {
    fakeTelegram((method) => (method === "sendMessage" ? { status: 502, json: { ok: false, description: "Bad Gateway" } } : undefined));
    const id = await put();
    const m = queueMsg({ outboxId: id }); await deliver(h.env, m as any);
    expect(m.retried!.delaySeconds).toBeGreaterThanOrEqual(8); // 10 s with +-20% jitter
    expect(m.retried!.delaySeconds).toBeLessThanOrEqual(12);
    h.sql(`UPDATE outbox SET attempts = ?, not_before = NULL WHERE id = ?`, MAX_SEND_ATTEMPTS - 1, id);
    const last = queueMsg({ outboxId: id }); await deliver(h.env, last as any);
    expect(row(id).status).toBe("dead"); expect(last.acked).toBe(true);
  });

  it("a network timeout is retryable, not a crash", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); }));
    const id = await put(); const m = queueMsg({ outboxId: id });
    await deliver(h.env, m as any);
    expect(m.retried).toBeDefined();
    expect(row(id).error).toMatch(/599 network: TimeoutError/);
  });

  it("quiet hours: held until not_before without using up retries", async () => {
    const api = fakeTelegram();
    const at = Date.now() + 9 * 3_600_000;
    const id = await put("quiet", at);
    expect(h.outbox[0]!.delaySeconds).toBeGreaterThan(9 * 3600 - 5);
    const m = queueMsg({ outboxId: id }); await deliver(h.env, m as any); // delivered early (or a 12 h cap)
    expect(api.sends()).toHaveLength(0);
    expect(m.acked).toBe(true); expect(m.retried).toBeUndefined();
    expect(h.outbox.at(-1)!.delaySeconds).toBeGreaterThan(9 * 3600 - 5);
  });

  it("message text never lands in the error column", async () => {
    fakeTelegram((method) => (method === "sendMessage" ? { status: 400, json: { ok: false, description: "Bad Request: chat not found" } } : undefined));
    const id = await enqueue(h.env, { idemKey: "pii", schoolId: "schA", correlationId: "c", chatId: "1", payload: { kind: "text", text: "Riya's phone 98450 12345" } });
    await deliver(h.env, queueMsg({ outboxId: id }) as any);
    expect(row(id).error).toBe("400 Bad Request: chat not found");
  });
});

describe("reconciler", () => {
  it("parks rows that ran out of attempts while stuck, instead of leaving them forever", async () => {
    const id = await put("stuck");
    h.sql(`UPDATE outbox SET attempts = ?, locked_until = ? WHERE id = ?`, MAX_SEND_ATTEMPTS, Date.now() - 1, id);
    h.sql(`INSERT INTO inbound_messages (id, channel, provider_message_id, correlation_id, envelope, status, attempts, locked_until, received_at)
      VALUES ('in1', 'telegram', 'x:1', 'c', '{"text":"secret","from":{"channelUserId":"1","displayName":"Riya"}}', 'processing', 5, ?, 0)`, Date.now() - 1);
    expect(await reconcile(h.env)).toMatchObject({ dead: 2 });
    expect(row(id).status).toBe("dead");
    expect(h.sql(`SELECT status FROM inbound_messages WHERE id = 'in1'`)[0].status).toBe("dead"); // kept for a retry from the dashboard
    expect(h.sql(`SELECT action FROM audit_events`)).toEqual([{ action: "send_failure" }]);
  });
});

describe("dead inbound rows", () => {
  it("a linked person's dead message is visible to their school and keeps its text for a retry", async () => {
    const { seed } = await import("./harness");
    const { telegramWebhook } = await import("../../apps/app/worker/channels/gateway");
    const { processInbound } = await import("../../apps/app/worker/channels/inbound");
    const { deps } = await import("../../apps/app/worker/channels/deps");
    const { listDead } = await import("../../apps/app/worker/jobs/dlq");
    const { post, msgUpdate } = await import("./harness");
    seed(h.sql); fakeTelegram();
    const orig = deps.handle;
    deps.handle = async () => { const { ValidationError } = await import("../../packages/core/src/index"); throw new ValidationError("bad"); };
    try {
      await telegramWebhook(post(msgUpdate({ from: 501, chat: 501, text: "keep me" })), h.env);
      await expect(processInbound(h.env, h.inbound[0]!.body.inboundId)).rejects.toThrow();
    } finally { deps.handle = orig; }
    expect((await listDead(h.env, "schA")).map((x) => x.kind)).toEqual(["inbound"]);
    expect(h.sql(`SELECT json_extract(envelope, '$.text') AS t FROM inbound_messages`)[0].t).toBe("keep me");
  });
});

describe("delivered but not marked sent", () => {
  it("if the provider took it and the 'sent' update fails, the retry closes it instead of sending again", async () => {
    const api = fakeTelegram();
    const id = await put("acc");
    const prepare = h.env.DB.prepare.bind(h.env.DB);
    (h.env.DB as any).prepare = (sql: string) => { if (sql.includes("SET status = 'sent', provider_message_id")) throw new Error("D1 busy"); return prepare(sql); };
    const m1 = queueMsg({ outboxId: id });
    await deliver(h.env, m1 as any);
    (h.env.DB as any).prepare = prepare;
    expect(api.sends()).toHaveLength(1);
    expect(row(id)).toMatchObject({ status: "pending", provider_message_id: "1000" });
    const m2 = queueMsg({ outboxId: id }); // the retry, or the reconciler
    await deliver(h.env, m2 as any);
    expect(api.sends()).toHaveLength(1); // not sent twice
    expect(row(id).status).toBe("sent");
    expect(m2.acked).toBe(true);
  });

  it("on the last attempt, a delivered message whose bookkeeping failed is never marked dead", async () => {
    const api = fakeTelegram();
    const id = await put("last");
    h.sql(`UPDATE outbox SET attempts = ? WHERE id = ?`, MAX_SEND_ATTEMPTS - 1, id);
    const prepare = h.env.DB.prepare.bind(h.env.DB);
    let fail = 1;
    (h.env.DB as any).prepare = (sql: string) => { if (fail-- > 0 && sql.includes("SET status = 'sent', provider_message_id")) throw new Error("D1 busy"); return prepare(sql); };
    await deliver(h.env, queueMsg({ outboxId: id }) as any);
    (h.env.DB as any).prepare = prepare;
    expect(api.sends()).toHaveLength(1);
    expect(row(id).status).toBe("sent");
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'send_failure'`)[0].n).toBe(0);
  });
});
