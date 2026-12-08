// #85: Settings -> Channels says, per channel, whether it works for this school and what to do next, without a
// token, number or chat id; the test message goes only to the admin's own linked account.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeTelegram, makeEnv, seed } from "./harness";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { channelStatus, channelTest } = await import("../../apps/app/worker/channels/status");

let h: ReturnType<typeof makeEnv>;
let webhook: object;
beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  webhook = { url: "https://x/webhooks/telegram", pending_update_count: 0 };
  fakeTelegram((m) => (m === "getWebhookInfo" ? { json: { ok: true, result: webhook } } : undefined));
});
afterEach(() => vi.unstubAllGlobals());
const by = async () => Object.fromEntries((await channelStatus(h.env, "schA", "admA")).map((c) => [c.channel, c]));

describe("channel status", () => {
  it("Telegram receiving and every class linked is connected; an unlinked class gets the /link step", async () => {
    expect((await by()).telegram).toMatchObject({ state: "connected", summary: "Receiving messages. 1 of 1 class have a linked group.", next: null, people: 3, canTest: true });
    h.sql(`INSERT INTO classes (id, school_id, grade_id, name, join_code) VALUES ('clsA2', 'schA', 'grA', '7-Z', 'JZ')`);
    expect((await by()).telegram).toMatchObject({ state: "connected", next: expect.stringMatching(/\/link/) });
  });

  it("no webhook is needs setup; a webhook error in the last hour is check link", async () => {
    webhook = { url: "" };
    expect((await by()).telegram.state).toBe("needs_setup");
    webhook = { url: "https://x", last_error_message: "Wrong response from the webhook: 500", last_error_date: Math.floor(Date.now() / 1000) - 60 };
    expect((await by()).telegram).toMatchObject({ state: "check_link", summary: expect.stringMatching(/couldn't reach Hallpass.*500/) });
  });

  it("Discord and WhatsApp say what's missing and what still works", async () => {
    let s = await by();
    expect(s.discord).toMatchObject({ state: "needs_setup", summary: "No Discord app is configured." });
    expect(s.whatsapp).toMatchObject({ state: "needs_setup", summary: "0 of 4 WhatsApp settings are configured.", capabilities: { groups: false, receipts: true } });
    Object.assign(h.env as any, { DISCORD_BOT_TOKEN: "b", DISCORD_APP_ID: "a", DISCORD_PUBLIC_KEY: "k", WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "p", WHATSAPP_APP_SECRET: "s", WHATSAPP_VERIFY_TOKEN: "v" });
    h.sql(`INSERT INTO discord_guilds (guild_id, school_id, layout, linked_by, created_at) VALUES ('G', 'schA', '{}', 'admA', 0)`);
    s = await by();
    expect(s.discord).toMatchObject({ state: "restricted", next: expect.stringMatching(/Gateway/) });
    expect(s.whatsapp).toMatchObject({ state: "restricted", summary: expect.stringMatching(/24 hours.*template/) });
    expect(JSON.stringify(s)).not.toMatch(/123:TEST|s3cret|50[123]|60[123]/);
  });
});

describe("test message", () => {
  it("goes to the admin's own linked account, at most once a minute; with no own link it is refused", async () => {
    const r = await channelTest(h.env, "schA", "admA", "telegram", "c1");
    await channelTest(h.env, "schA", "admA", "telegram", "c2");
    expect(r.to).toMatch(/^your own Telegram account \(ending \d{3}\)$/);
    expect(h.sql(`SELECT chat_id, school_id FROM outbox`)).toEqual([{ chat_id: "503", school_id: "schA" }]);
    await expect(channelTest(h.env, "schA", "admA", "whatsapp", "c3")).rejects.toThrow(/link_your_own_account_first/);
    await expect(channelTest(h.env, "schA", "admA", "sms", "c4")).rejects.toThrow(/unknown_channel/);
  });
});
