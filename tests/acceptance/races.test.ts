// Races, out-of-order updates and duplicate callbacks on the approval path (#93). Real gateway, inbound consumer and
// ParseDocument over the in-memory harness; two schools from tests/security/harness.ts seed().
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkflowEntrypoint: class { constructor(_c: unknown, readonly env: unknown) {} } }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));
const { telegramWebhook } = await import("../../apps/app/worker/channels/gateway");
const { processInbound } = await import("../../apps/app/worker/channels/inbound");
const { ParseDocument } = await import("../../apps/app/worker/jobs/parse-document");
const { deps } = await import("../../apps/app/worker/channels/deps");
import { fakeTelegram, makeEnv, post, seed } from "../security/harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
beforeEach(() => { h = makeEnv(); seed(h.sql); fakeTelegram(); });
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

const proposal = (state = "pending") => h.sql(`INSERT INTO proposals (id, school_id, correlation_id, source, source_id, intent, payload, ambiguities, state, requested_by, workflow_id, created_at)
  VALUES ('p1', 'schA', 'c', 'document', 'd1', 'create_assignment', '{"classId":"clsA"}', '[]', ?, 'tchA', 'wf1', 0)`, state);
let n = 0;
// Telegram 502 is School A's teacher, 503 its admin (harness seed()).
const press = (from: number, choice: "approve" | "reject") => ({ update_id: 9000 + ++n, callback_query: { id: `cbq${n}`, from: { id: from, is_bot: false, first_name: "T" }, data: `p:p1:${choice}`, message: { message_id: 1, chat: { id: from, type: "private" } } } });
async function arrive(...updates: object[]) {
  for (const u of updates) await telegramWebhook(post(u), h.env);
  return h.inbound.splice(0).map((m) => m.body.inboundId as string);
}
const decided = () => h.sql(`SELECT state, decided_by FROM proposals WHERE id = 'p1'`)[0];

describe("approvals: races and out-of-order presses", () => {
  it("RACE-1 approve and reject pressed at the same moment by two staff: exactly one decision lands and one workflow event is sent", async () => {
    proposal();
    const ids = await arrive(press(502, "approve"), press(503, "reject"));
    await Promise.all(ids.map((id) => processInbound(h.env, id)));
    const d = decided();
    expect(["approved", "rejected"], "the proposal must end decided").toContain(d.state);
    expect(h.workflowEvents.map((e) => (e.ev as { payload: { decision: string; by: string } }).payload), "the workflow hears only the winner")
      .toEqual([{ decision: d.state, by: d.decided_by }]);
  });

  it("ORDER-1 an approve arriving after a reject does not overturn it", async () => {
    proposal();
    for (const id of await arrive(press(503, "reject"))) await processInbound(h.env, id);
    for (const id of await arrive(press(502, "approve"))) await processInbound(h.env, id);
    expect(decided()).toEqual({ state: "rejected", decided_by: "admA" });
    expect(h.workflowEvents).toHaveLength(1);
  });

  it("ORDER-2 a late approve on an expired proposal changes nothing and starts nothing", async () => {
    proposal("failed");
    for (const id of await arrive(press(502, "approve"))) await processInbound(h.env, id);
    expect(decided()).toEqual({ state: "failed", decided_by: null });
    expect(h.workflowEvents).toEqual([]);
  });
});

describe("ParseDocument: duplicate callbacks and replayed steps", () => {
  const params = { instanceId: "wf1", payload: { schoolId: "schA", documentId: "d1", correlationId: "c", requestedBy: "tchA" } };
  beforeEach(() => {
    deps.extract = async () => ({ intent: "create_assignment", payload: { classId: "clsA" }, ambiguities: [], summary: "Essay" });
  });
  // Workflows may re-run a step whose result was not persisted (crash after the work, before the checkpoint).
  const replaying = (replay: string, approval: () => Promise<unknown>) => ({
    do: async (name: string, a: unknown, b?: () => Promise<unknown>) => {
      const fn = (b ?? a) as () => Promise<unknown>;
      const out = await fn();
      return name === replay ? fn() : out;
    },
    waitForEvent: approval,
  });
  const approveInDb = async () => { h.sql(`UPDATE proposals SET state = 'approved', decided_by = 'tchA' WHERE id = 'doc_d1'`); return { payload: { decision: "approved", by: "tchA" } }; };

  it("DUP-1 a replayed commit step applies the approved proposal once", async () => {
    let commits = 0;
    deps.commit = async () => { commits++; };
    expect(await new (ParseDocument as any)({}, h.env).run(params, replaying("commit", approveInDb))).toMatchObject({ state: "committed" });
    expect(commits, "deps.commit ran twice for one approval").toBe(1);
    expect(h.sql(`SELECT state FROM proposals`)).toEqual([{ state: "committed" }]);
  });

  it("DUP-2 a replayed 'store proposal' step after the approval ask leaves one row and one ask", async () => {
    deps.commit = async () => {};
    await new (ParseDocument as any)({}, h.env).run(params, replaying("store proposal", approveInDb));
    await new (ParseDocument as any)({}, h.env).run(params, replaying("ask for approval", approveInDb)); // the whole instance replayed
    expect(h.sql(`SELECT count(*) AS n FROM proposals`)[0].n).toBe(1);
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE idem_key = 'proposal:doc_d1:ask'`)[0].n, "the approval ask was queued twice").toBe(1);
  });

  it("ORDER-3 an approval event that arrives after the proposal expired commits nothing", async () => {
    let commits = 0;
    deps.commit = async () => { commits++; };
    const lateApproval = async () => { h.sql(`UPDATE proposals SET state = 'failed' WHERE id = 'doc_d1'`); return { payload: { decision: "approved", by: "tchA" } }; };
    await expect(new (ParseDocument as any)({}, h.env).run(params, replaying("", lateApproval))).rejects.toThrow(/not approved/);
    expect(commits).toBe(0);
  });
});
