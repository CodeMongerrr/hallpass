// Settings -> Channels (#85): which chat channels work for this school, what each can and can't do, and the next
// step. Read from configuration (set or not, never values), the school's links and the provider's own report
// (Telegram's webhook info). No token, phone number or chat id leaves this file. The test send goes only to the
// admin's own linked account on that channel.
import { ValidationError } from "@hallpass/core";
import { gatewayOn } from "./discord-gateway";
import { enqueue, tg } from "./outbox";
import { actsAs } from "./persona";

export type ChannelState = "connected" | "needs_setup" | "check_link" | "restricted";
export type ChannelStatus = {
  channel: "telegram" | "discord" | "whatsapp"; label: string; state: ChannelState; summary: string; next: string | null;
  people: number; // linked accounts at this school
  capabilities: { groups: boolean; buttons: boolean; receipts: boolean; files: boolean; note: string };
  canTest: boolean; // the admin has their own linked account here
};

const count = async (env: Env, sql: string, ...p: unknown[]) => (await env.DB.prepare(sql).bind(...p).first<{ n: number }>())?.n ?? 0;

export async function channelStatus(env: Env, schoolId: string, adminId: string): Promise<ChannelStatus[]> {
  const people = async (ch: string) => count(env, `SELECT count(*) AS n FROM channel_identities WHERE channel = ? AND school_id = ?`, ch, schoolId);
  const mine = async (ch: string) => (await count(env, `SELECT count(*) AS n FROM channel_identities ci WHERE channel = ? AND school_id = ? AND ${actsAs(env)} = ?`, ch, schoolId, adminId)) > 0;
  const classes = await count(env, `SELECT count(*) AS n FROM classes WHERE school_id = ?`, schoolId);

  // Telegram: the primary channel. The webhook report says whether updates are arriving.
  const tgGroups = await count(env, `SELECT count(DISTINCT class_id) AS n FROM class_chats WHERE channel = 'telegram' AND school_id = ?`, schoolId);
  let tgState: ChannelState = "connected", tgSummary = "", tgNext: string | null = null;
  if (!env.TELEGRAM_BOT_TOKEN) { tgState = "needs_setup"; tgSummary = "No bot is configured."; tgNext = "Support adds the bot token and runs the Telegram setup script."; }
  else {
    const info = await tg(env).call<{ url?: string; pending_update_count?: number; last_error_message?: string; last_error_date?: number }>("getWebhookInfo").catch(() => null);
    const recentError = info?.last_error_date && Date.now() / 1000 - info.last_error_date < 3600 ? info.last_error_message : undefined;
    if (!info) { tgState = "check_link"; tgSummary = "Telegram didn't answer just now."; tgNext = "Check again in a minute. Messages already sent are kept and retried."; }
    else if (!info.url) { tgState = "needs_setup"; tgSummary = "The bot isn't receiving messages (no webhook)."; tgNext = "Support runs the Telegram setup script for this environment."; }
    else if (recentError) { tgState = "check_link"; tgSummary = `Telegram couldn't reach Hallpass in the last hour: ${recentError}.`; tgNext = "Telegram keeps the messages and retries; check Operations for anything waiting."; }
    else tgSummary = `Receiving messages. ${tgGroups} of ${classes} class${classes === 1 ? "" : "es"} have a linked group.`;
    if (tgState === "connected" && tgGroups < classes) tgNext = "In each class's group, a teacher who is a group admin sends /link with the class join code.";
  }

  // Discord: one server per school, set up by /hallpass setup.
  const guild = await count(env, `SELECT count(*) AS n FROM discord_guilds WHERE school_id = ?`, schoolId);
  const dcConfigured = !!(env.DISCORD_BOT_TOKEN && env.DISCORD_APP_ID && env.DISCORD_PUBLIC_KEY);
  const dc: Pick<ChannelStatus, "state" | "summary" | "next"> = !dcConfigured ? { state: "needs_setup", summary: "No Discord app is configured.", next: "Support adds the Discord app credentials." }
    : !guild ? { state: "needs_setup", summary: "No Discord server is set up for this school.", next: "An admin runs /hallpass setup in the school's server." }
    : !gatewayOn(env) ? { state: "restricted", summary: "Commands and buttons work. Plain messages to the bot aren't read.", next: "Support turns on the Discord Gateway for chat messages." }
    : { state: "connected", summary: "Commands, buttons and messages to the bot work.", next: null };

  // WhatsApp: one-to-one only. Outside 24 h of the person's last message, Meta allows only approved templates.
  const waSet = ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"].filter((k) => (env as unknown as Record<string, unknown>)[k]);
  const wa: Pick<ChannelStatus, "state" | "summary" | "next"> = waSet.length < 4
    ? { state: "needs_setup", summary: `${waSet.length} of 4 WhatsApp settings are configured.`, next: "Support adds the WhatsApp test-number settings (docs/CHANNELS.md)." }
    : !env.WHATSAPP_TEMPLATE ? { state: "restricted", summary: "Replies work within 24 hours of the person's last message. Later messages need an approved template, and none is set up.", next: "Support adds the approved template name (WHATSAPP_TEMPLATE). Until then, people who prefer WhatsApp get later messages only after they write first." }
    : { state: "connected", summary: "Replies work at any time: after 24 hours they go out in the school's approved template, without buttons.", next: null };

  return [
    { channel: "telegram", label: "Telegram class groups and private chats", state: tgState, summary: tgSummary, next: tgNext, people: await people("telegram"), canTest: await mine("telegram"),
      capabilities: { groups: true, buttons: true, receipts: false, files: true, note: "Telegram doesn't report delivery or reads: \"accepted\" is the most Hallpass can know." } },
    { channel: "discord", label: "Discord school server", ...dc, people: await people("discord"), canTest: await mine("discord"),
      capabilities: { groups: true, buttons: true, receipts: false, files: true, note: "Answers to commands are private and expire after 15 minutes. No delivery reports." } },
    { channel: "whatsapp", label: "WhatsApp private messages", ...wa, people: await people("whatsapp"), canTest: await mine("whatsapp"),
      capabilities: { groups: false, buttons: true, receipts: true, files: true, note: "Meta reports delivered and read. No class groups: the test number is one-to-one only." } },
  ];
}

// A labelled test message to the admin's own account on that channel. Once a minute at most (fixed key).
export async function channelTest(env: Env, schoolId: string, adminId: string, channel: string, correlationId: string) {
  if (!["telegram", "discord", "whatsapp"].includes(channel)) throw new ValidationError("unknown_channel");
  const me = await env.DB.prepare(`SELECT channel_user_id AS id FROM channel_identities ci WHERE channel = ? AND school_id = ? AND ${actsAs(env)} = ?`).bind(channel, schoolId, adminId).first<{ id: string }>();
  if (!me) throw new ValidationError("link_your_own_account_first");
  const minute = Math.floor(Date.now() / 60_000);
  await enqueue(env, { idemKey: `chtest:${channel}:${adminId}:${minute}`, schoolId, correlationId, channel, chatId: channel === "discord" ? `dm:${me.id}` : me.id,
    payload: { kind: "text", text: "Hallpass test message from Settings → Channels. If you can read this, delivery to you works." } });
  return { queued: true, to: `your own ${channel === "whatsapp" ? "WhatsApp" : channel === "discord" ? "Discord" : "Telegram"} account (ending ${me.id.slice(-3)})` };
}
