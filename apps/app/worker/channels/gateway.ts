// POST /webhooks/telegram. Verify, dedupe, enqueue, answer 200 fast. No model calls, no downloads here:
// Telegram retries slow webhooks, and the consumer is where retries belong.
import { Discord, IX } from "@hallpass/channels";
import { discord } from "./discord-guild";
import { tg } from "./outbox";

export type InboundMsg = { inboundId: string };
const MAX_BODY = 1_000_000; // real updates are a few KB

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

  // A replay (changes = 0) is dropped here. Stored means safe: if this send fails, the row stays
  // 'received' and the reconciler (jobs/reconcile.ts) enqueues it, so we still answer 200.
  if (ins.meta.changes === 1) {
    await env.INBOUND.send({ inboundId: id } satisfies InboundMsg).catch((err) =>
      console.error(JSON.stringify({ at: "gateway.enqueue", correlationId, error: String((err as Error)?.message ?? err).slice(0, 200) })));
  }
  return new Response("ok");
}

// POST /webhooks/discord. Discord wants an answer within 3 s: verify, store, enqueue, answer "thinking"
// (ephemeral), and the consumer replies with a follow-up. PING is answered only after the signature checks out.
export async function discordWebhook(req: Request, env: Env): Promise<Response> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("too large", { status: 413 });
  const body = await req.text();
  if (body.length > MAX_BODY) return new Response("too large", { status: 413 });
  const d = discord(env);
  if (!(await d.verify(req, body))) return new Response("invalid request signature", { status: 401 });
  let ix: { type?: number };
  try { ix = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }
  if (ix.type === IX.PING) return Response.json({ type: 1 });

  const id = crypto.randomUUID(), correlationId = crypto.randomUUID();
  const parsed = d.parse(ix, correlationId, id);
  if (!parsed) return Response.json({ type: 4, data: { content: "Not supported yet.", flags: 64 } });
  const { envelope, ...meta } = parsed;
  const ins = await env.DB.prepare(
    `INSERT INTO inbound_messages (id, channel, provider_message_id, correlation_id, envelope, meta, status, attempts, received_at)
     VALUES (?, 'discord', ?, ?, ?, ?, 'received', 0, ?) ON CONFLICT(channel, provider_message_id) DO NOTHING`,
  ).bind(id, envelope.providerMessageId, correlationId, JSON.stringify(envelope), JSON.stringify(meta), Date.now()).run();
  if (ins.meta.changes === 1) {
    await env.INBOUND.send({ inboundId: id } satisfies InboundMsg).catch((err) =>
      console.error(JSON.stringify({ at: "gateway.discord.enqueue", correlationId, error: String((err as Error)?.message ?? err).slice(0, 200) })));
  }
  return Response.json(Discord.deferred(ix.type!));
}
