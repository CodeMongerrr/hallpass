// Every minute: nothing depends on a queue message alone. Rows the queue lost (send failed after the
// row was written, consumer crashed past its lease) are enqueued again. Consumers are idempotent, so
// an extra message is a no-op.
import { MAX_INBOUND_ATTEMPTS } from "../channels/inbound";
import { MAX_SEND_ATTEMPTS } from "../channels/outbox";

const GRACE_MS = 60_000; // leave fresh rows to the queue
const BATCH = 100;

export async function reconcile(env: Env, now = Date.now()) {
  const inbound = (await env.DB.prepare(
    `SELECT id FROM inbound_messages WHERE attempts < ? AND (
       (status = 'received' AND received_at < ?) OR (status = 'processing' AND locked_until < ?) OR (status = 'failed' AND received_at < ?))
     ORDER BY received_at LIMIT ?`,
  ).bind(MAX_INBOUND_ATTEMPTS, now - GRACE_MS, now, now - 10 * GRACE_MS, BATCH).all<{ id: string }>()).results;
  // not_before also carries retry backoff, so a row waiting out a 429 or an error is left alone.
  const outbox = (await env.DB.prepare(
    `SELECT id FROM outbox WHERE status = 'pending' AND attempts < ? AND (locked_until IS NULL OR locked_until < ?)
       AND COALESCE(not_before, created_at) < ? ORDER BY created_at LIMIT ?`,
  ).bind(MAX_SEND_ATTEMPTS, now, now - GRACE_MS, BATCH).all<{ id: string }>()).results;
  if (inbound.length) await env.INBOUND.sendBatch(inbound.map((r) => ({ body: { inboundId: r.id } })));
  if (outbox.length) await env.OUTBOX.sendBatch(outbox.map((r) => ({ body: { outboxId: r.id } })));
  return { inbound: inbound.length, outbox: outbox.length };
}
