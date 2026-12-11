// Staging regression 2026-12-08: a web publish reached no chat; /mywork, /status and the status button answered
// "I didn't catch that"; a question to the bot in a Discord class channel got nothing; a Telegram group that became
// a supergroup lost its class link.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db as makeDb } from "../../packages/db/src";
import { chatRepo, handleIntent } from "../../apps/app/worker/api/intents";
import { announceAssignment, announceRecent } from "../../apps/app/worker/channels/announce";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deliver } from "../../apps/app/worker/channels/outbox";
import { deps } from "../../apps/app/worker/channels/deps";
import { fakeTelegram, makeEnv, msgUpdate, post, queueMsg, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
let api: ReturnType<typeof fakeTelegram>;
const original = { ...deps };
const classified = vi.fn();
beforeEach(() => {
  h = makeEnv(); seed(h.sql); api = fakeTelegram(); classified.mockReset();
  deps.classify = async () => { classified(); throw new Error("the classifier must not be called"); };
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

const teacherA = { userId: "tchA", schoolId: "schA", role: "teacher" as const, classIds: ["clsA"] };
async function publish(title = "Equivalent fractions practice") {
  const r = chatRepo(h.env, makeDb(h.env.DB), teacherA, "web");
  const a = await r.createAssignment({ classId: "clsA", title, subject: "Maths", instructions: "Q1 to Q10 on page 42.", dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString() });
  await r.transitionAssignment(a.id, "submit");
  await r.transitionAssignment(a.id, "approve");
  return a.id;
}
const out = () => h.sql(`SELECT channel, chat_id AS chat, idem_key AS k, payload FROM outbox ORDER BY rowid`).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
async function deliverTg(update: unknown) {
  const before = h.inbound.length;
  await telegramWebhook(post(update), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}

describe("1. publishing on the web reaches chat", () => {
  it("posts a new topic in the class's Telegram forum and the Discord forum, and DMs each linked student, once", async () => {
    h.sql(`INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('discord', 'FORUM7B', 'schA', 'clsA', 1, 'tchA', 0), ('discord', 'CLASSROOM7B', 'schA', 'clsA', 0, 'tchA', 0)`);
    const id = await publish();
    expect(await announceRecent(h.env)).toBe(1);
    expect(await announceRecent(h.env)).toBe(0); // the Ticker's catch-up finds nothing left
    await announceAssignment(h.env, "schA", id); // and the immediate call after publish adds nothing twice
    const o = out();
    expect(o.map((x) => [x.channel, x.chat])).toEqual([["telegram", "-1001"], ["discord", "FORUM7B"], ["telegram", "501"]]);
    expect(o[0]!.payload).toMatchObject({ newTopic: expect.stringContaining("Equivalent fractions practice"), assignmentId: id });
    expect(o[0]!.payload.text).toContain("New for 7-A · Maths");
    expect(o[2]!.payload.buttons[0][0]).toEqual({ id: "p:menu:mywork", label: "My work" });
  });

  it("the Telegram post opens its topic once, posts into it, and ties the topic to the assignment", async () => {
    const id = await publish();
    await announceRecent(h.env);
    const row = h.sql(`SELECT id FROM outbox WHERE chat_id = '-1001'`)[0];
    api = fakeTelegram((m) => (m === "createForumTopic" ? { json: { ok: true, result: { message_thread_id: 77 } } } : undefined));
    await deliver(h.env, queueMsg({ outboxId: row.id }) as any);
    expect(api.calls.map((c) => c.method)).toEqual(["createForumTopic", "sendMessage"]);
    expect(api.sends()[0]!.body.message_thread_id).toBe(77);
    expect(h.sql(`SELECT telegram_topic_id AS t FROM assignments WHERE id = ?`, id)[0].t).toBe("77");
  });

  it("a draft, or another school's assignment, announces nothing", async () => {
    const r = chatRepo(h.env, makeDb(h.env.DB), teacherA, "web");
    const a = await r.createAssignment({ classId: "clsA", title: "Draft", instructions: "", dueAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(await announceAssignment(h.env, "schA", a.id)).toBe(0);
    const id = await publish();
    expect(await announceAssignment(h.env, "schB", id)).toBe(0);
  });
});

describe("2. /mywork and /status always answer, with no model call", () => {
  beforeEach(async () => { await publish("Ratios sheet"); h.sql(`DELETE FROM outbox`); });

  it("a student's /mywork lists their open work", async () => {
    await deliverTg(msgUpdate({ from: 501, chat: 501, text: "/mywork" }));
    expect(classified).not.toHaveBeenCalled();
    const o = out();
    expect(o).toHaveLength(1);
    expect(o[0]!.payload.text).toMatch(/Your work \(1\):\n- Ratios sheet \(Maths\): due .*not started/);
  });

  it("the admin's School status button and a teacher's /status in the class group answer privately", async () => {
    await deliverTg({ update_id: 88001, callback_query: { id: "qs", from: { id: 503, is_bot: false, first_name: "A" }, data: "p:menu:status", message: { message_id: 4, chat: { id: 503, type: "private" } } } });
    await deliverTg(msgUpdate({ from: 502, chat: -1001, text: "/status" }));
    expect(classified).not.toHaveBeenCalled();
    const o = out();
    expect(o.map((x) => x.chat)).toEqual(["503", "502"]); // the teacher's answer goes to their DM, not the group
    expect(o[0]!.payload.text).toBe("School right now:\n- 7-A: 1 open, 0 stuck, 0 to mark, 0 overdue");
    expect(o[1]!.payload.text).toBe("Your classes right now:\n- 7-A: 1 open, 0 stuck, 0 to mark, 0 overdue");
  });

  it("a student typing a button's exact label gets that button; anything longer stays text", async () => {
    const seen: string[] = [];
    deps.classify = async (...a) => { seen.push(`${a[1].kind} ${a[1].text}`); return original.classify(...a); };
    for (const text of [" My Work ", "Main menu", "I’m stuck", "submit", "I'm stuck on angles"]) await deliverTg(msgUpdate({ from: 501, chat: 501, text }));
    // /mywork and /menu answer directly; /stuck and /submit are read by rule, exactly as the buttons are.
    expect(seen).toEqual(["command /stuck", "command /submit", "text I'm stuck on angles"]);
    expect(out()[0]!.payload.text).toContain("Your work (1):");
  });

  it("each role is pointed at its own commands", async () => {
    await deliverTg(msgUpdate({ from: 503, chat: 503, text: "/mywork" }));
    expect(out()[0]!.payload.text).toBe("/mywork is for students. Send /status for your classes.");
  });
});

describe("3. a message addressed to the bot is never left unanswered", () => {
  const ctx = (addressed: boolean, reply = vi.fn(async () => {})) => ({
    env: h.env, actor: { userId: "admA", schoolId: "schA", role: "admin" as const }, reply, addressed,
    envelope: { id: "e", correlationId: "c", channel: "discord", providerMessageId: "m", receivedAt: "", kind: "text", from: { channelUserId: "803" }, chat: { id: "C7B", type: "group" } } as any,
  });
  it("a mention in a class channel gets a hint; plain class chatter stays quiet", async () => {
    const said = ctx(true);
    await handleIntent(said, { intent: "unknown", confidence: 0.2, entities: {}, missing: [], rationale: "" });
    expect(said.reply).toHaveBeenCalledWith("I didn't catch that. Try /status, or /menu for everything.");
    const chatter = ctx(false);
    await handleIntent(chatter, { intent: "unknown", confidence: 0.2, entities: {}, missing: [], rationale: "" });
    expect(chatter.reply).not.toHaveBeenCalled();
  });
});

describe("4. a group that becomes a supergroup keeps its class", () => {
  it("moves the class link to the new chat id", async () => {
    await telegramWebhook(post({ update_id: 88100, message: { message_id: 9, date: 1, chat: { id: -1001, type: "group" }, migrate_to_chat_id: -1009900 } }), h.env);
    expect(h.sql(`SELECT chat_id FROM class_chats WHERE class_id = 'clsA'`)).toEqual([{ chat_id: "-1009900" }]);
    expect(h.inbound).toHaveLength(0);
  });
});
