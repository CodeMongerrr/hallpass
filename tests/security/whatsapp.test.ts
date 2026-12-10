// WhatsApp Cloud API: handshake, signed webhooks, Meta's payload shapes, linking by JOIN, the 24 h window, statuses.
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whatsappHandshake, whatsappWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deliver, enqueue } from "../../apps/app/worker/channels/outbox";
import { deps, type IntentCtx } from "../../apps/app/worker/channels/deps";
import { WhatsApp, waLink } from "../../packages/channels/src/index";
import { makeEnv, queueMsg, seed } from "./harness";

const SECRET = "app-secret", PNID = "1234567890";
let h: ReturnType<typeof makeEnv>;
let seen: IntentCtx[];
let graph: { method: string; url: string; body: any }[];
const original = { ...deps };

// Meta's webhook envelope (Cloud API "messages" field)
const hook = (value: object) => ({ object: "whatsapp_business_account", entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550001111", phone_number_id: PNID }, ...value } }] }] });
const msg = (from: string, id: string, m: object, name = "Riya") => hook({ contacts: [{ profile: { name }, wa_id: from }], messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), ...m }] });
const post = (payload: object, secret = SECRET, tamper = false) => {
  const body = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return new Request("https://x/webhooks/whatsapp", { method: "POST", headers: { "X-Hub-Signature-256": sig, "content-type": "application/json" }, body: tamper ? body.replace("Riya", "Evil") : body });
};
async function run(payload: object) {
  const before = h.inbound.length;
  const res = await whatsappWebhook(post(payload), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId).catch(() => undefined);
  return res;
}

beforeEach(() => {
  h = makeEnv(); seed(h.sql); seen = []; graph = [];
  Object.assign(h.env as any, { WHATSAPP_TOKEN: "wa-token", WHATSAPP_PHONE_NUMBER_ID: PNID, WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: "verify-me" });
  h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('whatsapp', '919800000001', 'usrA', 'schA', 0)`);
  deps.handle = async (ctx) => { seen.push(ctx); await ctx.reply("noted", { buttons: [[{ id: "p:x:approve", label: "Approve" }, { id: "p:x:reject", label: "Reject" }]] }); };
  vi.stubGlobal("fetch", vi.fn(async (u: string | URL, init?: RequestInit) => {
    const url = String(u);
    graph.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/media-ok")) return Response.json({ url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1", file_size: 9, mime_type: "application/pdf" });
    if (url.includes("/media-evil")) return Response.json({ url: "https://169.254.169.254/latest", file_size: 9 });
    if (url.includes("/media-redirect")) return Response.json({ url: "https://lookaside.fbsbx.com/redirect", file_size: 9 });
    if (url.includes("lookaside.fbsbx.com/redirect")) { expect(init?.redirect).toBe("manual"); return new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }); }
    if (url.includes("lookaside.fbsbx.com")) { expect(init?.redirect).toBe("manual"); return new Response(new TextEncoder().encode("%PDF-1.7\n")); }
    if (url.endsWith(`/${PNID}/messages`)) return Response.json({ messaging_product: "whatsapp", contacts: [{ wa_id: "x" }], messages: [{ id: `wamid.${graph.length}` }] });
    return Response.json({ error: { message: "unexpected", code: 100 } }, { status: 400 });
  }));
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

describe("webhook security", () => {
  it("the GET handshake echoes the challenge only for our verify token", async () => {
    const ok = await whatsappHandshake(new Request("https://x/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345"), h.env);
    expect(await ok.text()).toBe("12345");
    expect((await whatsappHandshake(new Request("https://x/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1"), h.env)).status).toBe(403);
  });
  it.each([["no signature", ""], ["wrong secret", "other"], ["tampered body", "tamper"]])("rejects %s and stores nothing", async (_l, how) => {
    const p = msg("919800000001", "wamid.A", { type: "text", text: { body: "hi" } });
    const req = how === "" ? new Request("https://x", { method: "POST", body: JSON.stringify(p) }) : post(p, how === "other" ? "other" : SECRET, how === "tamper");
    expect((await whatsappWebhook(req, h.env)).status).toBe(401);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
  });
  it("a replayed message (same wamid) is handled once", async () => {
    const p = msg("919800000001", "wamid.R", { type: "text", text: { body: "stuck on Q3" } });
    await run(p); await run(p);
    expect(seen).toHaveLength(1);
  });
  it("a change with no phone number id at all is ignored too", async () => {
    const p = msg("919800000001", "wamid.N", { type: "text", text: { body: "hi" } });
    delete (p.entry[0]!.changes[0]!.value as any).metadata;
    await run(p);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
  });
  it("traffic for another phone number id is ignored", async () => {
    const p = msg("919800000001", "wamid.O", { type: "text", text: { body: "hi" } });
    (p.entry[0]!.changes[0]!.value as any).metadata.phone_number_id = "999";
    await run(p);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
  });
});

describe("Meta's message shapes", () => {
  const wa = new WhatsApp("t", PNID, SECRET, "v");
  const ids = () => ({ id: "i", correlationId: "c" });
  it.each([
    ["text", { type: "text", text: { body: "hello" } }, { kind: "text", text: "hello" }],
    ["JOIN code", { type: "text", text: { body: "join K7Q2PX" } }, { kind: "command", text: "/start K7Q2PX" }],
    ["slash command", { type: "text", text: { body: "/mywork" } }, { kind: "command", text: "/mywork" }],
    ["button reply", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "p:prop1:approve", title: "Approve" } } }, { kind: "button", button: { proposalId: "prop1", choice: "approve" } }],
    ["list reply", { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu_3", title: "My work" } } }, { kind: "text", text: "My work" }],
    ["location", { type: "location", location: { latitude: 12.9, longitude: 77.6 } }, { kind: "location", location: { lat: 12.9, lng: 77.6, live: false } }],
    ["template quick reply", { type: "button", button: { text: "Seen", payload: "seen" } }, { kind: "text", text: "Seen" }],
  ])("%s", (_l, m, want) => {
    const r = wa.parseAll(msg("9198", "wamid.1", m), ids);
    expect(r.inbound[0]!.envelope).toMatchObject({ channel: "whatsapp", chat: { id: "9198", type: "private" }, from: { channelUserId: "9198", displayName: "Riya" }, ...want });
  });
  it("media arrives as an id with its type and caption", () => {
    const r = wa.parseAll(msg("9198", "wamid.2", { type: "document", document: { id: "MEDIA1", mime_type: "application/pdf", filename: "essay.pdf", caption: "my essay" } }), ids);
    expect(r.inbound[0]).toMatchObject({ envelope: { kind: "document", text: "my essay" }, media: { fileId: "MEDIA1", mime: "application/pdf", name: "essay.pdf" } });
  });
  it("stickers and reactions are ignored; a batch with statuses is split out", () => {
    const p = hook({ messages: [{ from: "9198", id: "w1", timestamp: "1", type: "sticker", sticker: { id: "s" } }],
      statuses: [{ id: "wamid.S", status: "delivered", timestamp: "1700000000", recipient_id: "9198" }, { id: "wamid.F", status: "failed", timestamp: "1700000001", recipient_id: "9198", errors: [{ code: 131026, title: "Message undeliverable" }] }] });
    const r = wa.parseAll(p, ids);
    expect(r.inbound).toHaveLength(0);
    expect(r.statuses).toEqual([
      { messageId: "wamid.S", status: "delivered", at: 1700000000000, recipient: "9198", error: undefined },
      { messageId: "wamid.F", status: "failed", at: 1700000001000, recipient: "9198", error: "131026 Message undeliverable" }]);
  });
});

describe("through the pipeline", () => {
  it("a linked person's message reaches the handler; the reply goes out with reply buttons", async () => {
    await run(msg("919800000001", "wamid.P1", { type: "text", text: { body: "/submit" } }));
    expect(seen[0]!.actor).toMatchObject({ userId: "usrA", role: "student" });
    const id = h.sql(`SELECT id FROM outbox`)[0].id;
    await deliver(h.env, queueMsg({ outboxId: id }) as any);
    const sent = graph.find((g) => g.url.endsWith(`/${PNID}/messages`))!;
    expect(sent.url).toBe(`https://graph.facebook.com/v27.0/${PNID}/messages`);
    expect(sent.body).toMatchObject({ messaging_product: "whatsapp", to: "919800000001", type: "interactive",
      interactive: { type: "button", action: { buttons: [{ reply: { id: "p:x:approve", title: "Approve" } }, { reply: { id: "p:x:reject", title: "Reject" } }] } } });
    expect(h.sql(`SELECT status, provider_message_id FROM outbox`)[0]).toMatchObject({ status: "sent" });
  });

  it("JOIN <code> from the wa.me link links the number to the invited student", async () => {
    h.sql(`INSERT INTO students (id, school_id, class_id, name, roster_key) VALUES ('stuW', 'schA', 'clsA', 'Kabir', 'kabir')`);
    h.sql(`INSERT INTO invites (id, school_id, role, code_hash, student_id, expires_at) VALUES ('iw', 'schA', 'student', ?, 'stuW', ?)`, createHash("sha256").update("K7Q2PX").digest("hex"), Date.now() + 3_600_000);
    expect(waLink("+91 98000 00000", "K7Q2PX")).toBe("https://wa.me/919800000000?text=JOIN%20K7Q2PX");
    await run(msg("919811112222", "wamid.J", { type: "text", text: { body: "JOIN K7Q2PX" } }, "Kabir"));
    expect(h.sql(`SELECT ci.channel FROM channel_identities ci JOIN students s ON s.user_id = ci.user_id WHERE s.id = 'stuW'`)).toEqual([{ channel: "whatsapp" }]);
  });

  it("a file is fetched by media id from Meta's CDN only", async () => {
    await run(msg("919800000001", "wamid.M1", { type: "document", document: { id: "media-ok", mime_type: "application/pdf", filename: "a.pdf" } }));
    expect(seen[0]!.envelope.media).toMatchObject({ mime: "application/pdf", bytes: 9 });
    seen = [];
    await run(msg("919800000001", "wamid.M2", { type: "document", document: { id: "media-evil", mime_type: "application/pdf" } }));
    expect(graph.some((g) => g.url.includes("169.254"))).toBe(false);
    expect(seen).toHaveLength(0);
    await run(msg("919800000001", "wamid.M3", { type: "document", document: { id: "media-redirect", mime_type: "application/pdf" } }));
    expect(graph.some((g) => g.url.includes("evil.example"))).toBe(false); // the redirect is refused, the token never follows it
    expect(seen).toHaveLength(0);
  });
});

describe("the 24-hour window", () => {
  const put = (key: string, template?: object) => enqueue(h.env, { idemKey: key, schoolId: "schA", correlationId: "c", channel: "whatsapp", chatId: "919800000001",
    payload: { kind: "text", text: "Essay is due Friday", ...(template ? { template } : {}) } as any });
  it("outside the window with no template: failed clearly and audited, nothing sent", async () => {
    const id = await put("w1");
    const m = queueMsg({ outboxId: id });
    await deliver(h.env, m as any);
    expect(graph.filter((g) => g.url.endsWith("/messages"))).toHaveLength(0);
    expect(h.sql(`SELECT status, error FROM outbox`)[0]).toMatchObject({ status: "failed", error: expect.stringContaining("outside_24h_window") });
    expect(h.sql(`SELECT action FROM audit_events`)).toEqual([{ action: "send_failure" }]);
    expect(m.acked).toBe(true);
  });
  it("outside the window with a template: the template goes out", async () => {
    const id = await put("w2", { name: "assignment_reminder", lang: "en", params: ["Riya", "Essay", "Friday"] });
    await deliver(h.env, queueMsg({ outboxId: id }) as any);
    expect(graph.at(-1)!.body).toMatchObject({ type: "template", template: { name: "assignment_reminder", language: { code: "en" }, components: [{ type: "body", parameters: [{ text: "Riya" }, { text: "Essay" }, { text: "Friday" }] }] } });
  });
  it("inside the window: free text", async () => {
    await whatsappWebhook(post(msg("919800000001", "wamid.W", { type: "text", text: { body: "hi" } })), h.env); // a message within the last 24 h
    const id = await put("w3", { name: "assignment_reminder", lang: "en", params: [] });
    await deliver(h.env, queueMsg({ outboxId: id }) as any);
    expect(graph.at(-1)!.body).toMatchObject({ type: "text", text: { body: "Essay is due Friday" } });
  });
});

describe("status webhooks", () => {
  it("move delivery forward only; a failure marks the outbox row failed and audits it", async () => {
    h.sql(`INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, provider_message_id, created_at)
      VALUES ('o1', 'k1', 'schA', 'c', 'whatsapp', '9198', '{"kind":"text","text":"x"}', 'sent', 1, 'wamid.S1', 0), ('o2', 'k2', 'schA', 'c', 'whatsapp', '9198', '{"kind":"text","text":"x"}', 'sent', 1, 'wamid.S2', 0)`);
    const st = (id: string, status: string, extra: object = {}) => ({ id, status, timestamp: "1700000000", recipient_id: "9198", ...extra });
    await whatsappWebhook(post(hook({ statuses: [st("wamid.S1", "delivered"), st("wamid.S1", "read"), st("wamid.S1", "sent")] })), h.env);
    expect(h.sql(`SELECT delivery FROM outbox WHERE id = 'o1'`)[0].delivery).toBe("read"); // a late "sent" doesn't move it back
    await whatsappWebhook(post(hook({ statuses: [st("wamid.S2", "failed", { errors: [{ code: 131047, title: "Re-engagement message" }] })] })), h.env);
    expect(h.sql(`SELECT status, delivery, error FROM outbox WHERE id = 'o2'`)[0]).toEqual({ status: "failed", delivery: "failed", error: "131047 Re-engagement message" });
    expect(h.sql(`SELECT action, resource_id FROM audit_events`)).toEqual([{ action: "send_failure", resource_id: "o2" }]);
  });
});

describe("sending shapes", () => {
  const wa = new WhatsApp("t", PNID, SECRET, "v");
  const ids = (n: number) => [Array.from({ length: n }, (_, i) => ({ id: `b${i}`, label: `Option ${i}` }))];
  it("up to 3 options are buttons, up to 10 a list, more numbered text; links go in the text", async () => {
    await wa.send({ chatId: "1", text: "Pick", buttons: ids(5) });
    expect(graph.at(-1)!.body.interactive).toMatchObject({ type: "list", action: { sections: [{ rows: expect.arrayContaining([{ id: "b4", title: "Option 4" }]) }] } });
    await wa.send({ chatId: "1", text: "Pick", buttons: ids(12) });
    expect(graph.at(-1)!.body).toMatchObject({ type: "text", text: { body: expect.stringContaining("12. Option 11") } });
    await wa.send({ chatId: "1", text: "Open", buttons: [[{ url: "https://x/app", label: "Web app" }]] });
    expect(graph.at(-1)!.body.text.body).toBe("Open\nWeb app: https://x/app");
  });
});

describe("one person, several accounts (#85)", () => {
  const tap = (id: string, n: number) => run(msg("919800000001", `wamid.T${n}`, { type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: "x" } } }));
  const lastTo = (chat: string) => JSON.parse(h.sql(`SELECT payload FROM outbox WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1`, chat)[0].payload);
  const overdue = () => {
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asg', 'schA', 'clsA', 'tchA', 'Essay', 'x', ?, 'published', 0)`, Date.now() - 3_600_000);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wi', 'schA', 'asg', 'stuA', 'assigned')`);
  };

  it("updates go to Telegram until the person chooses WhatsApp with /channels; then reminders go there", async () => {
    const { reminderSweep } = await import("../../apps/app/worker/jobs/reminders");
    await run(msg("919800000001", "wamid.C1", { type: "text", text: { body: "/channels" } }));
    const menu = lastTo("919800000001");
    expect(menu.text).toMatch(/^Your Hallpass accounts:\n- Telegram ending 501: your messages go here\n- WhatsApp \(this chat\)/);
    expect(menu.buttons.flat().map((b: { id: string }) => b.id)).toEqual(["p:route:prefer:whatsapp", "p:route:unlink:whatsapp"]);
    await tap("p:route:prefer:whatsapp", 1);
    expect(lastTo("919800000001").text).toMatch(/^Done\. Your Hallpass messages go to WhatsApp from now on\./);
    overdue();
    await reminderSweep(h.env, Date.now(), "schA");
    expect(h.sql(`SELECT channel, chat_id FROM outbox WHERE idem_key LIKE 'remind:%'`)).toEqual([{ channel: "whatsapp", chat_id: "919800000001" }]);
    expect(h.sql(`SELECT action FROM audit_events WHERE action = 'channel.prefer'`)).toHaveLength(1);
  });

  it("unlinking asks first, says where messages go next, removes only this account and keeps the past", async () => {
    await run(msg("919800000001", "wamid.C2", { type: "text", text: { body: "/channels" } }));
    await tap("p:route:unlink:whatsapp", 2);
    expect(lastTo("919800000001").text).toMatch(/^Unlink this WhatsApp account from Hallpass\? .*Your messages will go to Telegram instead\. Past messages and your work stay\./);
    await tap("p:route:unlink:telegram", 3); // the Telegram account can only be unlinked from Telegram
    expect(lastTo("919800000001").text).toBe("To unlink your Telegram account, send /channels from Telegram.");
    const kept = h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n;
    await tap("p:route:unlinkok:whatsapp", 4);
    expect(h.sql(`SELECT channel FROM channel_identities WHERE user_id = 'usrA'`)).toEqual([{ channel: "telegram" }]);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBeGreaterThanOrEqual(kept);
    expect(h.sql(`SELECT action FROM audit_events WHERE action = 'channel.unlink'`)).toHaveLength(1);
    overdue();
    const { reminderSweep } = await import("../../apps/app/worker/jobs/reminders");
    await reminderSweep(h.env, Date.now(), "schA");
    expect(h.sql(`SELECT channel, chat_id FROM outbox WHERE idem_key LIKE 'remind:%'`)).toEqual([{ channel: "telegram", chat_id: "501" }]);
  });

  it("after 24 hours WhatsApp sends the school's approved template, on one line; without one it fails clearly", async () => {
    const send = async (id: string) => {
      await enqueue(h.env, { idemKey: id, schoolId: "schA", correlationId: "c", channel: "whatsapp", chatId: "919800000009", payload: { kind: "text", text: "\"Essay\" is due Fri.\n\nTap My work." } });
      const row = h.sql(`SELECT id FROM outbox WHERE idem_key = ?`, id)[0].id;
      await deliver(h.env, queueMsg({ outboxId: row }) as any);
      return row;
    };
    const failed = await send("t1");
    expect(h.sql(`SELECT status, error FROM outbox WHERE id = ?`, failed)[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/outside_24h_window/) });
    (h.env as any).WHATSAPP_TEMPLATE = "hallpass_update";
    const ok = await send("t2");
    expect(h.sql(`SELECT status FROM outbox WHERE id = ?`, ok)[0].status).toBe("sent");
    expect(graph.at(-1)!.body).toMatchObject({ type: "template", template: { name: "hallpass_update", language: { code: "en" }, components: [{ type: "body", parameters: [{ type: "text", text: "\"Essay\" is due Fri. · Tap My work." }] }] } });
  });

  it("the same command gets the same words on WhatsApp and Telegram", async () => {
    const { telegramWebhook } = await import("../../apps/app/worker/channels/gateway");
    const { msgUpdate, post: tgPost } = await import("./harness");
    await run(msg("919800000001", "wamid.M1", { type: "text", text: { body: "/mywork" } }));
    const before = h.inbound.length;
    await telegramWebhook(tgPost(msgUpdate({ from: 501, chat: 501, text: "/mywork" })), h.env);
    for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
    expect(lastTo("919800000001").text).toBe(lastTo("501").text);
    expect(lastTo("501").text).toBe("Nothing open right now.");
  });
});

describe("parent features on WhatsApp", () => {
  const lastTo = (chat: string) => JSON.parse(h.sql(`SELECT payload FROM outbox WHERE chat_id = ? ORDER BY rowid DESC LIMIT 1`, chat)[0].payload);
  const setupGuardian = () => {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('gW', 'schA', 'guardian', 'Sunita', 'en', 0), ('gOther', 'schA', 'guardian', 'Other', 'en', 0)`);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', 'stuA', 'gW', 1)`);
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, preferred, created_at) VALUES ('whatsapp', '919822223333', 'gW', 'schA', 1, 0), ('whatsapp', '919899990000', 'gOther', 'schA', 1, 0)`);
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asgW', 'schA', 'clsA', 'tchA', 'Fractions', 'x', ?, 'published', 0)`, Date.now() - 72 * 3_600_000);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wiW', 'schA', 'asgW', 'stuA', 'assigned')`);
  };

  it("template quick-reply button with p:... payload parses as a button and marks escalation seen", async () => {
    setupGuardian();
    const { reminderSweep, decideReminder } = await import("../../apps/app/worker/jobs/reminders");
    await reminderSweep(h.env, Date.now(), "schA");
    const decId = h.sql(`SELECT id FROM reminder_decisions WHERE work_item_id = 'wiW' AND rule = 'overdue_guardian'`)[0].id as string;
    await decideReminder(h.env, { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, decId, "approve", "c");
    const sent = lastTo("919822223333");
    expect(sent.buttons).toEqual([[{ id: `p:esc:seen:${decId}`, label: "Seen" }]]);

    // Another guardian cannot acknowledge Sunita's escalation even with the button id.
    await run(msg("919899990000", "wamid.EscOther", { type: "button", button: { text: "Seen", payload: `p:esc:seen:${decId}` } }));
    expect(lastTo("919899990000").text).toMatch(/can't find that update/);
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'guardian.seen'`)[0].n).toBe(0);

    // Sunita taps the template quick-reply button (parsed as button, not text).
    await run(msg("919822223333", "wamid.Esc1", { type: "button", button: { text: "Seen", payload: `p:esc:seen:${decId}` } }));
    expect(lastTo("919822223333").text).toMatch(/Marked as seen for Riya/);
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'guardian.seen' AND actor_id = 'gW' AND resource_id = ?`, decId)[0].n).toBe(1);
  });

  it("/quiet pauses and resumes per child with native <=3 reply buttons", async () => {
    setupGuardian();
    await run(msg("919822223333", "wamid.Q1", { type: "text", text: { body: "/quiet" } }));
    const pausedReply = lastTo("919822223333");
    expect(pausedReply.text).toMatch(/Messages about Riya are paused/);
    expect(pausedReply.buttons.flat()).toEqual([{ id: "p:quiet:on:stuA", label: "Resume Riya" }]);
    expect(h.sql(`SELECT messages_paused_at AS p FROM student_guardians WHERE guardian_id = 'gW'`)[0].p).not.toBeNull();

    // Resume via button tap -> delivers native button on WhatsApp (<=3 buttons)
    await deliver(h.env, queueMsg({ outboxId: h.sql(`SELECT id FROM outbox WHERE chat_id = '919822223333' ORDER BY rowid DESC LIMIT 1`)[0].id }) as any);
    expect(graph.at(-1)!.body.interactive.type).toBe("button");

    await run(msg("919822223333", "wamid.Q2", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "p:quiet:on:stuA", title: "Resume Riya" } } }));
    expect(lastTo("919822223333").text).toMatch(/Messages about Riya are back on/);
    expect(h.sql(`SELECT messages_paused_at AS p FROM student_guardians WHERE guardian_id = 'gW'`)[0].p).toBeNull();
    expect(h.sql(`SELECT action, json_extract(detail, '$.messages') AS m FROM audit_events WHERE action = 'guardian.messages' ORDER BY created_at`)).toEqual([
      { action: "guardian.messages", m: 0 },
      { action: "guardian.messages", m: 1 },
    ]);
  });

  it("plain-text 'Seen' and natural-language 'how is my child doing' work on WhatsApp", async () => {
    setupGuardian();
    const { handleIntent } = await import("../../apps/app/worker/api/intents");
    deps.handle = (ctx, ir) => handleIntent(ctx, ir);
    const { reminderSweep, decideReminder } = await import("../../apps/app/worker/jobs/reminders");
    await reminderSweep(h.env, Date.now(), "schA");
    const decId = h.sql(`SELECT id FROM reminder_decisions WHERE work_item_id = 'wiW' AND rule = 'overdue_guardian'`)[0].id as string;
    await decideReminder(h.env, { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, decId, "approve", "c");

    // Parent replies plain "Seen" (works deterministically even when AI is offline)
    await run(msg("919822223333", "wamid.NL1", { type: "text", text: { body: "Seen" } }));
    expect(lastTo("919822223333").text).toMatch(/Marked as seen for Riya/);
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'guardian.seen'`)[0].n).toBe(1);

    // Parent asks "how is my child doing" via classifier -> handleIntent -> digest card
    deps.classify = async () => ({
      result: { intent: "parent_digest_request", confidence: 0.9, entities: {}, missing: [], rationale: "test" },
      alternatives: [], decision: "act", warnings: [], promptVersion: "v3", model: "test",
    });
    await run(msg("919822223333", "wamid.NL2", { type: "text", text: { body: "how is my child doing" } }));
    const dig = lastTo("919822223333");
    expect(dig.text).toMatch(/Weekly update for Riya/);
    expect(dig.buttons.flat().length).toBeLessThanOrEqual(3);
  });
});
