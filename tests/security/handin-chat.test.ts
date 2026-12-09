// #75 in chat: a receipt names the attempt and links to it on the web; a file with no clear assignment gets a choice
// from the student's own work; a hand-in started in a class group is answered privately; one file is one attempt.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps } from "../../apps/app/worker/channels/deps";
import { handleIntent } from "../../apps/app/worker/api/intents";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
let n = 0;
beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  (h.env as any).APP_URL = "https://app.example";
  fakeTelegram((m) => {
    if (m === "getFile") return { json: { ok: true, result: { file_path: "documents/x", file_size: 20 } } };
    if (m === "download") return { bytes: new TextEncoder().encode(`%PDF-1.4 work ${n++}`) };
  });
  deps.classify = async () => ({ result: { intent: "submission", confidence: 0.95, entities: {}, missing: [], rationale: "" }, alternatives: [], decision: "act", warnings: [], promptVersion: "t", model: "t" });
  deps.handle = (ctx, r) => handleIntent(ctx, r);
  for (const [id, title, days] of [["asgF", "Fractions", 2], ["asgR", "Ratios", 4]] as const) {
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES (?, 'schA', 'clsA', 'tchA', ?, 'x', ?, 'published', 0)`, id, title, Date.now() + days * 86_400_000);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES (?, 'schA', ?, 'stuA', 'assigned')`, `w_${id}`, id);
  }
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

let upd = 8800;
async function deliver(update: unknown) {
  const before = h.inbound.length;
  await telegramWebhook(post(update), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}
const pdf = (from: number, chat: number, caption?: string) => msgUpdate({ from, chat, extra: { document: { file_id: `F${upd}`, mime_type: "application/pdf", file_name: "w.pdf" }, ...(caption ? { caption } : {}) } });
const tap = (from: number, data: string) => deliver({ update_id: upd++, callback_query: { id: `q${upd}`, from: { id: from, is_bot: false, first_name: "S" }, data, message: { message_id: 1, chat: { id: from, type: "private" } } } });
const to = (chat: string) => h.sql(`SELECT payload FROM outbox WHERE chat_id = ? ORDER BY rowid`, chat).map((r) => JSON.parse(r.payload));
const subs = () => h.sql(`SELECT work_item_id AS w, attempt FROM submissions ORDER BY rowid`);

describe("hand-ins from chat", () => {
  it("a file with no clear assignment: choose from your own work; the tap hands in that file once, with a receipt that links to the attempt", async () => {
    await deliver(pdf(501, 501));
    const ask = to("501").at(-1);
    expect(ask.text).toBe("Which work is this for?");
    expect(ask.buttons.map((r: { label: string }[]) => r[0]!.label.split(" · ")[0])).toEqual(["Fractions", "Ratios"]);
    const ratios = ask.buttons[1][0].id;
    await tap(501, ratios);
    await tap(501, ratios); // a double tap
    expect(subs()).toEqual([{ w: "w_asgR", attempt: 1 }]);
    const receipt = to("501").at(-1);
    expect(receipt.text).toMatch(/^Got it: "Ratios" submitted \(attempt 1\) with your file\.\nReceived .*\. Status: awaiting feedback\. Due .*\./);
    expect(receipt.buttons).toEqual([[{ url: "https://app.example/student/submit/w_asgR?attempt=1", label: "See your hand-in" }]]);
  });

  it("someone else can't hand in another student's file with their button", async () => {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('usr2', 'schA', 'student', 'Kid', 'en', 0)`);
    h.sql(`INSERT INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES ('stu2', 'schA', 'clsA', 'usr2', 'Kid', 'kid')`);
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '511', 'usr2', 'schA', 0)`);
    await deliver(pdf(501, 501));
    await tap(511, to("501").at(-1).buttons[0][0].id);
    expect(subs()).toEqual([]);
  });

  it("started in the class group: the file comes out of the group and the receipt is private", async () => {
    await deliver(pdf(501, -1001, "fractions homework"));
    // two open assignments and no clear one: the choice is asked privately, not in the group
    expect(to("-1001").map((p) => p.kind)).toEqual(["delete"]);
    await tap(501, to("501").at(-1).buttons[0][0].id);
    expect(subs()).toEqual([{ w: "w_asgF", attempt: 1 }]);
    expect(to("501").at(-1).text).toMatch(/^Got it: "Fractions" submitted \(attempt 1\)/);
    expect(to("-1001").map((p) => p.kind)).toEqual(["delete"]); // nothing about the work in the group
  });

  it("after a revision request, the resubmission is the next attempt, and its link says so", async () => {
    h.sql(`DELETE FROM work_items WHERE id = 'w_asgR'`); // one open piece of work: no question
    await deliver(pdf(501, 501, "here it is"));
    h.sql(`UPDATE work_items SET state = 'revision_requested' WHERE id = 'w_asgF'`); // the teacher asked for a redo
    await deliver(pdf(501, 501, "fixed version"));
    expect(subs()).toEqual([{ w: "w_asgF", attempt: 1 }, { w: "w_asgF", attempt: 2 }]);
    expect(to("501").at(-1).buttons[0][0].url).toBe("https://app.example/student/submit/w_asgF?attempt=2");
  });
});
