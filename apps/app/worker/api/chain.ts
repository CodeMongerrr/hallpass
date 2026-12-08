// Activity stories: the reference an assignment's later steps join (reminders, their messages, suppressions),
// and the row written when a model step fell back or failed. Never message text, names or chat ids.

/** The reference the assignment was created under (a brief's story, if it came from one), else a stable one. */
export async function assignmentChain(env: Env, schoolId: string, assignmentId: string, cache?: Map<string, string>): Promise<string> {
  const hit = cache?.get(assignmentId);
  if (hit) return hit;
  const row = await env.DB.prepare(`SELECT correlation_id AS cid FROM audit_events WHERE school_id = ? AND resource_kind = 'assignment' AND resource_id = ? AND action = 'assignment.create' ORDER BY created_at LIMIT 1`)
    .bind(schoolId, assignmentId).first<{ cid: string }>();
  const cid = row?.cid ?? `assignment:${assignmentId}`;
  cache?.set(assignmentId, cid);
  return cid;
}

/** recovered: the model step failed and a plain fallback went out instead; failed: nothing could be made. */
export function modelFallbackStmt(env: Env, e: { schoolId: string; correlationId: string; task: string; outcome: "recovered" | "failed"; resourceKind?: string; resourceId?: string; count?: number }) {
  return env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at) VALUES (?, ?, ?, 'system', 'model.fallback', ?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), e.schoolId, e.correlationId, e.resourceKind ?? null, e.resourceId ?? null, e.outcome === "recovered" ? "ok" : "failed",
      JSON.stringify({ task: e.task, result: e.outcome, ...(e.count ? { count: e.count } : {}) }), Date.now());
}
