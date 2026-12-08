// /as works the same on every chat app: a persona menu, buttons that switch, and "Testing as" on every reply.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramWebhook, whatsappWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps } from "../../apps/app/worker/channels/deps";
import { PERSONAS } from "../../apps/app/worker/api/repo";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
const original = { ...deps };
const outbox = () => h.sql(`SELECT channel, payload FROM outbox ORDER BY created_at`).map((r) => ({ channel: r.channel, ...JSON.parse(r.payload) }));
async function deliver(req: Request, viaWa = false) {
  const before = h.inbound.length;
  await (viaWa ? whatsappWebhook(req, h.env) : telegramWebhook(req, h.env));
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}
const waPost = (from: string, id: string, m: object) => {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "W", changes: [{ field: "messages", value: { metadata: { phone_number_id: "PN" }, contacts: [{ profile: { name: "T" }, wa_id: from }], messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), ...m }] } }] }] });
  return new Request("https://x/webhooks/whatsapp", { method: "POST", headers: { "X-Hub-Signature-256": "sha256=" + createHmac("sha256", "sec").update(body).digest("hex") }, body });
};

beforeEach(() => {
  h = makeEnv(); seed(h.sql); fakeTelegram();
  Object.assign(h.env as any, { ENVIRONMENT: "staging", WHATSAPP_PHONE_NUMBER_ID: "PN", WHATSAPP_APP_SECRET: "sec", WHATSAPP_TOKEN: "t" });
  h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('whatsapp', '919800000002', 'tchA', 'schA', 0)`);
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

describe("/as menu", () => {
  const keys = Object.keys(PERSONAS).slice(0, 10);
  it("Telegram: /as alone lists every persona as buttons", async () => {
    await deliver(post(msgUpdate({ from: 502, chat: 502, text: "/as" })));
    const out = outbox()[0];
    expect(out.text).toMatch(/Who do you want to test as/);
    expect(out.buttons.flat().map((b: { id: string }) => b.id)).toEqual(keys.map((k) => `p:persona:${k}`));
  });
  it("WhatsApp: /as alone gives the same list (sent as a list message)", async () => {
    await deliver(waPost("919800000002", "wamid.as1", { type: "text", text: { body: "/as" } }), true);
    const out = outbox()[0];
    expect(out.channel).toBe("whatsapp");
    expect(out.buttons.flat()).toHaveLength(keys.length);
  });
  it("is refused outside dev and staging", async () => {
    (h.env as any).ENVIRONMENT = "production";
    await deliver(post(msgUpdate({ from: 502, chat: 502, text: "/as" })));
    expect(outbox()[0].text).toMatch(/only available in development and staging/);
  });
});

describe("switching", () => {
  it("a persona button switches, the same as typing /as <name>", async () => {
    const sw = vi.fn(async () => ({ ok: true as const, testingAs: "Student Riya (7-B)" }));
    deps.switchPersona = sw;
    const key = Object.keys(PERSONAS)[0]!;
    await deliver(post({ update_id: 5001, callback_query: { id: "q1", from: { id: 502, is_bot: false, first_name: "T" }, data: `p:persona:${key}`, message: { message_id: 1, chat: { id: 502, type: "private" } } } }));
    expect(sw).toHaveBeenCalledWith(h.env, expect.objectContaining({ channel: "telegram", channelUserId: "502", persona: key }));
    expect(outbox().at(-1).text).toBe("Testing as Student Riya (7-B). Send /as me to switch back.");
  });

  it("while switched, every reply starts with 'Testing as'; outside staging it doesn't", async () => {
    const [, p] = Object.entries(PERSONAS)[0]!;
    h.sql(`INSERT OR IGNORE INTO users (id, school_id, role, name, locale, created_at) VALUES (?, 'schA', 'student', 'P', 'en', 0)`, p.userId);
    h.sql(`UPDATE channel_identities SET persona_user_id = ? WHERE channel_user_id = '502'`, p.userId);
    deps.handle = async (ctx) => { await ctx.reply("You have 2 things due"); };
    await deliver(post(msgUpdate({ from: 502, chat: 502, text: "what's due" })));
    expect(outbox().at(-1).text).toBe(`Testing as ${p.label}\nYou have 2 things due`);
    (h.env as any).ENVIRONMENT = "production";
    await deliver(post(msgUpdate({ from: 502, chat: 502, text: "what's due again" })));
    expect(outbox().at(-1).text).toBe("You have 2 things due");
  });
});
