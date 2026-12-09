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

  it("tapping Submit -> choosing an assignment -> sending a PDF submits it instead of throwing ValidationError", async () => {
    // Tap the Submit menu button (same as sending /submit with no file or text)
    await tap(501, "p:menu:submit");
    const ask = to("501").at(-1);
    expect(ask.text).toBe("Which work is this for?");
    const ratios = ask.buttons[1][0].id;
    await tap(501, ratios);
    expect(h.sql(`SELECT status, error FROM inbound_messages WHERE status = 'dead'`)).toEqual([]);
    const prompt = to("501").at(-1);
    expect(prompt.text).toMatch(/Send your PDF, photo, voice note, or typed answer for "Ratios"/);
    expect(subs()).toEqual([]);

    // Now send the PDF in the next message; submits straight to Ratios without asking again
    await deliver(pdf(501, 501));
    expect(subs()).toEqual([{ w: "w_asgR", attempt: 1 }]);
    expect(to("501").at(-1).text).toMatch(/^Got it: "Ratios" submitted \(attempt 1\) with your file\./);
  });

  it("supports legacy numeric p:hand:<index>:<id> buttons already sent in chat", async () => {
    await deliver(msgUpdate({ from: 501, chat: 501, text: "/submit" }));
    const originalId = h.sql(`SELECT id FROM inbound_messages ORDER BY rowid DESC LIMIT 1`)[0]!.id;
    await tap(501, `p:hand:1:${originalId}`);
    expect(h.sql(`SELECT status, error FROM inbound_messages WHERE status = 'dead'`)).toEqual([]);
    expect(to("501").at(-1).text).toMatch(/Send your PDF, photo, voice note, or typed answer for "Ratios"/);
  });

  it("sending an uncaptioned PDF in Telegram private chat works without calling the model", async () => {
    deps.classify = async () => { throw new Error("uncaptioned PDF should not need the classifier"); };
    await deliver(pdf(501, 501));
    expect(to("501").at(-1).text).toBe("Which work is this for?");
    await tap(501, to("501").at(-1).buttons[0][0].id);
    expect(subs()).toEqual([{ w: "w_asgF", attempt: 1 }]);
  });
  it("a voice note handed in from chat keeps what it says, for the teacher to read", async () => {
    h.sql(`DELETE FROM work_items WHERE id = 'w_asgR'`); // one open piece of work: no question
    fakeTelegram((m) => {
      if (m === "getFile") return { json: { ok: true, result: { file_path: "voice/x.oga", file_size: 40 } } };
      if (m === "download") return { bytes: new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, ...new Array(34).fill(n++ % 7)]) }; // OggS
    });
    (h.env as any).AI = { run: async () => ({ text: "The answer is three quarters." }) };
    await deliver(msgUpdate({ from: 501, chat: 501, extra: { voice: { file_id: `V${upd}`, mime_type: "audio/ogg", file_size: 40 } } }));
    expect(h.sql(`SELECT work_item_id AS w, text FROM submissions`)).toEqual([{ w: "w_asgF", text: "The answer is three quarters." }]);
    expect(to("501").at(-1).text).toMatch(/^Got it: "Fractions" submitted \(attempt 1\) with your voice note\./);
  });
});
