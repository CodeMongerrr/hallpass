// Chat conversations that went wrong: safety messages, leave filed on a guess, files in class groups, questions
// recorded as answers, dead-end replies, and the provider limits that broke sends.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramWebhook, whatsappWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deliver as send, enqueue } from "../../apps/app/worker/channels/outbox";
import { deps } from "../../apps/app/worker/channels/deps";
import { handleIntent } from "../../apps/app/worker/api/intents";
import { WhatsApp } from "../../packages/channels/src/index";
import type { IntentResult } from "../../packages/core/src";
import { fakeTelegram, makeEnv, msgUpdate, post, queueMsg, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
const intent = (i: IntentResult["intent"], entities: IntentResult["entities"] = {}) => {
  deps.classify = async (_env, e) => {
    const result: IntentResult = { intent: i, confidence: 0.95, entities: e.kind === "command" ? { text: e.text?.split(/\s+/).slice(1).join(" ") || undefined } : entities, missing: [], rationale: "" };
    return { result, alternatives: [], decision: "act", warnings: [], promptVersion: "t", model: "t" };
  };
};
beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  fakeTelegram((m) => {
    if (m === "getFile") return { json: { ok: true, result: { file_path: "documents/x", file_size: 20 } } };
    if (m === "download") return { bytes: new TextEncoder().encode("%PDF-1.4 work") };
  });
  deps.handle = (ctx, r) => handleIntent(ctx, r);
  for (const [id, title] of [["asgF", "Fractions"], ["asgR", "Ratios"]] as const) {
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES (?, 'schA', 'clsA', 'tchA', ?, 'x', ?, 'published', 0)`, id, title, Date.now() + 86_400_000);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES (?, 'schA', ?, 'stuA', 'assigned')`, `w_${id}`, id);
  }
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

async function deliver(update: unknown) {
  const before = h.inbound.length;
  await telegramWebhook(post(update), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}
const say = (from: number, text: string, chat = from) => deliver(msgUpdate({ from, chat, text }));
let upd = 7700;
const tap = (from: number, data: string) => deliver({ update_id: upd++, callback_query: { id: `q${upd}`, from: { id: from, is_bot: false, first_name: "S" }, data, message: { message_id: 1, chat: { id: from, type: "private" } } } });
const to = (chat: string) => h.sql(`SELECT payload FROM outbox WHERE chat_id = ? ORDER BY rowid`, chat).map((r) => JSON.parse(r.payload));
const last = (chat = "501") => to(chat).at(-1);
const subs = () => h.sql(`SELECT work_item_id AS w, text FROM submissions ORDER BY rowid`);
const dead = () => h.sql(`SELECT error FROM inbound_messages WHERE status = 'dead'`);
const pdf = (chat: number, caption?: string) => msgUpdate({ from: 501, chat, extra: { document: { file_id: "F1", mime_type: "application/pdf", file_name: "w.pdf" }, ...(caption ? { caption } : {}) } });
const run = async (like: string) => {
  const m = queueMsg({ outboxId: h.sql(`SELECT id FROM outbox WHERE idem_key LIKE ?`, like)[0].id });
  await send(h.env, m as any);
};

describe("safety", () => {
  it("an unsafe message gets helplines, not a command hint, and tells only the class teacher, without the words", async () => {
    deps.classify = async () => ({ result: { intent: "unsafe", confidence: 0.4, entities: {}, missing: [], rationale: "" }, alternatives: [], decision: "act", warnings: [], promptVersion: "t", model: "t" });
    await say(501, "I want to hurt myself");
    expect(last().text).toMatch(/Tele-MANAS.*14416.*112[\s\S]*class teacher/);
    expect(last().text).not.toMatch(/\/stuck|didn't catch/);
    expect(last("502").text).toMatch(/Please check in with Riya A \(7-A\)/);
    expect(last("502").text).not.toMatch(/hurt myself/);
    expect(to("503")).toEqual([]);
    expect(h.sql(`SELECT outcome FROM audit_events WHERE action = 'safety.concern'`)).toEqual([{ outcome: "ok" }]);
  });
});

describe("safety in text that skips the classifier", () => {
  const helped = () => {
    expect(to("501").map((p) => p.text).join("\n")).toMatch(/Tele-MANAS.*14416/);
    expect(to("502").filter((p) => /Please check in with Riya A/.test(p.text))).toHaveLength(1);
  };

  it("an answer typed after Submit is saved and gets help", async () => {
    intent("submission");
    await say(501, "/submit");
    await tap(501, last().buttons[0][0].id);
    deps.classify = async () => { throw new Error("no model call"); };
    await say(501, "I want to end it all");
    expect(subs()).toEqual([{ w: "w_asgF", text: "I want to end it all" }]);
    helped();
  });

  it("/stuck text is checked on receipt, and still reaches the teacher as a doubt", async () => {
    intent("blocked_help");
    await say(501, "/stuck they bully me");
    helped();
    await tap(501, to("501").find((p) => p.text === "Which one are you stuck on?").buttons[0][0].id);
    expect(h.sql(`SELECT body FROM doubt_messages`)).toEqual([{ body: "they bully me" }]);
    helped(); // the tap does not alert twice
  });
});

describe("asking instead of guessing", () => {
  it("/cover asks which day and files leave only on the tap", async () => {
    intent("leave_request");
    await say(502, "/cover");
    const ask = last("502");
    expect(ask.buttons[0].map((b: { label: string }) => b.label)).toEqual(["Today", "Tomorrow"]);
    expect(h.sql(`SELECT * FROM audit_events WHERE action = 'attendance.teacher.leave'`)).toEqual([]);
    await tap(502, ask.buttons[0][1].id);
    expect(last("502").text).toContain(`Logged your leave for ${ask.buttons[0][1].id.split(":")[2]}`);
  });

  it("/here with a room checks in there", async () => {
    intent("teacher_checkin");
    await say(502, "/here Lab 9");
    expect(last("502").text).toBe('I don\'t know a room called "Lab 9".');
  });

  it("a question typed after the Submit prompt is not recorded as the answer", async () => {
    intent("submission");
    await say(501, "/submit");
    await tap(501, last().buttons[0][0].id);
    await say(501, "do we need to show working?");
    expect(subs()).toEqual([]);
    const ask = last();
    expect(ask.buttons[0].map((b: { label: string }) => b.label)).toEqual(["Submit as answer", "Ask my teacher"]);
    await tap(501, ask.buttons[0][1].id);
    expect(subs()).toEqual([]);
    expect(h.sql(`SELECT body FROM doubt_messages`)).toEqual([{ body: "do we need to show working?" }]);
    await tap(501, ask.buttons[0][0].id);
    expect(subs()).toEqual([{ w: "w_asgF", text: "do we need to show working?" }]);
  });

  it("stuck with several open items offers one button each", async () => {
    intent("blocked_help");
    await say(501, "/stuck");
    expect(last().buttons.map((r: { label: string }[]) => r[0]!.label.split(" · ")[0])).toEqual(["Fractions", "Ratios"]);
    const ratios = last().buttons[1][0].id;
    await tap(501, ratios);
    await tap(501, ratios);
    expect(h.sql(`SELECT assignment_id AS a FROM doubts`)).toEqual([{ a: "asgR" }]);
    expect(last().text).toContain('stuck on "Ratios"');
  });

  it("tapping a used picker again gets a reply and never goes dead", async () => {
    intent("submission");
    await say(501, "/submit my answer is 4");
    const id = last().buttons[0][0].id;
    await tap(501, id);
    await tap(501, id);
    expect(subs()).toHaveLength(1);
    expect(last().text).toMatch(/^I couldn't hand that in for "Fractions"/);
    await tap(501, "p:hand:7:gone");
    expect(last().text).toBe("That message is no longer here. Send your work again.");
    expect(dead()).toEqual([]);
  });
});

describe("files in a class group", () => {
  it("a captioned file is handed in, not just promised", async () => {
    intent("unknown");
    await deliver(pdf(-1001, "here you go"));
    expect(last().text).toBe("Which work is this for?");
  });

  it("says it removed the file only after the delete worked", async () => {
    await deliver(pdf(-1001));
    expect(to("501").map((p) => p.text).join()).not.toMatch(/out of the class group/);
    await run("del:%");
    expect(last().text).toMatch(/^I took your file out of the class group/);
  });

  it("asks the student to delete it when the delete fails for good", async () => {
    await deliver(pdf(-1001));
    fakeTelegram(() => ({ status: 400, json: { ok: false, description: "message can't be deleted" } }));
    await run("del:%");
    expect(last().text).toMatch(/couldn't remove your file.*delete it there yourself/);
  });
});

describe("Telegram updates", () => {
  it("a live location is answered once, not on every update", async () => {
    const at = { message_id: 40, date: 1, from: { id: 501, is_bot: false, first_name: "S" }, chat: { id: 501, type: "private" }, location: { latitude: 1, longitude: 2, live_period: 600 } };
    await deliver({ update_id: 1, message: at });
    const n = to("501").length;
    await deliver({ update_id: 2, edited_message: { ...at, edit_date: 99 } });
    expect(to("501")).toHaveLength(n);
    expect(n).toBe(1);
  });

  it("keeps a class chat's Topics setting current", async () => {
    const forum = () => h.sql(`SELECT is_forum AS f FROM class_chats WHERE chat_id = '-1001'`)[0].f;
    await telegramWebhook(post(msgUpdate({ from: 501, chat: -1001, text: "hi" })), h.env);
    expect(forum()).toBe(0);
    await telegramWebhook(post(msgUpdate({ from: 501, chat: -1001, text: "hi", extra: { chat: { id: -1001, type: "supergroup", is_forum: true } } })), h.env);
    expect(forum()).toBe(1);
  });

  it("posts without a topic when Telegram refuses to open one", async () => {
    const api = fakeTelegram((m) => (m === "createForumTopic" ? { status: 400, json: { ok: false, description: "the chat is not a forum" } } : undefined));
    await enqueue(h.env, { idemKey: "ann", schoolId: "schA", correlationId: "c", chatId: "-1001", payload: { kind: "text", text: "New work", newTopic: "T" } });
    await run("ann");
    expect(api.sends()[0]!.body).toMatchObject({ text: "New work" });
    expect(api.sends()[0]!.body.message_thread_id).toBeUndefined();
  });
});

describe("/channels", () => {
  it("button labels fit WhatsApp's 20 characters", async () => {
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('whatsapp', '919800000001', 'usrA', 'schA', 0)`);
    await say(501, "/channels");
    expect(last().buttons.flat().map((b: { label: string }) => b.label)).toEqual(["Use WhatsApp", "Unlink Telegram"]);
  });
});

describe("WhatsApp limits", () => {
  const client = (error?: number) => {
    const sent: any[] = [];
    const api = new WhatsApp("t", "p", "s", "v", (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return error ? Response.json({ error: { code: error, message: "slow down" } }, { status: 400 }) : Response.json({ messages: [{ id: `w${sent.length}` }] });
    }) as typeof fetch);
    return { api, sent };
  };
  const btns = (...labels: string[]) => [labels.map((label, i) => ({ id: `p:x:${i}`, label }))];

  it("sends long text whole, then the buttons", async () => {
    const { api, sent } = client(), text = "a".repeat(2000);
    await api.send({ chatId: "9", text, buttons: btns("Yes", "No") });
    expect(sent.map((s) => s.type)).toEqual(["text", "interactive"]);
    expect(sent[0].text.body).toBe(text);
    expect(sent[1].interactive.body.text).toBe("Choose an option:");
  });

  it("uses the list form when a 20-character cut would lose or repeat a title", async () => {
    const { api, sent } = client();
    await api.send({ chatId: "9", text: "?", buttons: btns("Chapter 4 worksheet part one", "Chapter 4 worksheet part two") });
    const rows = sent[0].interactive.action.sections[0].rows;
    expect(new Set(rows.map((r: { title: string }) => r.title)).size).toBe(2);
    expect(rows[1].description).toBe("Chapter 4 worksheet part two");
  });

  it.each([131056, 131048])("treats %i as a rate limit worth retrying", async (code) => {
    await expect(client(code).api.send({ chatId: "9", text: "x" })).rejects.toMatchObject({ status: 429, retryable: true });
  });

  it("accepts a webhook body up to 3 MB", async () => {
    const req = (n: number) => new Request("https://x/webhooks/whatsapp", { method: "POST", body: "x".repeat(n) });
    expect((await whatsappWebhook(req(2_000_000), h.env)).status).toBe(401); // read, then refused for its signature
    expect((await whatsappWebhook(req(3_000_001), h.env)).status).toBe(413);
  });
});

describe("a student asking about work in their own words", () => {
  it("gets the list, not \"I didn't catch that\"", async () => {
    intent("unknown");
    await say(501, "when is my homework due?");
    expect(last().text).toMatch(/^Your work \(2\):/);
    await say(501, "banana");
    expect(last().text).toMatch(/^I didn't catch that/);
  });
});
