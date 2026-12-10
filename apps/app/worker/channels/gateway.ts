// POST /webhooks/telegram. Verify, dedupe, enqueue, answer 200 fast. No model calls, no downloads here:
// Telegram retries slow webhooks, and the consumer is where retries belong.
import { Discord, IX, stuckModal, type Inbound } from "@hallpass/channels";
import { discord } from "./discord-guild";
import { tg, wa } from "./outbox";

export type InboundMsg = { inboundId: string };
const MAX_BODY = 1_000_000; // real updates are a few KB
const MAX_WA_BODY = 3_000_000; // Meta batches up to 3 MB

export async function telegramWebhook(req: Request, env: Env): Promise<Response> {
  const api = tg(env);
  if (!(await api.verify(req))) return new Response("forbidden", { status: 401 });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("too large", { status: 413 });
  const body = await req.text();
  if (body.length > MAX_BODY) return new Response("too large", { status: 413 });
  let update: unknown;
  try { update = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }

  // A group that becomes a supergroup (turning on Topics does this) gets a new chat id: move its class link with it,
  // or the class's posts and the group's messages stop finding each other. Telegram sends this once, in the old chat.
  const mig = (update as { message?: { chat?: { id?: number }; migrate_to_chat_id?: number } }).message;
  if (mig?.migrate_to_chat_id && mig.chat?.id) {
    await env.DB.prepare(`UPDATE class_chats SET chat_id = ? WHERE channel = 'telegram' AND chat_id = ?`).bind(String(mig.migrate_to_chat_id), String(mig.chat.id)).run();
    return new Response("ok");
  }

  // Topics can be switched on or off after /link: keep the class link current. Telegram omits is_forum when off.
  const chat = (update as { message?: { chat?: { id?: number; type?: string; is_forum?: boolean } } }).message?.chat;
  if (chat?.type === "group" || chat?.type === "supergroup") {
    const forum = chat.is_forum ? 1 : 0;
    await env.DB.prepare(`UPDATE class_chats SET is_forum = ? WHERE channel = 'telegram' AND chat_id = ? AND is_forum <> ?`).bind(forum, String(chat.id), forum).run();
  }

  const id = crypto.randomUUID();
  const correlationId = crypto.randomUUID();
  const parsed = api.parse(update, correlationId, id);
  if (!parsed) return new Response("ok"); // stickers, edits, channel posts: nothing to do

  await ingest(env, parsed);
  return new Response("ok");
}

// Store, then enqueue: shared by both webhooks and the Discord Gateway. A replay (same channel and provider id)
// is dropped by the unique index. Stored means safe: if the enqueue fails, the row stays 'received' and the
// reconciler (jobs/reconcile.ts) picks it up, so callers may acknowledge as soon as this returns.
export async function ingest(env: Env, parsed: Inbound): Promise<boolean> {
  const { envelope, ...meta } = parsed;
  const ins = await env.DB.prepare(
    `INSERT INTO inbound_messages (id, channel, provider_message_id, correlation_id, envelope, meta, status, attempts, received_at)
     VALUES (?, ?, ?, ?, ?, ?, 'received', 0, ?) ON CONFLICT(channel, provider_message_id) DO NOTHING`,
  ).bind(envelope.id, envelope.channel, envelope.providerMessageId, envelope.correlationId, JSON.stringify(envelope), JSON.stringify(meta), Date.now()).run();
  if (ins.meta.changes !== 1) return false;
  await env.INBOUND.send({ inboundId: envelope.id } satisfies InboundMsg).catch((err) =>
    console.error(JSON.stringify({ at: "ingest.enqueue", correlationId: envelope.correlationId, error: String((err as Error)?.message ?? err).slice(0, 200) })));
  return true;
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
  // "/stuck" with nothing typed opens a form; its submission comes back as a modal interaction.
  const data = (ix as { data?: { name?: string; options?: unknown[] } }).data;
  if (ix.type === IX.COMMAND && data?.name === "stuck" && !data.options?.length) return Response.json(stuckModal());

  const parsed = d.parse(ix, crypto.randomUUID(), crypto.randomUUID());
  if (!parsed) return Response.json({ type: 4, data: { content: "Not supported yet.", flags: 64 } });
  await ingest(env, parsed);
  return Response.json(Discord.deferred(ix.type!));
}


// GET /webhooks/whatsapp: Meta's one-time handshake when the webhook URL is saved.
export async function whatsappHandshake(req: Request, env: Env): Promise<Response> {
  const challenge = await wa(env).handshake(new URL(req.url));
  return challenge ? new Response(challenge) : new Response("forbidden", { status: 403 });
}

// POST /webhooks/whatsapp: messages and delivery statuses. Signature checked on the raw body before parsing;
// messages are stored then queued like every channel; statuses update the outbox row they belong to.
export async function whatsappWebhook(req: Request, env: Env): Promise<Response> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_WA_BODY) return new Response("too large", { status: 413 });
  const body = await req.text();
  if (body.length > MAX_WA_BODY) return new Response("too large", { status: 413 });
  const api = wa(env);
  if (!(await api.verify(req.headers.get("X-Hub-Signature-256"), body))) return new Response("invalid signature", { status: 401 });
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }
  const { inbound, statuses } = api.parseAll(payload, () => ({ id: crypto.randomUUID(), correlationId: crypto.randomUUID() }));
  for (const m of inbound) await ingest(env, m);
  for (const s of statuses) await recordStatus(env, s);
  return new Response("ok"); // Meta retries anything but a 200; everything above is stored first
}

// A later status never moves an earlier one back (read after delivered stays read; a late "sent" changes nothing).
const RANK = { sent: 1, delivered: 2, read: 3, failed: 4 } as const;
async function recordStatus(env: Env, s: import("@hallpass/channels").WaStatus) {
  const rank = `CASE delivery WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 WHEN 'failed' THEN 4 ELSE 0 END`;
  const row = await env.DB.prepare(`UPDATE outbox SET delivery = ?, delivery_at = ? WHERE channel = 'whatsapp' AND provider_message_id = ? AND ${rank} < ?
    RETURNING id, school_id, correlation_id`).bind(s.status, s.at, s.messageId, RANK[s.status]).first<{ id: string; school_id: string | null; correlation_id: string }>();
  if (s.status !== "failed" || !row) return;
  // Accepted, then undeliverable (number not on WhatsApp, outside the 24 h window...): visible, never silent.
  await env.DB.batch([
    env.DB.prepare(`UPDATE outbox SET status = 'failed', error = ? WHERE id = ?`).bind((s.error ?? "failed").slice(0, 300), row.id),
    ...(row.school_id ? [env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
      VALUES (?, ?, ?, 'system', 'send_failure', 'outbox', ?, 'failed', ?, ?)`).bind(crypto.randomUUID(), row.school_id, row.correlation_id, row.id, JSON.stringify({ error: s.error ?? "failed" }), Date.now())] : []),
  ]);
}
