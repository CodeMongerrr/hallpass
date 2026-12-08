// Discord Gateway: identify/resume, heartbeats, store-before-seq, flag gate, and chat messages through the pipeline.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} }, WorkflowEntrypoint: class {} }));
const { DiscordGateway } = await import("../../apps/app/worker/channels/discord-gateway");
const { processInbound } = await import("../../apps/app/worker/channels/inbound");
const { deps } = await import("../../apps/app/worker/channels/deps");
import { makeEnv, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
let alarm: number | null;
let store: Map<string, unknown>;
let sent: { op: number; d: any }[];
const original = { ...deps };

function gateway() {
  const ctx = {
    storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); }, setAlarm: async (t: number) => { alarm = t; }, deleteAlarm: async () => { alarm = null; }, getAlarm: async () => alarm },
    waitUntil: () => {},
  };
  const gw = new (DiscordGateway as any)(ctx, h.env);
  gw.ws = { send: (s: string) => sent.push(JSON.parse(s)), close: vi.fn() };
  gw.connect = vi.fn(async () => { gw.ws = { send: (s: string) => sent.push(JSON.parse(s)), close: vi.fn() }; });
  return gw;
}
const msg = (id: string, o: object = {}) => ({ id, channel_id: "C7", guild_id: "GA", type: 0, content: "<@app1> stuck on Q3", mentions: [{ id: "app1" }], author: { id: "801", username: "riya" }, attachments: [], ...o });

beforeEach(() => {
  h = makeEnv(); seed(h.sql); store = new Map(); sent = []; alarm = null;
  Object.assign(h.env as any, { DISCORD_GATEWAY: "on", DISCORD_BOT_TOKEN: "bot-token", DISCORD_APP_ID: "app1", DISCORD_PUBLIC_KEY: "00" });
  h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('discord', '801', 'usrA', 'schA', 0)`);
  h.sql(`INSERT INTO discord_guilds (guild_id, school_id, layout, linked_by, created_at) VALUES ('GA', 'schA', '{}', 'admA', 0)`);
  h.sql(`INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('discord', 'C7', 'schA', 'clsA', 0, 'x', 0)`);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ type: 0 }))); // GET /channels/C7: not a thread
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

describe("protocol", () => {
  it("identifies with the intents it needs, then resumes after READY", async () => {
    const gw = gateway();
    await gw.onPayload({ op: 10, d: { heartbeat_interval: 40000 }, s: null, t: null });
    expect(sent[0]).toMatchObject({ op: 2, d: { token: "bot-token", intents: 1 | 2 | 512 | 4096 | 32768 } });
    expect(alarm).not.toBeNull();
    await gw.onPayload({ op: 0, t: "READY", s: 1, d: { session_id: "S1", resume_gateway_url: "wss://resume" } });
    await gw.onPayload({ op: 10, d: { heartbeat_interval: 40000 }, s: null, t: null });
    expect(sent[1]).toEqual({ op: 6, d: { token: "bot-token", session_id: "S1", seq: 1 } });
  });

  it("stores each message before saving its sequence; a replay after resume is one row", async () => {
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 5, d: msg("m1") });
    expect(store.get("state")).toMatchObject({ seq: 5 });
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 6, d: msg("m1") }); // replayed by a resume
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages WHERE provider_message_id = 'msg:m1'`)[0].n).toBe(1);
  });

  it("if storing fails, the sequence does not move, so the resume replays it", async () => {
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 5, d: msg("m1") });
    const prepare = h.env.DB.prepare;
    (h.env.DB as any).prepare = () => { throw new Error("D1 down"); };
    await expect(gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 6, d: msg("m2") })).rejects.toThrow("D1 down");
    (h.env.DB as any).prepare = prepare;
    expect(store.get("state")).toMatchObject({ seq: 5 });
  });

  it("heartbeats on the alarm, and a missed ack means reconnect", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, seq: 9 });
    await gw.alarm();
    expect(sent.at(-1)).toEqual({ op: 1, d: 9 });
    const old = gw.ws;
    await gw.alarm(); // no op 11 came back
    expect(old.close).toHaveBeenCalled();
    expect(gw.ws).toBeUndefined();
    await gw.alarm();
    expect(gw.connect).toHaveBeenCalled();
  });

  it("an unresumable invalid session starts over; a fatal close turns it off", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, sessionId: "S1", resumeUrl: "wss://r", seq: 3 });
    await gw.onPayload({ op: 9, d: false, s: null, t: null });
    expect(store.get("state")).toMatchObject({ sessionId: undefined, seq: null });
    await gw.onClose(4014); // disallowed intent
    expect(store.get("state")).toMatchObject({ enabled: false });
    await gw.alarm();
    expect(gw.connect).not.toHaveBeenCalled();
  });

  it("will not start unless DISCORD_GATEWAY=on", async () => {
    (h.env as any).DISCORD_GATEWAY = undefined;
    const gw = gateway();
    expect(await gw.start()).toMatchObject({ started: false });
    expect(gw.connect).not.toHaveBeenCalled();
  });

  it("ignores bots, webhooks and system messages", async () => {
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("b1", { author: { id: "9", bot: true } }) });
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 2, d: msg("w1", { webhook_id: "W" }) });
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 3, d: msg("j1", { type: 7 }) }); // member join notice
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
  });
});

describe("chat messages through the pipeline", () => {
  it("a class-channel message reaches the handler with its class, from links only", async () => {
    const seen: any[] = [];
    deps.handle = async (ctx) => { seen.push(ctx); };
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("m3") });
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    expect(seen[0].envelope).toMatchObject({ channel: "discord", schoolId: "schA", chat: { classId: "clsA" }, text: "<@app1> stuck on Q3" });
    expect(seen[0].actor).toMatchObject({ role: "student", studentId: "stuA" });
  });

  it("a student's file in the class channel is deleted there and acknowledged by DM", async () => {
    deps.handle = async () => {};
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (String(u).includes("cdn.discordapp.com") ? new Response(new TextEncoder().encode("%PDF-1.7 x")) : Response.json({ type: 0 }))));
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("m4", { content: "", attachments: [{ url: "https://cdn.discordapp.com/a/b.pdf", content_type: "application/pdf", size: 10, filename: "b.pdf" }] }) });
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    const rows = h.sql(`SELECT chat_id, payload FROM outbox`).map((r) => ({ chat: r.chat_id, p: JSON.parse(r.payload) }));
    expect(rows.find((r) => r.p.kind === "delete")).toMatchObject({ chat: "C7", p: { messageId: "m4" } });
    expect(rows.filter((r) => r.p.kind === "text").every((r) => r.chat === "dm:801")).toBe(true);
  });
});

describe("review fixes", () => {
  it("class chatter not meant for the bot is not stored or sent to the model", async () => {
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("c1", { content: "anyone done Q3?", mentions: [] }) });
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 2, d: msg("c2", { content: "yes", mentions: [], referenced_message: { author: { id: "802" } } }) });
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 3, d: msg("c3", { content: "thanks", mentions: [], referenced_message: { author: { id: "app1" } } }) });
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(1);
  });

  it("answers to channel messages go to the person's DM by default", async () => {
    deps.handle = async (ctx) => { await ctx.reply("You have 2 things due"); };
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("d1") });
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    expect(h.sql(`SELECT chat_id FROM outbox`)).toEqual([{ chat_id: "dm:801" }]);
  });

  it("an old socket closing late does not drop the live one", async () => {
    const gw = gateway();
    const listeners: Record<string, (e: any) => void> = {};
    const old = { accept() {}, send() {}, close: vi.fn(), addEventListener: (k: string, f: any) => { listeners[k] = f; } };
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (String(u).includes("/gateway/bot") ? Response.json({ url: "wss://g" }) : Object.assign(new Response(null), { webSocket: old }))));
    store.set("state", { enabled: true });
    await DiscordGateway.prototype.connect.call(gw);
    const live = { send: vi.fn(), close: vi.fn() };
    gw.ws = live; // a reconnect replaced it
    listeners.close!({ code: 4014 });
    expect(gw.ws).toBe(live);
    expect(store.get("state")).toMatchObject({ enabled: true });
  });

  it("a failed connect re-arms the alarm with backoff instead of stopping", async () => {
    const gw = gateway();
    gw.ws = undefined;
    gw.connect = vi.fn(async () => { throw new Error("429"); });
    store.set("state", { enabled: true });
    const t = Date.now();
    await gw.alarm();
    expect(alarm).toBeGreaterThan(t + 1000);
  });

  it("the cron re-arms a lost supervisor, only when enabled", async () => {
    const gw = gateway();
    await gw.ensure();
    expect(alarm).toBeNull();
    store.set("state", { enabled: true });
    await gw.ensure();
    expect(alarm).not.toBeNull();
  });

  it("the bot can delete messages in class channels", async () => {
    const { plan } = await import("../../apps/app/worker/channels/discord-guild");
    const pl = plan("G", "BOT", [{ id: "c1", name: "7-B", grade: "Grade 7" }]);
    const layout = Object.fromEntries(pl.roles.map((r) => [r.key, r.key]));
    const bot = pl.resolve(layout, pl.channels.find((c) => c.key === "chan:c1:classroom")!.o).find((o) => o.id === "BOT")!;
    expect(BigInt(bot.allow) & (1n << 13n)).not.toBe(0n);
  });
});

describe("red-team fixes", () => {
  it("messages from a server no school set up are dropped before any lookup or write", async () => {
    const f = vi.fn(async () => Response.json({ type: 0 }));
    vi.stubGlobal("fetch", f);
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 7, d: msg("u1", { guild_id: "STRANGER", channel_id: "X" }) });
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
    expect(f).not.toHaveBeenCalled();
    expect(gw.lastSeq).toBe(7); // moves on, and is saved with the next heartbeat
  });

  it("a person over the message cap is not sent to the model", async () => {
    const classify = vi.fn(original.classify);
    deps.classify = classify;
    deps.handle = async () => {};
    (h.env as any).RATE_LIMIT = { limit: async () => ({ success: false }) };
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("r1") });
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    expect(classify).not.toHaveBeenCalled();
    expect(h.sql(`SELECT action, outcome FROM audit_events`)).toEqual([{ action: "message.rate_limited", outcome: "skipped" }]);
  });

  it("a student's file outside a class channel is not deleted, and no 'I removed it' DM is sent", async () => {
    deps.handle = async () => {};
    vi.stubGlobal("fetch", vi.fn(async (u: string) => (String(u).includes("cdn.discordapp.com") ? new Response(new TextEncoder().encode("%PDF-1.7 x")) : Response.json({ type: 0 }))));
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("g1", { channel_id: "GENERAL", content: "", attachments: [{ url: "https://cdn.discordapp.com/a/b.pdf", content_type: "application/pdf", size: 10, filename: "b.pdf" }] }) });
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    expect(h.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(0);
  });
});

describe("CTO review fixes", () => {
  it("4007 and 4009 drop the dead session so the next connect identifies afresh", async () => {
    for (const code of [4007, 4009]) {
      const gw = gateway();
      store.set("state", { enabled: true, sessionId: "S1", resumeUrl: "wss://r", seq: 9 });
      await gw.onClose(code);
      expect(store.get("state")).toMatchObject({ enabled: true, sessionId: undefined, resumeUrl: undefined, seq: null });
    }
  });

  it("4004 and 4014 switch it off for good: no alarm, the code is shown in status", async () => {
    for (const code of [4004, 4014]) {
      const gw = gateway();
      store.set("state", { enabled: true, sessionId: "S1" });
      alarm = Date.now();
      await gw.onClose(code);
      expect(alarm).toBeNull();
      expect(await gw.status()).toMatchObject({ enabled: false, fatal: code, resumable: false });
    }
  });

  it("backoff grows with failed connects, survives eviction, and resets only on READY or RESUMED", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, failures: 6 });
    const t = Date.now();
    await gw.onClose(1006);
    expect(alarm! - t).toBeGreaterThan(60_000); // 2 s * 2^6 = 128 s, with jitter
    const fresh = gateway(); // a new instance (eviction) reads the count from storage
    expect(await fresh.status()).toMatchObject({ failures: 6 });
    await fresh.onPayload({ op: 0, t: "RESUMED", s: null, d: {} });
    expect(await fresh.status()).toMatchObject({ failures: 0 });
  });

  it("with no identifies left today it waits for Discord's reset and opens nothing", async () => {
    const f = vi.fn(async (u: string) => Response.json({ url: "wss://g", session_start_limit: { remaining: 0, reset_after: 3_600_000 } }));
    vi.stubGlobal("fetch", f);
    const gw = gateway();
    store.set("state", { enabled: true });
    const t = Date.now();
    await DiscordGateway.prototype.connect.call(gw);
    expect(f).toHaveBeenCalledTimes(1); // only /gateway/bot, no upgrade
    expect(alarm! - t).toBeGreaterThanOrEqual(3_600_000);
  });

  it("an event skipped after 5 failures is kept as a dead row with its school", async () => {
    const gw = gateway();
    await (gw as any).giveUp({ op: 0, t: "MESSAGE_CREATE", s: 12, d: msg("lost1") });
    expect(h.sql(`SELECT provider_message_id, status, school_id, error FROM inbound_messages`)).toEqual([
      { provider_message_id: "msg:lost1", status: "dead", school_id: "schA", error: "gateway_store_failed" }]);
  });

  it("when the flag is turned off, the next alarm closes the socket", async () => {
    const gw = gateway();
    store.set("state", { enabled: true });
    const ws = gw.ws;
    (h.env as any).DISCORD_GATEWAY = undefined;
    await gw.alarm();
    expect(ws.close).toHaveBeenCalled();
    expect(gw.ws).toBeUndefined();
  });

  it("a stranger over the message cap gets no reply at all", async () => {
    (h.env as any).RATE_LIMIT = { limit: async () => ({ success: false }) };
    const { telegramWebhook } = await import("../../apps/app/worker/channels/gateway");
    const { post, msgUpdate } = await import("./harness");
    await telegramWebhook(post(msgUpdate({ from: 4242, chat: 4242, text: "hi" })), h.env);
    await processInbound(h.env, h.inbound[0]!.body.inboundId);
    expect(h.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(0);
  });
});

describe("second review fixes", () => {
  it("an identify Discord keeps rejecting (op 9, false) backs off instead of looping every few seconds", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, failures: 5 });
    const t = Date.now();
    await gw.onPayload({ op: 9, d: false, s: null, t: null });
    expect(alarm! - t).toBeGreaterThan(30_000); // 2 s * 2^5 = 64 s with jitter, not 1-5 s
    expect(store.get("state")).toMatchObject({ sessionId: undefined });
  });

  it("the first reconnect after a good session is still immediate", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, failures: 0 });
    const t = Date.now();
    await gw.onPayload({ op: 7, d: null, s: null, t: null });
    expect(alarm! - t).toBeLessThan(1000);
  });

  it("a skipped DM is kept as a dead row under the sender's school, so it can be retried", async () => {
    const gw = gateway();
    await (gw as any).giveUp({ op: 0, t: "MESSAGE_CREATE", s: 3, d: msg("dm1", { guild_id: undefined, content: "help" }) });
    expect(h.sql(`SELECT school_id, status FROM inbound_messages WHERE provider_message_id = 'msg:dm1'`)).toEqual([{ school_id: "schA", status: "dead" }]);
  });

  it("other event types are logged, not stored as unretryable stubs", async () => {
    const gw = gateway();
    await (gw as any).giveUp({ op: 0, t: "GUILD_MEMBER_UPDATE", s: 4, d: { guild_id: "GA" } });
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
  });

  it("only stored messages save the sequence at once; other events wait for the heartbeat", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, sessionId: "S1", seq: 1 });
    await gw.onPayload({ op: 0, t: "TYPING_START", s: 2, d: {} });
    expect(store.get("state")).toMatchObject({ seq: 1 }); // not written for every event
    await gw.alarm();
    expect(store.get("state")).toMatchObject({ seq: 2 }); // the heartbeat saves it
    expect(sent.at(-1)).toEqual({ op: 1, d: 2 });
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 3, d: msg("s3") });
    expect(store.get("state")).toMatchObject({ seq: 3 }); // a stored message moves it at once
  });

  it("a message's pass through the rate limit is counted exactly once, even if its first try failed before the check", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    (h.env as any).RATE_LIMIT = { limit };
    deps.handle = async () => { throw new Error("handler down"); };
    const gw = gateway();
    await gw.onPayload({ op: 0, t: "MESSAGE_CREATE", s: 1, d: msg("rl1") });
    const id = h.inbound[0]!.body.inboundId;
    // first try: fails before the limiter (the identity read throws)
    const prepare = h.env.DB.prepare.bind(h.env.DB);
    (h.env.DB as any).prepare = (sql: string) => { if (sql.includes("FROM channel_identities ci JOIN users")) throw new Error("D1 busy"); return prepare(sql); };
    await processInbound(h.env, id).catch(() => undefined);
    (h.env.DB as any).prepare = prepare;
    expect(limit).toHaveBeenCalledTimes(0);
    await processInbound(h.env, id).catch(() => undefined); // retry: counted now, handler fails after
    await processInbound(h.env, id).catch(() => undefined); // another retry: not counted again
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it("skipping a stuck event moves the resume point forward and the heartbeat can't move it back", async () => {
    const gw = gateway();
    store.set("state", { enabled: true, sessionId: "S1", seq: 4 });
    gw.lastSeq = 4;
    await (gw as any).giveUp({ op: 0, t: "MESSAGE_CREATE", s: 9, d: msg("stuck9") });
    await (gw as any).save({ seq: 9 }); // what the chain does right after giveUp
    await gw.alarm();
    expect(store.get("state")).toMatchObject({ seq: 9 });
    expect(sent.at(-1)).toEqual({ op: 1, d: 9 });
  });
});
