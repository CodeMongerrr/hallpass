import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { ValidationError } from "@hallpass/core";
import { deps } from "../channels/deps";
import { enqueue } from "../channels/outbox";
import { actsAs } from "../channels/persona";
import { buttonData } from "@hallpass/channels";

// parse -> store proposal -> ask the teacher -> wait for approval -> commit. Each step is retried and its
// result persisted by Workflows; every write is keyed on the proposal id, so a replayed step changes nothing.
export type ParseParams = { schoolId: string; documentId: string; correlationId: string; requestedBy: string };
export type Approval = { decision: "approved" | "rejected"; by: string };

export class ParseDocument extends WorkflowEntrypoint<Env, ParseParams> {
  async run(event: WorkflowEvent<ParseParams>, step: WorkflowStep) {
    const { schoolId, documentId, correlationId, requestedBy } = event.payload;
    const proposalId = `doc_${documentId}`;

    // Stored as JSON text: step results must be serializable, and the payload shape belongs to the AI seat.
    // UpstreamError: Workflows retries the step. ValidationError (unreadable file): no retry.
    let raw: string;
    try {
      raw = await step.do("extract", { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } }, async () => {
        try { return JSON.stringify(await deps.extract(this.env, { schoolId, documentId })); }
        catch (err) { if (err instanceof ValidationError) throw new NonRetryableError(err.message, "ValidationError"); throw err; }
      });
    } catch (err) {
      const unreadable = (err as Error)?.name === "ValidationError" || err instanceof NonRetryableError;
      await step.do("record failure", () => this.failed(event, proposalId, unreadable));
      return { proposalId, state: "failed" };
    }
    const parsed = JSON.parse(raw) as Awaited<ReturnType<typeof deps.extract>>;

    await step.do("store proposal", () => this.env.DB.prepare(
      `INSERT INTO proposals (id, school_id, correlation_id, source, source_id, intent, payload, ambiguities, state, requested_by, workflow_id, created_at)
       VALUES (?, ?, ?, 'document', ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET intent = excluded.intent, payload = excluded.payload, ambiguities = excluded.ambiguities,
         state = excluded.state, workflow_id = excluded.workflow_id, correlation_id = excluded.correlation_id
       WHERE proposals.state = 'failed'`, // a retry of a failed parse reuses the row; anything else is left alone
    ).bind(proposalId, schoolId, correlationId, documentId, parsed.intent, JSON.stringify(parsed.payload), JSON.stringify(parsed.ambiguities),
      parsed.ambiguities.length ? "needs_clarification" : "pending", requestedBy, event.instanceId, Date.now()).run().then(() => undefined));

    await step.do("ask for approval", async () => {
      const chat = await this.env.DB.prepare(`SELECT channel_user_id AS id FROM channel_identities ci WHERE channel = 'telegram' AND ${actsAs(this.env)} = ? AND school_id = ?`).bind(requestedBy, schoolId).first<{ id: string }>();
      if (!chat) return; // web-only teacher: the review screen shows it
      await enqueue(this.env, {
        idemKey: `proposal:${proposalId}:ask`, schoolId, correlationId, chatId: chat.id,
        payload: { kind: "text", text: `${parsed.summary}\n\nCheck it on the review screen, or decide here.`,
          buttons: [[{ id: buttonData(proposalId, "approve"), label: "Approve" }, { id: buttonData(proposalId, "reject"), label: "Reject" }]] },
      });
    });

    // The inbound consumer (button) or the review API sends this event after authorizing the approver.
    let ev: { payload: Approval };
    try {
      ev = await step.waitForEvent<Approval>("approval", { type: "approval", timeout: "7 days" });
    } catch {
      // Nobody decided in time. Close it, so a late tap is told it expired instead of approving into the void.
      await step.do("expire", () => this.env.DB.prepare(`UPDATE proposals SET state = 'failed' WHERE id = ? AND state IN ('pending', 'needs_clarification')`).bind(proposalId).run().then(() => undefined));
      return { proposalId, state: "expired" };
    }
    if (ev.payload.decision !== "approved") return { proposalId, state: "rejected" };

    await step.do("commit", async () => {
      const p = await this.env.DB.prepare(`SELECT id, school_id AS schoolId, intent, payload, state FROM proposals WHERE id = ?`).bind(proposalId)
        .first<{ id: string; schoolId: string; intent: string; payload: string; state: string }>();
      if (!p || p.state === "committed") return; // already done on an earlier attempt
      if (p.state !== "approved") throw new Error(`proposal is ${p.state}, not approved`);
      await deps.commit(this.env, { id: p.id, schoolId: p.schoolId, intent: p.intent, payload: JSON.parse(p.payload) });
      await this.env.DB.prepare(`UPDATE proposals SET state = 'committed' WHERE id = ? AND state = 'approved'`).bind(proposalId).run();
    });
    return { proposalId, state: "committed" };
  }

  // Nothing stays pending: the proposal is failed (shown on the approvals list with Retry), audited, and the
  // teacher is told in plain words. Idempotent on the instance id.
  private async failed(event: WorkflowEvent<ParseParams>, proposalId: string, unreadable: boolean) {
    const { schoolId, documentId, correlationId, requestedBy } = event.payload;
    const now = Date.now();
    await this.env.DB.batch([
      this.env.DB.prepare(`INSERT INTO proposals (id, school_id, correlation_id, source, source_id, intent, payload, ambiguities, state, requested_by, workflow_id, created_at)
        VALUES (?, ?, ?, 'document', ?, 'unknown', '{}', '[]', 'failed', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state = 'failed', workflow_id = excluded.workflow_id WHERE proposals.state IN ('pending', 'needs_clarification', 'failed')`)
        .bind(proposalId, schoolId, correlationId, documentId, requestedBy, event.instanceId, now),
      this.env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
        VALUES (?, ?, ?, 'agent', 'model_failure', 'proposal', ?, 'failed', ?, ?)`).bind(crypto.randomUUID(), schoolId, correlationId, proposalId, JSON.stringify({ retryable: !unreadable, instanceId: event.instanceId }), now),
    ]);
    const chat = await this.env.DB.prepare(`SELECT channel_user_id AS id FROM channel_identities ci WHERE channel = 'telegram' AND ${actsAs(this.env)} = ? AND school_id = ?`).bind(requestedBy, schoolId).first<{ id: string }>();
    if (!chat) return;
    await enqueue(this.env, {
      idemKey: `proposal:${proposalId}:failed:${event.instanceId}`, schoolId, correlationId, chatId: chat.id,
      payload: { kind: "text", text: unreadable
        ? "I couldn't read that file. Please send it again as a PDF or a clear photo."
        : "I couldn't process that file just now. It's saved on your approvals list; press Retry there." },
    });
  }
}

// The approvals list's Retry button for a failed parse: a fresh instance over the same document.
export const restartParse = (env: Env, p: Omit<ParseParams, "correlationId">) =>
  env.PARSE_DOC.create({ params: { ...p, correlationId: crypto.randomUUID() } });
