// POST /webhooks/telegram. Verify, dedupe, enqueue, answer 200 fast. No model calls, no downloads here:
// Telegram retries slow webhooks, and the consumer is where retries belong.
import { tg } from "./outbox";

export type InboundMsg = { inboundId: string };
const MAX_BODY = 1_000_000; // real updates are a few KB
const REQUEUE_AFTER_MS = 60_000;

export async function telegramWebhook(req: Request, env: Env): Promise<Response> {
  const api = tg(env);
  if (!(await api.verify(req))) return new Response("forbidden", { status: 401 });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("too large", { status: 413 });
  const body = await req.text();
  if (body.length > MAX_BODY) return new Response("too large", { status: 413 });
  let update: unknown;
  try { update = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }

  const id = crypto.randomUUID();
  const correlationId = crypto.randomUUID();
  const parsed = api.parse(update, correlationId, id);
  if (!parsed) return new Response("ok"); // stickers, edits, channel posts: nothing to do

  const { envelope, ...meta } = parsed;
  const now = Date.now();
  const ins = await env.DB.prepare(
    `INSERT INTO inbound_messages (id, channel, provider_message_id, correlation_id, envelope, meta, status, attempts, received_at)
     VALUES (?, 'telegram', ?, ?, ?, ?, 'received', 0, ?) ON CONFLICT(channel, provider_message_id) DO NOTHING`,
  ).bind(id, envelope.providerMessageId, correlationId, JSON.stringify(envelope), JSON.stringify(meta), now).run();

  if (ins.meta.changes === 1) {
    await env.INBOUND.send({ inboundId: id } satisfies InboundMsg); // throws -> 500 -> Telegram retries
    return new Response("ok");
  }
  // Replay of an update we already have. Re-enqueue only if it never got past the queue
  // (an earlier enqueue failed); anything else is a duplicate and is dropped.
  const prev = await env.DB.prepare(`SELECT id, status, received_at FROM inbound_messages WHERE channel = 'telegram' AND provider_message_id = ?`)
    .bind(envelope.providerMessageId).first<{ id: string; status: string; received_at: number }>();
  if (prev?.status === "received" && now - prev.received_at > REQUEUE_AFTER_MS) await env.INBOUND.send({ inboundId: prev.id } satisfies InboundMsg);
  return new Response("ok");
}
