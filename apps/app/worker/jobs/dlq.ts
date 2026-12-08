// Dead letters for the admin dashboard: messages and sends that ran out of attempts or failed for good.
// Retry resets the row and queues it again; the consumers' claims keep that exactly-once.
import { ConflictError, NotFoundError } from "@hallpass/core";
import { workflowOf } from "./health";

// workflow: which school workflow it belongs to. audience: who would receive it (a role, never a chat id).
// retry: whether a retry can work, and what happens; a reminder is rechecked against current work and consent when
// it goes out, and a family message that needed approval is never in this list (it was approved before it queued).
export type DeadItem = { kind: "inbound" | "outbox"; id: string; status: "failed" | "dead"; attempts: number; error: string | null; correlationId: string; at: string;
  workflow: string; audience: string; retry: { ok: boolean; note: string } };

export async function listDead(env: Env, schoolId: string, limit = 100): Promise<DeadItem[]> {
  const r = await env.DB.prepare(
    `SELECT 'inbound' AS kind, i.id, i.status, i.attempts, i.error, i.correlation_id AS correlationId, i.received_at AS at, NULL AS k, NULL AS kindOf, NULL AS delivered, u.role AS role
       FROM inbound_messages i LEFT JOIN users u ON u.id = json_extract(i.envelope, '$.from.userId') AND u.school_id = i.school_id WHERE i.school_id = ? AND i.status = 'dead'
     UNION ALL
     SELECT 'outbox', o.id, o.status, o.attempts, o.error, o.correlation_id, o.created_at, o.idem_key, json_extract(o.payload, '$.kind'), o.provider_message_id IS NOT NULL,
       (SELECT u.role FROM channel_identities ci JOIN users u ON u.id = ci.user_id WHERE ci.channel = o.channel AND ci.channel_user_id = o.chat_id AND ci.school_id = o.school_id LIMIT 1)
       FROM outbox o WHERE o.school_id = ? AND o.status IN ('failed', 'dead')
     ORDER BY at DESC LIMIT ?`,
  ).bind(schoolId, schoolId, limit).all<Omit<DeadItem, "at" | "workflow" | "audience" | "retry"> & { at: number; k: string | null; kindOf: string | null; delivered: number | null; role: string | null }>();
  return r.results.map(({ k, kindOf, delivered, role, ...x }) => {
    const audience = x.kind === "inbound" ? `Sent by ${role ?? "someone not linked"}` : role ? `To a ${role}` : "To a class chat";
    const retry = x.kind === "inbound" ? { ok: true, note: "Handled again as if it just arrived; any reply goes to the sender." }
      : delivered ? { ok: false, note: "The platform accepted it; retrying would send it twice." }
      : kindOf === "followup" ? { ok: false, note: "Discord answers expire after 15 minutes. The person can ask again." }
      : k?.startsWith("remind:") ? { ok: true, note: "Rechecked first: it is dropped if the work was handed in or consent was withdrawn." }
      : { ok: true, note: "Sent again once. It goes to the same chat." };
    return { ...x, at: new Date(x.at).toISOString(), workflow: x.kind === "inbound" ? "Messages to Hallpass" : workflowOf(k ?? "").label, audience, retry };
  });
}

export async function retryDead(env: Env, schoolId: string, kind: string, id: string, actorId: string, correlationId: string) {
  // An expired Discord answer can't be sent again: its token is dead. Say so rather than failing again.
  if (kind === "outbox" && (await env.DB.prepare(`SELECT 1 AS x FROM outbox WHERE id = ? AND school_id = ? AND json_extract(payload, '$.kind') = 'followup'`).bind(id, schoolId).first()))
    throw new ConflictError("expired: a Discord answer can't be resent");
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
