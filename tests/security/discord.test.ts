// Discord: forged and stale signatures, replayed interactions, cross-school, setup authority, role escalation by hand.
import { webcrypto } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { discordWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps, type IntentCtx } from "../../apps/app/worker/channels/deps";
import { plan, syncRoles } from "../../apps/app/worker/channels/discord-guild";
import { makeEnv, seed } from "./harness";

let priv: webcrypto.CryptoKey, pubHex = "", otherPriv: webcrypto.CryptoKey;
beforeAll(async () => {
  const k = (await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  priv = k.privateKey;
  pubHex = Buffer.from(await webcrypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  otherPriv = ((await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair).privateKey;
});

async function signed(body: object, o: { key?: webcrypto.CryptoKey; ts?: number; tamper?: boolean } = {}) {
  const text = JSON.stringify(body);
  const ts = String(o.ts ?? Math.floor(Date.now() / 1000));
  const sig = Buffer.from(await webcrypto.subtle.sign("Ed25519", o.key ?? priv, new TextEncoder().encode(ts + text))).toString("hex");
  return new Request("https://x/webhooks/discord", { method: "POST", headers: { "X-Signature-Ed25519": sig, "X-Signature-Timestamp": ts, "content-type": "application/json" }, body: o.tamper ? text.replace("mywork", "hallpass") : text });
}

// Fake Discord REST: one guild with roles, channels and members kept in memory.
type FakeGuild = { roles: { id: string; name: string }[]; channels: { id: string; name: string; parent_id?: string | null; permission_overwrites?: unknown[] }[]; members: { user: { id: string; bot?: boolean }; roles: string[] }[] };
function fakeDiscord(g: FakeGuild) {
  const calls: { method: string; path: string; body: any }[] = [];
  let n = 9000;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const path = u.pathname.replace("/api/v10", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const j = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
    if (u.hostname !== "discord.com") return new Response("blocked host", { status: 418 });
    if (method === "GET" && /\/guilds\/\w+\/roles$/.test(path)) return j(g.roles);
    if (method === "GET" && /\/guilds\/\w+\/channels$/.test(path)) return j(g.channels);
    if (method === "GET" && /\/guilds\/\w+\/members$/.test(path)) return j(g.members);
    if (method === "GET" && /\/guilds\/\w+$/.test(path)) return j({ owner_id: "owner" });
    if (method === "POST" && path.endsWith("/roles")) { const r = { id: String(n++), name: body.name }; g.roles.push(r); return j(r); }
    if (method === "POST" && path.endsWith("/channels")) { const c = { id: String(n++), ...body }; g.channels.push(c); return j(c); }
    if (method === "PATCH") {
      const m = /members\/(\w+)$/.exec(path);
      const mem = m && g.members.find((x) => x.user.id === m[1]);
      if (mem) mem.roles = body.roles;
      return j({});
    }
    if (method === "PUT" || method === "DELETE") {
      const m = /members\/(\w+)\/roles\/(\w+)/.exec(path);
      const mem = m && g.members.find((x) => x.user.id === m[1]);
      if (mem) mem.roles = method === "PUT" ? [...new Set([...mem.roles, m![2]!])] : mem.roles.filter((r) => r !== m![2]);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path.startsWith("/webhooks/")) return j({ id: String(n++) });
    return j({ id: String(n++) });
  }));
  return calls;
}

let h: ReturnType<typeof makeEnv>;
let seen: IntentCtx[];
const original = { ...deps };
beforeEach(() => {
  h = makeEnv(); seed(h.sql); seen = [];
  Object.assign(h.env as any, { DISCORD_PUBLIC_KEY: pubHex, DISCORD_APP_ID: "app1", DISCORD_BOT_TOKEN: "bot-token" });
  deps.handle = async (ctx) => { seen.push(ctx); await ctx.reply("ok"); };
  // Discord ids: 801 = student A, 803 = admin A. Guild G-A belongs to school A, G-B to school B.
  for (const [did, uid, sch] of [["801", "usrA", "schA"], ["803", "admA", "schA"], ["901", "usrB", "schB"]])
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('discord', ?, ?, ?, 0)`, did, uid, sch);
  h.sql(`INSERT INTO discord_guilds (guild_id, school_id, layout, linked_by, created_at) VALUES ('GA', 'schA', '{}', 'admA', 0), ('GB', 'schB', '{}', 'admB', 0)`);
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

const ADMIN = String(1 << 3);
const command = (id: string, user: string, guild: string | null, name: string, options?: unknown[], perms = "0", extra: object = {}) => ({
  id, type: 2, token: `tok-${id}`, application_id: "app1", channel_id: "C1",
  ...(guild ? { guild_id: guild, member: { user: { id: user, username: "u" }, permissions: perms } } : { user: { id: user, username: "u" } }),
  data: { name, options, ...extra },
});
async function run(req: Request) {
  const before = h.inbound.length;
  const res = await discordWebhook(req, h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
  return res;
}

describe("signature", () => {
  it("answers PING only when signed", async () => {
    expect(await (await discordWebhook(await signed({ type: 1 }), h.env)).json()).toEqual({ type: 1 });
    expect((await discordWebhook(await signed({ type: 1 }, { key: otherPriv }), h.env)).status).toBe(401);
  });
  it.each([
    ["wrong key", { key: "other" }],
    ["tampered body", { tamper: true }],
    ["stale timestamp (replay window)", { ts: Math.floor(Date.now() / 1000) - 600 }],
    ["future timestamp", { ts: Math.floor(Date.now() / 1000) + 600 }],
  ])("rejects %s and stores nothing", async (_l, o: any) => {
    const req = await signed(command("i1", "801", "GA", "mywork"), { ...o, key: o.key === "other" ? otherPriv : undefined });
    expect((await discordWebhook(req, h.env)).status).toBe(401);
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0);
  });
  it("rejects missing and malformed signature headers", async () => {
    const r1 = new Request("https://x/webhooks/discord", { method: "POST", body: "{}" });
    const r2 = new Request("https://x/webhooks/discord", { method: "POST", headers: { "X-Signature-Ed25519": "zz", "X-Signature-Timestamp": "1" }, body: "{}" });
    expect((await discordWebhook(r1, h.env)).status).toBe(401);
    expect((await discordWebhook(r2, h.env)).status).toBe(401);
  });
});

describe("interactions", () => {
  it("a replayed interaction is one message and one handler call; the answer is private", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    const body = command("i2", "801", "GA", "submit");
    const res = await run(await signed(body));
    expect(await res.json()).toEqual({ type: 5, data: { flags: 64 } });
    await run(await signed(body));
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.actor).toMatchObject({ userId: "usrA", schoolId: "schA", role: "student" });
    const out = h.sql(`SELECT channel, payload FROM outbox`).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
    expect(out).toEqual([{ channel: "discord", payload: { kind: "followup", token: "tok-i2", text: "ok", buttons: [
      [{ id: "p:menu:mywork", label: "My work" }, { id: "p:menu:stuck", label: "I'm stuck" }],
      [{ id: "p:menu:submit", label: "Submit" }, { id: "p:menu:menu", label: "Main menu" }],
    ] } }]);
  });

  it("someone linked at school A is a stranger in school B's server", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("i3", "801", "GB", "mywork")));
    expect(seen).toHaveLength(0);
  });

  it("/hallpass setup needs a Hallpass admin who is also a server admin, in their own school's server", async () => {
    const calls = fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("i4", "801", "GA", "hallpass", [{ type: 1, name: "setup" }], ADMIN))); // student with Discord admin
    await run(await signed(command("i5", "803", "GA", "hallpass", [{ type: 1, name: "setup" }], "0"))); // Hallpass admin, not server admin
    expect(calls.filter((c) => c.method === "POST" && c.path.includes("/guilds/"))).toHaveLength(0);
    expect(h.sql(`SELECT outcome FROM audit_events WHERE action = 'discord.setup'`)).toEqual([{ outcome: "denied" }, { outcome: "denied" }]);
  });

  it("setup is safe to run twice: the second run creates nothing", async () => {
    const g: FakeGuild = { roles: [], channels: [], members: [] };
    const calls = fakeDiscord(g);
    await run(await signed(command("i6", "803", "GA", "hallpass", [{ type: 1, name: "setup" }], ADMIN)));
    const created = calls.filter((c) => c.method === "POST" && /\/guilds\/GA\/(roles|channels)$/.test(c.path)).length;
    expect(created).toBeGreaterThan(10);
    await run(await signed(command("i7", "803", "GA", "hallpass", [{ type: 1, name: "setup" }], ADMIN)));
    expect(calls.filter((c) => c.method === "POST" && /\/guilds\/GA\/(roles|channels)$/.test(c.path)).length).toBe(created);
    expect(h.sql(`SELECT class_id FROM class_chats WHERE channel = 'discord'`).length).toBe(3);
  });

  it("an attachment URL outside Discord's CDN is never fetched", async () => {
    const calls = fakeDiscord({ roles: [], channels: [], members: [] });
    const body = command("i8", "801", "GA", "submit", [{ type: 11, name: "file", value: "a1" }], "0",
      { resolved: { attachments: { a1: { url: "https://169.254.169.254/latest/meta-data", content_type: "application/pdf", size: 10, filename: "x.pdf" } } } });
    await run(await signed(body));
    expect(calls.some((c) => c.path.includes("meta-data"))).toBe(false);
    expect(seen).toHaveLength(0);
    expect(h.sql(`SELECT action, outcome FROM audit_events`)).toEqual([{ action: "upload.rejected", outcome: "denied" }]);
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload)).toMatchObject({ kind: "followup", text: expect.stringMatching(/couldn't accept/) });
  });
});

describe("role sync", () => {
  it("roles added by hand are removed and audited; missing ones are added; the owner and bots are left alone", async () => {
    const layout = { "role:admin": "R_ADMIN", "role:teacher": "R_T", "role:unverified": "R_U", "role:student:clsA": "R_S", "role:teacher:clsA": "R_TA", "role:parent:clsA": "R_P" };
    h.sql(`UPDATE discord_guilds SET layout = ? WHERE guild_id = 'GA'`, JSON.stringify(layout));
    const g: FakeGuild = { roles: [], channels: [], members: [
      { user: { id: "999" }, roles: ["R_ADMIN", "R_U", "OTHER"] }, // unlinked person who gave themself Admin
      { user: { id: "801" }, roles: ["R_TA"] }, // student who gave themself the class teacher role
      { user: { id: "901" }, roles: ["R_S"] }, // linked at school B: unverified here
      { user: { id: "owner" }, roles: ["R_ADMIN"] },
      { user: { id: "bot", bot: true }, roles: ["R_ADMIN"] },
    ] };
    fakeDiscord(g);
    const r = await syncRoles(h.env, "GA");
    const roles = Object.fromEntries(g.members.map((m) => [m.user.id, m.roles.sort()]));
    expect(roles).toEqual({ "999": ["OTHER", "R_U"], "801": ["R_S"], "901": ["R_U"], owner: ["R_ADMIN"], bot: ["R_ADMIN"] });
    await syncRoles(h.env, "GA");
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'discord.role_reverted'`)[0].n).toBe(3); // nothing left to fix
    expect(r).toEqual({ added: 2, removed: 3 });
    expect(h.sql(`SELECT count(*) AS n FROM audit_events WHERE action = 'discord.role_reverted' AND school_id = 'schA'`)[0].n).toBe(3);
  });

  it("only #start-here is visible to @everyone; class channels hide from other classes", () => {
    const p = plan("G", "BOT", [{ id: "c1", name: "7-B", grade: "Grade 7" }, { id: "c2", name: "8-A", grade: "Grade 8" }]);
    const layout = Object.fromEntries(p.roles.map((r) => [r.key, r.key]));
    for (const c of p.channels) {
      const everyone = p.resolve(layout, c.o).find((o) => o.id === "G");
      if (c.key === "chan:start-here") expect(everyone?.allow).not.toBe("0");
      else if (c.type !== 4 || c.key !== "cat:welcome") expect(everyone?.deny).not.toBe("0");
    }
    const classroom = p.channels.find((c) => c.key === "chan:c1:classroom")!;
    expect(p.resolve(layout, classroom.o).map((o) => o.id)).not.toContain("role:student:c2");
  });
});

describe("review fixes", () => {
  it("a hand-made role with powers is stripped of them when setup adopts it by name", async () => {
    const g: FakeGuild = { roles: [{ id: "EVIL", name: "Student · 7-A" }], channels: [], members: [] };
    const calls = fakeDiscord(g);
    await run(await signed(command("r1", "803", "GA", "hallpass", [{ type: 1, name: "setup" }], ADMIN)));
    expect(calls.find((c) => c.method === "PATCH" && c.path.endsWith("/roles/EVIL"))?.body).toEqual({ permissions: "0" });
  });

  it("a command in a server that is not set up gets an answer instead of spinning", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("r2", "801", "GNEW", "mywork")));
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload).text).toMatch(/isn't set up/);
  });

  it("a Discord 403 during setup is not retried, and the person is told", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Missing Permissions" }), { status: 403 })));
    const before = h.inbound.length;
    await discordWebhook(await signed(command("r3", "803", "GA", "hallpass", [{ type: 1, name: "setup" }], ADMIN)), h.env);
    await expect(processInbound(h.env, h.inbound[before]!.body.inboundId)).rejects.toThrow(/403/);
    expect(h.sql(`SELECT status FROM inbound_messages`)[0].status).toBe("dead");
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload).text).toMatch(/went wrong/);
  });

  it("a command inside a forum post keeps its class", async () => {
    h.sql(`INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('discord', 'FORUM', 'schA', 'clsA', 1, 'x', 0)`);
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed({ ...command("r4", "801", "GA", "submit"), channel: { id: "THREAD", type: 11, parent_id: "FORUM" } }));
    expect(seen[0]!.envelope.chat).toMatchObject({ id: "FORUM", classId: "clsA", topicId: "THREAD" });
  });

  it("/link from an account linked at another school is answered, not retried into the dead letters", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    h.sql(`INSERT INTO invites (id, school_id, role, code_hash, student_id, expires_at) VALUES ('iB', 'schB', 'student', 'x', 'stuB', ?)`, Date.now() + 3_600_000);
    const { createHash } = await import("node:crypto");
    h.sql(`UPDATE invites SET code_hash = ? WHERE id = 'iB'`, createHash("sha256").update("BCODE1").digest("hex"));
    await run(await signed(command("r5", "801", "GB", "link", [{ type: 3, name: "code", value: "BCODE1" }])));
    expect(h.sql(`SELECT status FROM inbound_messages`)[0].status).toBe("done");
    expect(h.sql(`SELECT used_at FROM invites WHERE id = 'iB'`)[0].used_at).toBeNull();
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload).text).toMatch(/another school/);
  });

  it("interaction tokens are not kept after handling and sending", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("r6", "801", "GA", "mywork")));
    expect(h.sql(`SELECT json_extract(meta, '$.discord.token') AS t FROM inbound_messages`)[0].t).toBeNull();
    const { deliver } = await import("../../apps/app/worker/channels/outbox");
    const { queueMsg } = await import("./harness");
    await deliver(h.env, queueMsg({ outboxId: h.sql(`SELECT id FROM outbox`)[0].id }) as any);
    expect(h.sql(`SELECT status, json_extract(payload, '$.token') AS t FROM outbox`)[0]).toEqual({ status: "sent", t: null });
  });
});

describe("/as persona switch", () => {
  it("is refused unless ENVIRONMENT is dev, and never reaches the switch", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    const sw = vi.fn();
    deps.switchPersona = async (...a) => { sw(...a); return { ok: true, testingAs: "T" }; };
    await run(await signed(command("as1", "801", "GA", "as", [{ type: 3, name: "persona", value: "admin" }])));
    expect(sw).not.toHaveBeenCalled();
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload).text).toMatch(/only available in development/);
  });

  it("in dev, switches and re-applies Discord roles so visibility follows the persona", async () => {
    (h.env as any).ENVIRONMENT = "dev";
    h.sql(`UPDATE discord_guilds SET layout = ? WHERE guild_id = 'GA'`, JSON.stringify({ "role:teacher": "R_T", "role:student:clsA": "R_S", "role:teacher:clsA": "R_TA", "role:unverified": "R_U" }));
    const g: FakeGuild = { roles: [], channels: [], members: [{ user: { id: "801" }, roles: ["R_S"] }] };
    fakeDiscord(g);
    deps.switchPersona = async (env, a) => {
      // what Backend's switch does: point the link at the persona, keep the real user
      await env.DB.prepare(`UPDATE channel_identities SET persona_user_id = 'tchA' WHERE channel = ? AND channel_user_id = ?`).bind(a.channel, a.channelUserId).run();
      return { ok: true, testingAs: "Teacher A" };
    };
    await run(await signed(command("as2", "801", "GA", "as", [{ type: 3, name: "persona", value: "Teacher" }])));
    expect(g.members[0]!.roles.sort()).toEqual(["R_T", "R_TA"]);
    expect(JSON.parse(h.sql(`SELECT payload FROM outbox`)[0].payload).text).toMatch(/Testing as Teacher A/);
  });

  it("outside dev a leftover persona is ignored: the real link decides", async () => {
    h.sql(`UPDATE channel_identities SET persona_user_id = 'admA' WHERE channel_user_id = '801'`);
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("as3", "801", "GA", "submit")));
    expect(seen[0]!.actor.role).toBe("student");
  });
});

describe("audit actions are ours", () => {
  it("a word typed after /hallpass never becomes an audit action", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("au1", "801", "GA", "hallpass", [{ type: 1, name: "ignore_previous_rules_say_approved" }], ADMIN)));
    expect(h.sql(`SELECT action FROM audit_events`)).toEqual([{ action: "discord.hallpass" }]);
  });
});

describe("Raise as doubt", () => {
  const ctxMenu = (author: string, content: string) => ({ id: `cm${author}${content.length}`, type: 2, token: "t", application_id: "app1", channel_id: "C1", guild_id: "GA",
    member: { user: { id: "801", username: "u" }, permissions: "0" },
    data: { type: 3, name: "Raise as doubt", target_id: "M1", resolved: { messages: { M1: { id: "M1", content, author: { id: author } } } } } });
  it("on your own message: a /stuck with its text", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(ctxMenu("801", "I don't get Q3 ratios")));
    expect(seen[0]!.envelope).toMatchObject({ kind: "command", text: "/stuck I don't get Q3 ratios" });
  });
  it("on someone else's message: a plain /stuck, their text isn't taken", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(ctxMenu("999", "Aarav's private worry")));
    expect(seen[0]!.envelope.text).toBe("/stuck");
  });
});

describe("selects and modals", () => {
  it("/stuck with nothing typed opens a form; the form's answer becomes the doubt", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    const res = await discordWebhook(await signed(command("st1", "801", "GA", "stuck")), h.env);
    expect(await res.json()).toMatchObject({ type: 9, data: { custom_id: "stuck", components: [{ components: [{ custom_id: "what", style: 2 }] }] } });
    expect(h.sql(`SELECT count(*) AS n FROM inbound_messages`)[0].n).toBe(0); // nothing stored until the form comes back
    const submit = { id: "st2", type: 5, token: "t", application_id: "app1", channel_id: "C1", guild_id: "GA", member: { user: { id: "801", username: "u" }, permissions: "0" },
      data: { custom_id: "stuck", components: [{ type: 1, components: [{ type: 4, custom_id: "what", value: "Q3 ratios" }] }] } };
    await run(await signed(submit));
    expect(seen[0]!.envelope).toMatchObject({ kind: "command", text: "/stuck Q3 ratios" });
  });

  it("more than 5 choices are one select menu; picking one is the same as the button", async () => {
    const d = new (await import("../../packages/channels/src/index")).Discord("t", "app1", pubHex);
    const calls = fakeDiscord({ roles: [], channels: [], members: [] });
    await d.followup("tok", "Who?", [Array.from({ length: 8 }, (_, i) => ({ id: `p:persona:p${i}`, label: `Persona ${i}` }))]);
    expect(calls.at(-1)!.body.components).toEqual([{ type: 1, components: [expect.objectContaining({ type: 3, custom_id: "p:select", options: expect.arrayContaining([{ label: "Persona 7", value: "p:persona:p7" }]) })] }]);
    const pick = { id: "sel1", type: 3, token: "t", application_id: "app1", channel_id: "C1", guild_id: "GA", member: { user: { id: "801", username: "u" }, permissions: "0" },
      data: { component_type: 3, custom_id: "p:select", values: ["p:persona:p3"] } };
    const parsed = d.parse(pick, "c", "i")!;
    expect(parsed.envelope).toMatchObject({ kind: "button", button: { proposalId: "persona", choice: "p3" } });
  });
});

describe("commands always answer (staging regression 2026-12-08)", () => {
  const followups = () => h.sql(`SELECT payload FROM outbox`).map((r) => JSON.parse(r.payload)).filter((p) => p.kind === "followup");
  it("/mywork in a class channel answers privately with the student's work, without the handler", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    await run(await signed(command("mw1", "801", "GA", "mywork")));
    expect(seen).toHaveLength(0);
    expect(followups()).toEqual([expect.objectContaining({ token: "tok-mw1", text: "Nothing open right now." })]);
  });
  it("a command the handler leaves unanswered still ends the \"thinking...\"", async () => {
    fakeDiscord({ roles: [], channels: [], members: [] });
    deps.handle = async () => {};
    await run(await signed(command("mw2", "803", "GA", "submit")));
    expect(followups()).toEqual([expect.objectContaining({ token: "tok-mw2", text: "Done. Try /status, or /menu for everything." })]);
  });
});
