// #79: the weekly family digest. One card per guardian, child and week; a chat copy only when the family still gets
// messages about that child and their cadence is weekly; built from what a family may see and nothing else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, fakeClient } from "../../packages/ai/src";
import { digestCadence, familyDigests, guardianDigests, markDigestSeen, setDigestCadence } from "../../apps/app/worker/jobs/family-digest";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

const SUN = Date.UTC(2026, 11, 13, 12, 35); // Sunday 13 Dec 2026, 18:05 IST
const H = 3_600_000;
let h: ReturnType<typeof makeEnv>;
const down = () => createHarness(h.env as never, { client: fakeClient(() => { throw new Error("model down"); }) }); // the plain template
const cards = (g = "gA") => h.sql(`SELECT student_id AS s, text, language, source, note, todo FROM family_digests WHERE guardian_id = ? ORDER BY student_id`, g).map((r) => ({ ...r, todo: JSON.parse(r.todo) as string[] }));
const chat = () => h.sql(`SELECT chat_id, payload FROM outbox WHERE idem_key LIKE 'digest-week:%' ORDER BY rowid`).map((r) => ({ chat: r.chat_id, ...JSON.parse(r.payload) }));

beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  (h.env as any).APP_URL = "https://app.example";
  // Two children in class A (Riya A and Kid Two), one guardian linked to both, on Telegram 777.
  h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('usr2', 'schA', 'student', 'Kid Two', 'en', 0), ('gA', 'schA', 'guardian', 'Parent', 'en', 0), ('gX', 'schA', 'guardian', 'Other', 'en', 0)`);
  h.sql(`INSERT INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES ('stu2', 'schA', 'clsA', 'usr2', 'Kid Two', 'kid2')`);
  h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', 'stuA', 'gA', 1), ('schA', 'stu2', 'gA', 1)`);
  h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '777', 'gA', 'schA', 0)`);
  h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('a1', 'schA', 'clsA', 'tchA', 'Fractions', 'x', ?, 'published', 0), ('a2', 'schA', 'clsA', 'tchA', 'Ratios', 'x', ?, 'published', 0)`, SUN - 24 * H, SUN + 48 * H);
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('w1', 'schA', 'a1', 'stuA', 'assigned'), ('w2', 'schA', 'a2', 'stuA', 'in_progress'), ('w3', 'schA', 'a1', 'stu2', 'completed')`);
});

describe("weekly cards and chat copies", () => {
  it("Sunday evening: one card per child, a chat copy each with Seen, only what a family may see; a repeat tick makes nothing", async () => {
    const r = await familyDigests(h.env, SUN, false, "schA", down());
    expect(r).toEqual({ cards: 2, sent: 2 });
    expect(await familyDigests(h.env, SUN + 15 * 60_000, false, "schA", down())).toEqual({ cards: 0, sent: 0 }); // the next tick, same week
    const riya = cards().find((c) => c.s === "stuA")!;
    expect(riya).toMatchObject({ source: "template", language: "en", note: null });
    expect(riya.text).toContain("Weekly update for Riya");
    expect(riya.todo).toEqual(['Ask Riya to hand in "Fractions" (was due Sat, 12 Dec).', expect.stringMatching(/^"Ratios" is due .*: a good time to ask how it's going\.$/)]);
    expect(riya.text + riya.todo.join()).not.toMatch(/Kid Two|Kid/); // no other child
    const copies = chat();
    expect(copies.map((c) => c.chat)).toEqual(["777", "777"]);
    expect(copies[0]!.text).toMatch(/What you can do:\n- /);
    expect(copies[0]!.text).toContain("All updates: https://app.example/guardian/updates");
    expect(copies[0]!.buttons[0][0].id).toMatch(/^p:dig:seen:[\w-]+$/);
  });

  it("not on Sunday evening: nothing; another guardian is never given these cards", async () => {
    expect(await familyDigests(h.env, SUN - 18 * H, false, "schA", down())).toEqual({ cards: 0, sent: 0 }); // Sunday 00:05
    await familyDigests(h.env, SUN, false, "schA", down());
    expect(cards("gX")).toEqual([]);
  });

  it("web only: the card, no chat copy. Paused for one child: that child's card, but chat only for the other", async () => {
    h.sql(`INSERT INTO guardian_prefs (user_id, school_id, digest, updated_at) VALUES ('gA', 'schA', 'web_only', 0)`);
    expect(await familyDigests(h.env, SUN, false, "schA", down())).toEqual({ cards: 2, sent: 0 });
    h.sql(`DELETE FROM family_digests`); h.sql(`DELETE FROM guardian_prefs`);
    h.sql(`UPDATE student_guardians SET messages_paused_at = 1 WHERE student_id = 'stu2'`);
    expect(await familyDigests(h.env, SUN, false, "schA", down())).toEqual({ cards: 2, sent: 1 });
    expect(chat()).toHaveLength(1);
  });

  it("a child the family no longer has consent for gets no card", async () => {
    h.sql(`UPDATE student_guardians SET opted_in_at = NULL WHERE student_id = 'stu2'`);
    expect(await familyDigests(h.env, SUN, false, "schA", down())).toEqual({ cards: 1, sent: 1 });
    expect(cards().map((c) => c.s)).toEqual(["stuA"]);
  });

  it("a language we can't write is said plainly, in readable English", async () => {
    h.sql(`UPDATE users SET locale = 'mr' WHERE id = 'gA'`);
    await familyDigests(h.env, SUN, false, "schA", down());
    expect(cards()[0]).toMatchObject({ language: "en", note: "language_unavailable:mr" });
    expect(chat()[0]!.text).toContain("This is in English because your language isn't available for updates yet.");
  });
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const gA = { userId: "gA", schoolId: "schA", role: "guardian" as const, childIds: ["stuA", "stu2"] };
const gX = { userId: "gX", schoolId: "schA", role: "guardian" as const, childIds: [] as string[] };

describe("the family's own cards", () => {
  it("only this guardian's cards, only for children still linked; Seen keeps its first time and never touches another guardian's card", async () => {
    await familyDigests(h.env, SUN, false, "schA", down());
    const mine = await guardianDigests(h.env, gA);
    expect(mine.map((c) => c.firstName).sort()).toEqual(["Kid", "Riya"]);
    expect(await guardianDigests(h.env, gX)).toEqual([]);
    const first = await markDigestSeen(h.env, gA, mine[0]!.id, "c1");
    expect(first.seenAt).not.toBeNull();
    expect((await markDigestSeen(h.env, gA, mine[0]!.id, "c2")).seenAt).toBe(first.seenAt); // a second tap keeps the first time
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'digest.seen'`)[0].n).toBe(1);
    await expect(markDigestSeen(h.env, gX, mine[0]!.id, "c3")).rejects.toThrow(/digest/);
    expect((await guardianDigests(h.env, { ...gA, childIds: ["stuA"] })).map((c) => c.firstName)).toEqual(["Riya"]); // a changed link hides the card
  });

  it("cadence: weekly by default; web only is remembered and audited; anything else is refused", async () => {
    expect(await digestCadence(h.env, gA)).toBe("weekly");
    expect(await setDigestCadence(h.env, gA, "web_only", "c")).toBe("web_only");
    expect(await digestCadence(h.env, gA)).toBe("web_only");
    await expect(setDigestCadence(h.env, gA, "daily", "c")).rejects.toThrow(/weekly or web_only/);
    await expect(digestCadence(h.env, { userId: "tchA", schoolId: "schA", role: "teacher" })).rejects.toThrow();
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'digest.cadence'`)[0].n).toBe(1);
  });
});

describe("/digest in chat", () => {
  let upd = 9300;
  const deliver = async (u: unknown) => { const before = h.inbound.length; await telegramWebhook(post(u), h.env); for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId); };
  const tap = (from: number, data: string) => deliver({ update_id: upd++, callback_query: { id: `q${upd}`, from: { id: from, is_bot: false, first_name: "P" }, data, message: { message_id: 1, chat: { id: from, type: "private" } } } });
  const last = (chat: string) => JSON.parse(h.sql(`SELECT payload FROM outbox WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1`, chat)[0].payload);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(SUN); // the work above is dated around this Sunday
    fakeTelegram();
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '778', 'gX', 'schA', 0)`);
  });

  it("two children: asks which by first name, then gives that child's digest with Seen; the tap marks it once", async () => {
    await deliver(msgUpdate({ from: 777, chat: 777, text: "/digest" }));
    expect(last("777").text).toBe("Which child's update do you want?");
    expect(last("777").buttons.flat().map((b: { label: string }) => b.label)).toEqual(["Kid", "Riya"]);
    await tap(777, last("777").buttons[1][0].id); // Riya
    const d = last("777");
    expect(d.text).toMatch(/^Weekly update for Riya[\s\S]*What you can do:\n- Ask Riya to hand in "Fractions"/);
    expect(d.text).not.toMatch(/Kid Two/);
    await tap(777, d.buttons[0][0].id);
    await tap(777, d.buttons[0][0].id);
    expect(last("777").text).toMatch(/^Marked as seen on \d+ \w+\. It stays on your Updates page\. Seen doesn't close anything for Riya\./);
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'digest.seen'`)[0].n).toBe(1);
    expect(h.sql(`SELECT count(*) AS n FROM family_digests`)[0].n).toBe(1); // the same card, not a new one each ask
  });

  it("another guardian gets none of it, even with the card's id; a pause doesn't stop an explicit ask; web/weekly sets cadence", async () => {
    await deliver(msgUpdate({ from: 777, chat: 777, text: "/digest" }));
    await tap(777, last("777").buttons[1][0].id);
    const id = h.sql(`SELECT id FROM family_digests`)[0].id;
    await deliver(msgUpdate({ from: 778, chat: 778, text: "/digest" }));
    expect(last("778").text).toBe("I don't have a child of yours with updates switched on. Your school can link them.");
    await tap(778, `p:dig:seen:${id}`);
    expect(last("778").text).toMatch(/can't find that update/);
    h.sql(`UPDATE student_guardians SET messages_paused_at = 1 WHERE guardian_id = 'gA'`);
    await deliver(msgUpdate({ from: 777, chat: 777, text: "/digest" }));
    expect(last("777").text).toBe("Which child's update do you want?");
    await deliver(msgUpdate({ from: 777, chat: 777, text: "/digest web" }));
    expect(last("777").text).toMatch(/^Done\. Weekly digests now stay on the web/);
    expect(await digestCadence(h.env, gA)).toBe("web_only");
  });

  it("not for staff", async () => {
    await deliver(msgUpdate({ from: 502, chat: 502, text: "/digest" }));
    expect(last("502").text).toBe("/digest is for families. Send /status or /mywork.");
  });

  it("Sunday digest delivers to WhatsApp when preferred, and /quiet cannot target another guardian's child", async () => {
    const { whatsappWebhook } = await import("../../apps/app/worker/channels/gateway");
    const { createHmac } = await import("node:crypto");
    const { quietMenu, onQuietButton } = await import("../../apps/app/worker/jobs/family-digest");
    const SECRET = "wa-sec", PNID = "12345";
    Object.assign(h.env as any, { WHATSAPP_TOKEN: "tok", WHATSAPP_PHONE_NUMBER_ID: PNID, WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: "v" });
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, preferred, created_at) VALUES ('whatsapp', '919877770001', 'gA', 'schA', 1, 0)`);
    await familyDigests(h.env, SUN, false, "schA", down());
    expect(h.sql(`SELECT channel, chat_id FROM outbox WHERE idem_key LIKE 'digest-week:%' ORDER BY rowid`)).toEqual([
      { channel: "whatsapp", chat_id: "919877770001" },
      { channel: "whatsapp", chat_id: "919877770001" },
    ]);

    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: PNID },
      contacts: [{ wa_id: "919877770001", profile: { name: "Parent" } }],
      messages: [{ from: "919877770001", id: "wamid.D1", timestamp: String(Math.floor(SUN / 1000)), type: "text", text: { body: "/digest" } }] } }] }] });
    const sig = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
    const before = h.inbound.length;
    await whatsappWebhook(new Request("https://x/webhooks/whatsapp", { method: "POST", headers: { "X-Hub-Signature-256": sig }, body }), h.env);
    for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
    expect(last("919877770001").text).toBe("Which child's update do you want?");

    // Cross-guardian isolation on /quiet button
    expect((await onQuietButton(h.env, { userId: "gX", schoolId: "schA", role: "guardian", childIds: [] }, "off:stuA", "c")).text).toMatch(/can't find that child/);
    const q = await quietMenu(h.env, { userId: "gA", schoolId: "schA", role: "guardian", childIds: ["stuA", "stu2"] }, undefined, "c");
    expect(q.buttons!.flat().length).toBe(3); // 2 children + Pause all = 3 native WhatsApp buttons
  });
});
