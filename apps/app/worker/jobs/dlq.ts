// Dead letters for the admin dashboard: messages and sends that ran out of attempts or failed for good.
// Retry resets the row and queues it again; the consumers' claims keep that exactly-once.
import { ConflictError, NotFoundError } from "@hallpass/core";

export type DeadItem = { kind: "inbound" | "outbox"; id: string; status: "failed" | "dead"; attempts: number; error: string | null; correlationId: string; at: string };

export async function listDead(env: Env, schoolId: string, limit = 100): Promise<DeadItem[]> {
  const r = await env.DB.prepare(
    `SELECT 'inbound' AS kind, id, status, attempts, error, correlation_id AS correlationId, received_at AS at FROM inbound_messages WHERE school_id = ? AND status = 'dead'
     UNION ALL
     SELECT 'outbox', id, status, attempts, error, correlation_id, created_at FROM outbox WHERE school_id = ? AND status IN ('failed', 'dead')
     ORDER BY at DESC LIMIT ?`,
  ).bind(schoolId, schoolId, limit).all<Omit<DeadItem, "at"> & { at: number }>();
  return r.results.map((x) => ({ ...x, at: new Date(x.at).toISOString() }));
}

export async function retryDead(env: Env, schoolId: string, kind: string, id: string, actorId: string, correlationId: string) {
  const reset = kind === "inbound"
    ? env.DB.prepare(`UPDATE inbound_messages SET status = 'received', attempts = 0, error = NULL, locked_until = NULL WHERE id = ? AND school_id = ? AND status = 'dead'`).bind(id, schoolId)
    : kind === "outbox"
      ? env.DB.prepare(`UPDATE outbox SET status = 'pending', attempts = 0, error = NULL, locked_until = NULL, not_before = NULL WHERE id = ? AND school_id = ?
          AND (status = 'failed' OR (status = 'dead' AND provider_message_id IS NULL))`).bind(id, schoolId)
      : null;
  if (!reset) throw new NotFoundError("unknown_kind");
  const [r] = await env.DB.batch([
    reset,
    env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, created_at)
      SELECT ?, ?, ?, ?, 'user', 'dlq.retry', ?, ?, 'ok', ? WHERE changes() = 1`).bind(crypto.randomUUID(), schoolId, correlationId, actorId, kind, id, Date.now()),
  ]);
  if (r!.meta.changes !== 1) {
    // A dead send the provider confirmed (it has a message id) went out: resending would deliver it twice.
    if (kind === "outbox" && (await env.DB.prepare(`SELECT 1 AS x FROM outbox WHERE id = ? AND school_id = ? AND status = 'dead' AND provider_message_id IS NOT NULL`).bind(id, schoolId).first()))
      throw new ConflictError("already delivered, not resent");
    throw new NotFoundError("not_found"); // other school's id, or not dead: same answer
  }
  if (kind === "inbound") await env.INBOUND.send({ inboundId: id });
  else await env.OUTBOX.send({ outboxId: id });
}
