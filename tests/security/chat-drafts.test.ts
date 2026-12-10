// #68: drafting, answering, publishing and cancelling assignments from chat, on the same brief records the web uses.
// Every chat action names the brief version the teacher saw: an old version is refused and the current one shown.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db as makeDb } from "../../packages/db/src";
import { chatRepo } from "../../apps/app/worker/api/intents";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps } from "../../apps/app/worker/channels/deps";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
const FRIDAY = new Date(Date.now() + 4 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
const f = (value: unknown) => ({ value, confidence: value === null ? 0 : 0.9, sourceQuote: "" });
const read = vi.fn();
let intent = "create_assignment";
let classRef: string | undefined;
let dueAt: string | undefined;
let assignmentRef: string | undefined;
const fileText = vi.fn();

beforeEach(() => {
  h = makeEnv(); seed(h.sql); fakeTelegram(); read.mockReset(); fileText.mockReset(); intent = "create_assignment"; classRef = undefined; dueAt = undefined; assignmentRef = undefined;
  h.sql(`INSERT INTO classes (id, school_id, grade_id, name, join_code) VALUES ('clsC', 'schA', 'grA', '7-C', 'JOINC')`); // not tchA's class
  deps.classify = async () => ({ result: { intent: intent as never, confidence: 0.95, entities: { classRef, dueAt, assignmentRef: assignmentRef ?? (intent === "cancel_assignment" ? "Fractions" : undefined) }, missing: [], rationale: "" }, alternatives: [], decision: "act", warnings: [], promptVersion: "t", model: "t" });
  // The brief's first read: a title and no due date. An answer "Due: ..." reads as Friday, or yesterday for "last week".
  deps.fileToText = async (_env, file) => { fileText(file.mime); return "Fractions practice, due Friday"; };
  const fake = (text: string, mime?: string) => {
    read(text, mime);
    const due = text.startsWith("Due:") ? (/last week/.test(text) ? new Date(Date.now() - 86_400_000).toISOString() : FRIDAY) : null;
    return { fields: { title: f("Fractions practice"), subject: f("Maths"), dueAt: f(due), instructions: f("Q1 to Q10"), classRef: f(null) }, ambiguities: [], injection: [], promptVersion: "t", model: "t" } as never;
  };
  deps.readBriefText = async (_env, text) => fake(text); // a date answer
  deps.readBrief = async (_env, input) => fake(input.text, input.original?.mime); // the brief itself
  deps.handle = async () => {};
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

let upd = 7700;
async function deliver(update: unknown) {
  const before = h.inbound.length;
  await telegramWebhook(post(update), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}
const say = (text: string, replyTo?: number) => deliver(msgUpdate({ from: 502, chat: 502, text, extra: replyTo ? { reply_to_message: { message_id: replyTo, date: 1, chat: { id: 502, type: "private" } } } : {} }));
const tap = (from: number, data: string) => deliver({ update_id: upd++, callback_query: { id: `q${upd}`, from: { id: from, is_bot: false, first_name: "T" }, data, message: { message_id: 1, chat: { id: from, type: "private" } } } });
const last = () => JSON.parse(h.sql(`SELECT payload FROM outbox WHERE chat_id = '502' ORDER BY rowid DESC LIMIT 1`)[0].payload);
// The draft message as Telegram delivered it: give it a message id the teacher can reply to.
const delivered = (mid: number) => h.sql(`UPDATE outbox SET provider_message_id = ? WHERE rowid = (SELECT max(rowid) FROM outbox WHERE idem_key LIKE 'draft:%')`, String(mid));
const brief = () => h.sql(`SELECT id, state, version, assignment_id AS a FROM briefs`)[0];
const button = (label: string) => last().buttons.flat().find((b: { label: string }) => b.label === label)?.id as string | undefined;

describe("draft, answer, publish", () => {
  it.each([["by reply", 910], ["as a plain message", undefined]])("\"yes\" %s to \"is the title right?\" keeps the title instead of becoming it", async (_how, replyTo) => {
    deps.readBrief = async () => ({ fields: { title: { value: "Ratio practice", confidence: 0.3, sourceQuote: "" }, subject: f("Maths"), dueAt: f(FRIDAY), instructions: f("Q1"), classRef: f(null) }, ambiguities: [{ field: "title", reason: "low_confidence", question: "I'm not sure about the title. Is it right?" }], injection: [], promptVersion: "t", model: "t" }) as never;
    await say("Set 7-A ratio practice, due Friday"); delivered(910);
    expect(brief()).toMatchObject({ state: "needs_input" });
    expect(last().text).toMatch(/title/i);
    await say("yes that is right", replyTo);
    expect(brief()).toMatchObject({ state: "ready" });
    expect(last().text).toMatch(/^Draft for 7-A: Ratio practice\n/);
  });

  it("one question at a time; the answer by reply makes it ready; Publish publishes once and the class hears", async () => {
    await say("Set 7-A fractions practice");
    expect(brief()).toMatchObject({ state: "needs_input" });
    expect(last().text).toMatch(/Draft for 7-A: Fractions practice\nDue: not set\nFor: the whole class \(1 student\)\nOne question: .*\nReply to this message/);
    expect(button("Publish")).toBeUndefined();
    delivered(900);
    await say("Friday 5 pm", 900);
    expect(read).toHaveBeenLastCalledWith("Due: Friday 5 pm", undefined);
    expect(brief()).toMatchObject({ state: "ready" });
    const publish = button("Publish")!;
    expect(publish).toMatch(/^p:draft:[\w-]+:\d+:publish$/);
    await tap(502, publish);
    await tap(502, publish); // a double tap
    expect(h.sql(`SELECT count(*) AS n FROM assignments WHERE state = 'published'`)[0].n).toBe(1);
    expect(last().text).toBe("Already published.");
    expect(h.sql(`SELECT chat_id FROM outbox WHERE idem_key LIKE 'announce:%' OR idem_key LIKE 'assigned:%' ORDER BY chat_id`).map((r) => r.chat_id)).toEqual(["-1001", "501"]);
  });

  it("edited on the web after the chat message: the old Publish is refused and shows the current draft; the new one works", async () => {
    await say("Set 7-A fractions practice"); delivered(901);
    await say("Friday 5 pm", 901);
    const old = button("Publish")!;
    const web = chatRepo(h.env, makeDb(h.env.DB), { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, "web");
    await web.updateBrief(brief().id, { version: brief().version, values: { title: "Fractions practice (edited)" } });
    await tap(502, old);
    expect(brief()).toMatchObject({ state: "ready", a: null });
    expect(last().text).toMatch(/^This draft changed since that message\. Here it is now:\nDraft for 7-A: Fractions practice \(edited\)/);
    await tap(502, button("Publish")!);
    expect(brief().state).toBe("published");
    expect(h.sql(`SELECT title FROM assignments`)).toEqual([{ title: "Fractions practice (edited)" }]);
  });

  it("started in chat and published on the web: the chat button finds it published, still one assignment", async () => {
    await say("Set 7-A fractions practice"); delivered(902);
    await say("Friday 5 pm", 902);
    const publish = button("Publish")!;
    const web = chatRepo(h.env, makeDb(h.env.DB), { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, "web");
    await web.approveBrief(brief().id, { version: brief().version });
    await tap(502, publish);
    expect(last().text).toBe("Already published.");
    expect(h.sql(`SELECT count(*) AS n FROM assignments`)[0].n).toBe(1);
  });

  it("a past date and a reply to an old draft message get specific answers", async () => {
    await say("Set 7-A fractions practice"); delivered(903);
    await say("last week", 903);
    expect(last().text).toBe("That date has already passed. Reply with a later one.");
    await say("Friday 5 pm", 903); // the same old message: still the current version, so it applies
    expect(brief().state).toBe("ready");
    await say("title: Ratio practice", 903); // now that message is out of date
    expect(last().text).toMatch(/^This draft changed since that message/);
  });

  it("Discard rejects the draft and sends nothing to the class", async () => {
    await say("Set 7-A fractions practice");
    await tap(502, button("Discard draft")!);
    expect(brief().state).toBe("rejected");
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE chat_id IN ('-1001', '501')`)[0].n).toBe(0);
  });
});

describe("which class", () => {
  it("an unknown class, or one the teacher doesn't teach, gets their own classes to choose from and no draft", async () => {
    classRef = "7-C"; // in the school, not taught by tchA
    await say("Set 7-C fractions practice");
    expect(h.sql(`SELECT count(*) AS n FROM briefs`)[0].n).toBe(0);
    expect(last().text).toBe("I can't find \"7-C\" among your classes. Choose one:");
    expect(last().buttons.flat().map((b: { label: string }) => b.label)).toEqual(["7-A"]);
    await tap(502, last().buttons[0][0].id);
    expect(h.sql(`SELECT class_id FROM briefs`)).toEqual([{ class_id: "clsA" }]);
  });

  it("someone else can't use the teacher's class button", async () => {
    classRef = "9-Z";
    await say("Set 9-Z fractions practice");
    const choose = last().buttons[0][0].id;
    await tap(503, choose); // the admin, same school, not the sender
    expect(h.sql(`SELECT count(*) AS n FROM briefs`)[0].n).toBe(0);
  });

  it("a student can't start a draft", async () => {
    await deliver(msgUpdate({ from: 501, chat: 501, text: "Set 7-A fractions practice" }));
    expect(h.sql(`SELECT count(*) AS n FROM briefs`)[0].n).toBe(0);
  });
});

describe("cancel", () => {
  const publish = async (title: string, days: number) => {
    const r = chatRepo(h.env, makeDb(h.env.DB), { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, "web");
    const a = await r.createAssignment({ classId: "clsA", title, instructions: "", dueAt: new Date(Date.now() + days * 86_400_000).toISOString() });
    await r.transitionAssignment(a.id, "submit"); await r.transitionAssignment(a.id, "approve");
    return a.id;
  };

  it("two matches: a scoped choice; then a summary of who is told and what stays; the work handed in is kept", async () => {
    intent = "cancel_assignment";
    const a1 = await publish("Fractions practice", 2); await publish("Fractions practice", 5);
    const wi = h.sql(`SELECT id FROM work_items WHERE assignment_id = ?`, a1)[0].id;
    h.sql(`UPDATE work_items SET state = 'submitted' WHERE id = ?`, wi);
    h.sql(`INSERT INTO submissions (id, school_id, work_item_id, attempt, file_key, created_at) VALUES ('sub1', 'schA', ?, 1, 'k', 0)`, wi);
    await say("cancel the fractions homework");
    expect(last().text).toBe("Which one?");
    const choices = last().buttons.map((r: { label: string }[]) => r[0]!.label);
    expect(choices).toHaveLength(2);
    expect(choices[0]).toMatch(/^Fractions practice · 7-A · due /);
    await tap(502, last().buttons[0][0].id);
    expect(last().text).toMatch(/^Cancel "Fractions practice" \(due .*\)\?\n- 1 student will be told it's cancelled\.\n- 1 handed-in piece of work stays readable\.\n- Reminders for it stop\.$/);
    await tap(502, button("Cancel assignment")!);
    expect(h.sql(`SELECT state FROM assignments WHERE id = ?`, a1)[0].state).toBe("cancelled");
    expect(h.sql(`SELECT count(*) AS n FROM submissions WHERE id = 'sub1'`)[0].n).toBe(1);
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox WHERE idem_key = ?`, `cancelled:${a1}:stuA`)[0].payload).text).toMatch(/has been cancelled/);
    expect(h.sql(`SELECT count(*) AS n FROM assignments WHERE state = 'published'`)[0].n).toBe(1); // the other one stands
  });
});

describe("follow-ups that close #68", () => {
  const PDF = new TextEncoder().encode("%PDF-1.4 brief");
  const publish = async (title: string) => {
    const r = chatRepo(h.env, makeDb(h.env.DB), { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, "web");
    const a = await r.createAssignment({ classId: "clsA", title, instructions: "", dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString() });
    await r.transitionAssignment(a.id, "submit"); await r.transitionAssignment(a.id, "approve");
    return a.id;
  };

  it("a PDF sent privately becomes a draft read from the file itself, with a link to its review page", async () => {
    (h.env as any).APP_URL = "https://app.example";
    fakeTelegram((m) => (m === "getFile" ? { json: { ok: true, result: { file_path: "documents/b", file_size: PDF.byteLength } } } : m === "download" ? { bytes: PDF } : undefined));
    await deliver(msgUpdate({ from: 502, chat: 502, extra: { document: { file_id: "B1", mime_type: "application/pdf", file_name: "brief.pdf" } } }));
    const b = h.sql(`SELECT id, document_id AS doc, pasted_text AS t FROM briefs`)[0];
    expect(b.doc).toBeTruthy();
    expect(b.t).toBeNull();
    expect(fileText).toHaveBeenCalledWith("application/pdf");
    expect(read.mock.calls.at(-1)![1]).toBe("application/pdf"); // the reader got the PDF itself
    expect(last().buttons.flat().find((x: { label: string }) => x.label === "Review on the web").url).toBe(`https://app.example/teacher/work/review/${b.id}`);
  });

  it("a new due date: confirm, then the date moves once, is audited, students are told, and an old queued reminder is dropped", async () => {
    intent = "update_assignment"; assignmentRef = "Fractions";
    const id = await publish("Fractions practice");
    const old = h.sql(`SELECT due_at FROM assignments WHERE id = ?`, id)[0].due_at;
    const wi = h.sql(`SELECT id FROM work_items WHERE assignment_id = ?`, id)[0].id;
    h.sql(`INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, created_at) VALUES ('ob1', ?, 'schA', 'c', 'telegram', '501', '{"kind":"text","text":"due soon"}', 'pending', 0, 0)`,
      `remind:${wi}:second_nudge:${new Date(old).toISOString()}:501`);
    // A "New work" message still held for the morning, with the date as it was then.
    const shown = (ms: number) => new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
    h.sql(`INSERT OR REPLACE INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, created_at) VALUES ('ob2', ?, 'schA', 'c', 'telegram', '501', ?, 'pending', 0, 0)`,
      `assigned:${id}:stuA`, JSON.stringify({ kind: "text", text: `New work: "Fractions practice" (7-A), due ${shown(old)}.` }));
    dueAt = new Date(Date.now() + 6 * 86_400_000).toISOString();
    await say("move the fractions homework to next week");
    expect(last().text).toMatch(/^Move "Fractions practice" from .* to .*\?\n- 1 student will be told the new date\./);
    await tap(502, button("Move it")!);
    await tap(502, h.sql(`SELECT payload FROM outbox WHERE chat_id = '502' AND payload LIKE '%Move it%' ORDER BY rowid DESC LIMIT 1`).map((r) => JSON.parse(r.payload))[0].buttons[0][0].id); // a double tap
    const now = h.sql(`SELECT due_at FROM assignments WHERE id = ?`, id)[0].due_at;
    expect(now).toBe(Math.round(Date.parse(dueAt) / 60_000) * 60_000);
    expect(last().text).toBe("Already moved.");
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox WHERE idem_key = ?`, `assigned:${id}:stuA`)[0].payload).text).toContain(`due ${shown(now)}.`);
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'assignment.reschedule'`)[0].n).toBe(1);
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox WHERE idem_key LIKE 'due-moved:%'`)[0].payload).text).toMatch(/^New date for "Fractions practice": due .* \(was .*\)\.$/);
    const { deliver: send } = await import("../../apps/app/worker/channels/outbox");
    const { queueMsg } = await import("./harness");
    await send(h.env, queueMsg({ outboxId: "ob1" }) as any);
    expect(h.sql(`SELECT status, error FROM outbox WHERE id = 'ob1'`)[0]).toEqual({ status: "cancelled", error: "suppressed: due_changed" });
  });

  it("no date given: asks, reads the reply in school time, and refuses a past one; another school can't move it", async () => {
    intent = "update_assignment"; assignmentRef = "Fractions";
    const id = await publish("Fractions practice");
    await say("change the fractions deadline");
    expect(last().text).toMatch(/^What's the new due date for "Fractions practice"\?/);
    h.sql(`UPDATE outbox SET provider_message_id = '950' WHERE idem_key LIKE 'move:%'`);
    await say("last week", 950);
    expect(last().text).toBe("That date has already passed. Reply with a later one.");
    await say("Friday 5 pm", 950);
    expect(read).toHaveBeenLastCalledWith("Due: Friday 5 pm", undefined);
    const move = button("Move it")!;
    await tap(602, move); // a teacher at school B
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'assignment.reschedule'`)[0].n).toBe(0);
    await tap(502, move);
    expect(h.sql(`SELECT due_at FROM assignments WHERE id = ?`, id)[0].due_at).toBe(Math.round(Date.parse(FRIDAY) / 60_000) * 60_000);
  });
});
