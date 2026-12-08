import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { deps } from "../channels/deps";
import { enqueue } from "../channels/outbox";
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
    const raw = await step.do("extract", { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } },
      async () => JSON.stringify(await deps.extract(this.env, { schoolId, documentId })));
    const parsed = JSON.parse(raw) as Awaited<ReturnType<typeof deps.extract>>;

    await step.do("store proposal", () => this.env.DB.prepare(
      `INSERT INTO proposals (id, school_id, correlation_id, source, source_id, intent, payload, ambiguities, state, requested_by, workflow_id, created_at)
       VALUES (?, ?, ?, 'document', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(proposalId, schoolId, correlationId, documentId, parsed.intent, JSON.stringify(parsed.payload), JSON.stringify(parsed.ambiguities),
      parsed.ambiguities.length ? "needs_clarification" : "pending", requestedBy, event.instanceId, Date.now()).run().then(() => undefined));

    await step.do("ask for approval", async () => {
      const chat = await this.env.DB.prepare(`SELECT channel_user_id AS id FROM channel_identities WHERE channel = 'telegram' AND user_id = ? AND school_id = ?`).bind(requestedBy, schoolId).first<{ id: string }>();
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
}
