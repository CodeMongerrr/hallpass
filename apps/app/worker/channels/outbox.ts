// Every outbound message is an outbox row first (idempotent on idem_key), then a queue message.
// The consumer claims the row with a lease, sends, records the provider id. Crash after send and before
// the update can still resend once: Telegram has no idempotency key, so this is at-least-once by design.
import { staleReminder } from "../jobs/reminder-check";
import { Discord, ProviderError, Telegram, WA_WINDOW_MS, WhatsApp, type Button, type WaTemplate } from "@hallpass/channels";

export type OutPayload =
  // template: what WhatsApp sends instead when the person's last message is over 24 h old (Meta allows only templates then)
  // newTopic: open a forum topic (Telegram) or forum post (Discord) with this name and post into it; assignmentId
  // records the Telegram topic on the assignment, so replies in that topic are about it.
  | { kind: "text"; text: string; buttons?: Button[][]; replyTo?: string; template?: WaTemplate; newTopic?: string; assignmentId?: string }
  // notice: what to tell the person once the delete has worked, or failed for good
  | { kind: "delete"; messageId: string; notice?: { chatId: string; done: string; failed: string } }
  | { kind: "followup"; token: string; text: string; buttons?: Button[][] }; // Discord interaction reply, ephemeral

export type OutboxMsg = { outboxId: string };
// A template parameter may not hold new lines, tabs or more than 4 spaces in a row.
export const oneLine = (t: string) => t.replace(/\s*\n+\s*/g, " · ").replace(/\t/g, " ").replace(/ {5,}/g, "    ").slice(0, 1000);

export const tg = (env: Env) => new Telegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_WEBHOOK_SECRET, undefined, env.TELEGRAM_BOT_USERNAME);
export const wa = (env: Env) => new WhatsApp(env.WHATSAPP_TOKEN ?? "", env.WHATSAPP_PHONE_NUMBER_ID ?? "", env.WHATSAPP_APP_SECRET ?? "", env.WHATSAPP_VERIFY_TOKEN ?? "");
const dc = (env: Env) => new Discord(env.DISCORD_BOT_TOKEN, env.DISCORD_APP_ID, env.DISCORD_PUBLIC_KEY);

const MAX_DELAY_S = 43_200; // Queues cap delaySeconds at 12 h; longer waits re-queue on arrival
const LEASE_MS = 30_000;
export const MAX_SEND_ATTEMPTS = 8; // matches max_retries in wrangler.jsonc
const delayFor = (notBefore: number | null | undefined, now = Date.now()) =>
  notBefore && notBefore > now ? Math.min(MAX_DELAY_S, Math.ceil((notBefore - now) / 1000)) : 0;

// Has this WhatsApp user written to us in the last 24 h? Read from our own inbound log.
async function inWindow(env: Env, waId: string) {
  const r = await env.DB.prepare(`SELECT max(received_at) AS at FROM inbound_messages WHERE channel = 'whatsapp' AND json_extract(envelope, '$.from.channelUserId') = ?`)
    .bind(waId).first<{ at: number | null }>();
  return !!r?.at && Date.now() - r.at < WA_WINDOW_MS;
}

export async function enqueue(env: Env, o: {
  idemKey: string; schoolId: string | null; correlationId: string; chatId: string; topicId?: string; channel?: string;
  payload: OutPayload; notBefore?: number;
}): Promise<string> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, topic_id, payload, status, attempts, not_before, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT(idem_key) DO NOTHING`,
  ).bind(crypto.randomUUID(), o.idemKey, o.schoolId, o.correlationId, o.channel ?? "telegram", o.chatId, o.topicId ?? null, JSON.stringify(o.payload), o.notBefore ?? null, now).run();
  const row = await env.DB.prepare(`SELECT id, status, not_before FROM outbox WHERE idem_key = ?`).bind(o.idemKey).first<{ id: string; status: string; not_before: number | null }>();
  // Pending rows are (re)queued: harmless, the lease stops a double send. Sent rows are left alone.
  if (row!.status === "pending") await env.OUTBOX.send({ outboxId: row!.id } satisfies OutboxMsg, { delaySeconds: delayFor(row!.not_before, now) });
  return row!.id;
}

type Row = { id: string; idem_key: string; school_id: string | null; correlation_id: string; channel: string; chat_id: string; topic_id: string | null; payload: string; attempts: number };

export async function deliver(env: Env, msg: Message<OutboxMsg>): Promise<void> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `UPDATE outbox SET locked_until = ?, attempts = attempts + 1
     WHERE id = ? AND status = 'pending' AND provider_message_id IS NULL AND (locked_until IS NULL OR locked_until < ?) AND (not_before IS NULL OR not_before <= ?)
     RETURNING id, idem_key, school_id, correlation_id, channel, chat_id, topic_id, payload, attempts`,
  ).bind(now + LEASE_MS, msg.body.outboxId, now, now).first<Row>();

  if (!row) {
    const cur = await env.DB.prepare(`SELECT status, not_before, provider_message_id FROM outbox WHERE id = ?`).bind(msg.body.outboxId).first<{ status: string; not_before: number | null; provider_message_id: string | null }>();
    if (!cur || cur.status !== "pending") return msg.ack(); // sent, failed or unknown: nothing to do
    if (cur.provider_message_id) {
      // The provider took it, but marking it sent failed last time: close it now, never send it again.
      await env.DB.prepare(`UPDATE outbox SET status = 'sent', error = NULL, locked_until = NULL, payload = json_remove(payload, '$.token') WHERE id = ? AND status = 'pending'`).bind(msg.body.outboxId).run();
      return msg.ack();
    }
    if (cur.not_before && cur.not_before > now) {
      // Quiet hours: a fresh delayed message, so waiting does not use up retries.
      await env.OUTBOX.send(msg.body, { delaySeconds: delayFor(cur.not_before, now) });
      return msg.ack();
    }
    return msg.retry({ delaySeconds: 30 }); // another delivery holds the lease
  }

  const p = JSON.parse(row.payload) as OutPayload;
  let providerId: string | null = null;
  const notify = async (outcome: "done" | "failed") => {
    if (p.kind !== "delete" || !p.notice) return;
    await enqueue(env, { idemKey: `deleted:${row.id}`, schoolId: row.school_id, correlationId: row.correlation_id, channel: row.channel, chatId: p.notice.chatId,
      payload: { kind: "text", text: p.notice[outcome] } }).catch(() => undefined); // the delete's own outcome is already recorded
  };
  try {
    // A reminder whose reason has gone (handed in overnight, assignment closed, family withdrew) is not sent.
    const stale = await staleReminder(env, row);
    if (stale) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE outbox SET status = 'cancelled', error = ?, locked_until = NULL WHERE id = ?`).bind(`suppressed: ${stale}`, row.id),
        env.DB.prepare(`UPDATE reminder_decisions SET decision = 'suppressed' WHERE outbox_id = ?`).bind(row.id),
        // Activity: under the message's reference (the assignment's story for reminders), with the reason, never the text.
        ...(row.school_id ? [env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, 'system', 'reminder.suppressed', 'outbox', ?, 'skipped', ?, ?)`)
          .bind(crypto.randomUUID(), row.school_id, row.correlation_id, row.id, JSON.stringify({ reason: stale }), Date.now())] : []),
      ]);
      return msg.ack();
    }
    const api = row.channel === "discord" ? dc(env) : row.channel === "whatsapp" ? wa(env) : tg(env);
    if (p.kind === "text" && p.newTopic && row.channel === "telegram" && !row.topic_id) {
      // The topic id is stored before the message is sent, so a retry posts into this topic instead of opening another.
      // 400: Topics are off or the bot may not open one. The post still goes out, without a topic.
      row.topic_id = await tg(env).createForumTopic(row.chat_id, p.newTopic).catch((err) => {
        if (err instanceof ProviderError && err.status === 400) return null;
        throw err;
      });
      if (row.topic_id) await env.DB.batch([
        env.DB.prepare(`UPDATE outbox SET topic_id = ? WHERE id = ?`).bind(row.topic_id, row.id),
        ...(p.assignmentId ? [env.DB.prepare(`UPDATE assignments SET telegram_topic_id = ? WHERE id = ? AND telegram_topic_id IS NULL`).bind(row.topic_id, p.assignmentId)] : []),
      ]);
    }
    if (p.kind === "text" && p.newTopic && row.channel === "discord") {
      // A forum post is created together with its first message.
      providerId = (await dc(env).call<{ id: string }>("POST", `/channels/${row.chat_id}/threads`, { name: p.newTopic.slice(0, 100), message: { content: p.text.slice(0, 2000), allowed_mentions: { parse: [] } } })).id;
    }
    else if (p.kind === "followup") providerId = (await dc(env).followup(p.token, p.text, p.buttons)).providerMessageId;
    else if (p.kind === "text" && row.channel === "whatsapp" && !(await inWindow(env, row.chat_id))) {
      // Outside the 24 h window Meta refuses free text: send the template, or fail clearly (never silently drop).
      // The school's approved update template carries the message as its one parameter (Meta: one line, 1024 max).
      const fallback = env.WHATSAPP_TEMPLATE ? { name: env.WHATSAPP_TEMPLATE, lang: env.WHATSAPP_TEMPLATE_LANG ?? "en", params: [oneLine(p.text)] } : null;
      const template = p.template ?? fallback;
      if (!template) throw new ProviderError("whatsapp", 400, "outside_24h_window: no template for this message");
      providerId = (await wa(env).sendTemplate(row.chat_id, template)).providerMessageId;
    }
    else if (p.kind === "text") providerId = (await api.send({ chatId: row.chat_id, topicId: row.topic_id ?? undefined, text: p.text, buttons: p.buttons, replyTo: p.replyTo })).providerMessageId;
    else await api.deleteMessage(row.chat_id, p.messageId);
    // Record the provider's id on its own, first: if the status update below fails, the row still shows it was
    // delivered, so no retry sends it twice (the claim above skips rows that have one).
    if (providerId) await env.DB.prepare(`UPDATE outbox SET provider_message_id = ? WHERE id = ?`).bind(providerId, row.id).run();
    // A sent follow-up's interaction token is a live credential for 15 min: drop it from the row.
    await env.DB.batch([
      env.DB.prepare(`UPDATE outbox SET status = 'sent', provider_message_id = ?, error = NULL, locked_until = NULL, payload = json_remove(payload, '$.token') WHERE id = ?`).bind(providerId, row.id),
      // Activity: the provider accepted it. "Delivered" needs a receipt, which only some channels send.
      ...(row.school_id ? [deliveryEvent(env, row, "delivery.accepted", "ok", { channel: row.channel })] : []),
    ]);
    await notify("done");
    msg.ack();
  } catch (err) {
    if (providerId) {
      // The provider took it; only our bookkeeping failed. It went out, so never count it as a failure.
      try { await env.DB.prepare(`UPDATE outbox SET status = 'sent', provider_message_id = ?, error = NULL, locked_until = NULL, payload = json_remove(payload, '$.token') WHERE id = ?`).bind(providerId, row.id).run(); }
      catch { /* still failing: the row keeps its id (if written) and the next delivery closes it */ }
      return msg.retry({ delaySeconds: 10 });
    }
    const te = err instanceof ProviderError ? err : null;
    const permanent = te && !te.retryable;
    const status = permanent ? "failed" : row.attempts >= MAX_SEND_ATTEMPTS ? "dead" : "pending";
    // 429 tells us how long to wait; otherwise exponential backoff, 10 s .. 1 h. not_before keeps the reconciler off it meanwhile.
    const base = Math.min(3600, 10 * 2 ** (row.attempts - 1));
    const delay = te?.retryAfter ?? Math.max(1, Math.round(base * (0.8 + Math.random() * 0.4))); // jitter, except when Telegram names the wait
    const error = te ? `${te.status} ${te.description}`.slice(0, 300) : String((err as Error)?.name ?? "error"); // never the message text
    const stmts = [env.DB.prepare(`UPDATE outbox SET status = ?, error = ?, locked_until = NULL, not_before = ? WHERE id = ?`).bind(status, error, now + delay * 1000, row.id)];
    // A network error (no answer at all) on the first try: we can't tell whether it arrived. Say so once, then retry.
    if (status === "pending" && (!te || te.status === 599) && row.attempts <= 1 && row.school_id) stmts.push(deliveryEvent(env, row, "delivery.uncertain", "skipped", { channel: row.channel, retryInSeconds: delay }));
    if (status !== "pending" && row.school_id) stmts.push(env.DB.prepare(
      `INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, 'system', 'send_failure', 'outbox', ?, 'failed', ?, ?)`,
    ).bind(crypto.randomUUID(), row.school_id, row.correlation_id, row.id, JSON.stringify({ error }), now));
    await env.DB.batch(stmts);
    if (status !== "pending") { await notify("failed"); return msg.ack(); } // failed: permanent; dead: out of attempts, visible on the dashboard
    msg.retry({ delaySeconds: delay });
  }
}

/** One Activity row for a delivery, under the message's own reference. Never the text or the recipient. */
function deliveryEvent(env: Env, row: { id: string; school_id: string | null; correlation_id: string }, action: string, outcome: "ok" | "skipped", detail: Record<string, unknown>) {
  return env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, 'system', ?, 'outbox', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), row.school_id, row.correlation_id, action, row.id, outcome, JSON.stringify(detail), Date.now());
}
