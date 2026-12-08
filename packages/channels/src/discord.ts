// Discord adapter: HTTP interactions in (Ed25519-verified), REST out. Raw fetch, like Telegram.
import type { Envelope } from "@hallpass/core";
import type { Inbound, MediaRef, OutMessage } from "./index";
import { ProviderError } from "./telegram";

/* eslint-disable @typescript-eslint/no-explicit-any */
const API = "https://discord.com/api/v10";
export const DISCORD_MAX_SKEW_S = 300; // interactions older than this are replays
export const PERM = { ADMINISTRATOR: 1n << 3n, MANAGE_MESSAGES: 1n << 13n, VIEW_CHANNEL: 1n << 10n, SEND_MESSAGES: 1n << 11n, SEND_MESSAGES_IN_THREADS: 1n << 38n, CONNECT: 1n << 20n, READ_MESSAGE_HISTORY: 1n << 16n, CREATE_PUBLIC_THREADS: 1n << 35n };
export const IX = { PING: 1, COMMAND: 2, COMPONENT: 3, AUTOCOMPLETE: 4, MODAL: 5 } as const;
export const STUCK_MODAL = "stuck";
// The answer to "/stuck" with nothing typed: a small form instead of a free-text option to remember.
export const stuckModal = () => ({ type: 9, data: { custom_id: STUCK_MODAL, title: "Tell your teacher", components: [{ type: 1, components: [
  { type: 4, custom_id: "what", label: "What are you stuck on?", style: 2, required: true, max_length: 1000, placeholder: "e.g. Q3 of the ratios worksheet" },
] }] } });
const EPHEMERAL = 64;

// token: interaction token (slash commands, buttons); absent for chat messages read from the Gateway.
export type DiscordMeta = { guildId?: string; permissions?: string; token?: string; isAdmin: boolean; messageId?: string };

const hex = (s: string) => {
  if (!/^(?:[0-9a-f]{2})+$/i.test(s)) return null;
  return new Uint8Array(s.match(/../g)!.map((h) => parseInt(h, 16)));
};

// Discord signs timestamp + raw body with the app's Ed25519 key.
export async function verifyDiscord(publicKeyHex: string, signatureHex: string | null, timestamp: string | null, body: string, now = Date.now()): Promise<boolean> {
  const key = hex(publicKeyHex ?? ""), sig = hex(signatureHex ?? "");
  if (!key || key.length !== 32 || !sig || sig.length !== 64 || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > DISCORD_MAX_SKEW_S) return false;
  const k = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", k, sig, new TextEncoder().encode(timestamp + body));
}

// "/link code:K7Q2PX" -> "/link K7Q2PX"; subcommands kept: "/hallpass setup"
function commandText(data: any): { text: string; attachment?: any } {
  const parts = [`/${data.name}`];
  let attachment: any;
  const walk = (opts: any[] = []) => {
    for (const o of opts) {
      if (o.type === 1 || o.type === 2) { parts.push(o.name); walk(o.options); }
      else if (o.type === 11) attachment = data.resolved?.attachments?.[o.value];
      else parts.push(String(o.value));
    }
  };
  walk(data.options);
  return { text: parts.join(" ").slice(0, 8000), attachment };
}

export class Discord {
  constructor(private token: string, private appId: string, private publicKey: string, private fetcher: typeof fetch = (...a) => fetch(...a)) {}

  async verify(req: Request, body: string) {
    return verifyDiscord(this.publicKey, req.headers.get("X-Signature-Ed25519"), req.headers.get("X-Signature-Timestamp"), body);
  }

  async call<T = any>(method: string, path: string, body?: unknown, auth = true, retried = false): Promise<T> {
    const res = await this.fetcher(`${API}${path}`, {
      method, signal: AbortSignal.timeout(10_000),
      headers: { ...(auth ? { authorization: `Bot ${this.token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), "x-audit-log-reason": "hallpass" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).catch((err) => { throw new ProviderError(`${method} ${path.split("/")[1]}`, 599, `network: ${(err as Error)?.name ?? "error"}`); });
    if (res.status === 204) return undefined as T;
    const j = (await res.json().catch(() => ({}))) as any;
    // Short rate-limit waits are taken here once (role sync makes many calls); long ones go back to the queue.
    if (res.status === 429 && !retried && Number(j.retry_after) <= 5) {
      await new Promise((r) => setTimeout(r, Math.ceil(Number(j.retry_after) * 1000)));
      return this.call<T>(method, path, body, auth, true);
    }
    if (!res.ok) throw new ProviderError(`${method} ${path.split("/")[1]}`, res.status, String(j.message ?? "error").slice(0, 200), j.retry_after ? Math.ceil(j.retry_after) : undefined);
    return j as T;
  }

  parse(ix: unknown, correlationId: string, id: string): (Inbound & { discord: DiscordMeta }) | null {
    const i = ix as any;
    if (!i || typeof i.id !== "string" || ![IX.COMMAND, IX.COMPONENT, IX.MODAL].includes(i.type)) return null;
    const user = i.member?.user ?? i.user;
    if (!user?.id || user.bot) return null;
    const perms = i.member?.permissions as string | undefined;
    const discord: DiscordMeta = { guildId: i.guild_id, permissions: perms, token: i.token, isAdmin: perms ? (BigInt(perms) & PERM.ADMINISTRATOR) !== 0n : false };
    const base = {
      id, correlationId, channel: "discord" as const, providerMessageId: `ix:${i.id}`, receivedAt: new Date().toISOString(),
      from: { channelUserId: String(user.id), displayName: (i.member?.nick ?? user.global_name ?? user.username) as string | undefined },
      // In a thread (a forum post), the class is the parent channel's; the thread is the topic.
      chat: [11, 12].includes(i.channel?.type) && i.channel?.parent_id
        ? { id: String(i.channel.parent_id), type: "group" as const, topicId: String(i.channel.id) }
        : { id: String(i.channel_id ?? i.channel?.id ?? user.id), type: (i.guild_id ? "group" : "private") as "group" | "private" },
    };
    if (i.type === IX.COMMAND && i.data?.type === 3) {
      // Message context menu "Raise as doubt": a doubt with that message's text, only when it is the person's own
      // message (anyone else's text is not theirs to raise; then it is a plain /stuck).
      const target = i.data.resolved?.messages?.[i.data.target_id];
      const own = target?.author?.id === user.id && target?.content;
      return { envelope: { ...base, kind: "command", text: `/stuck${own ? ` ${String(target.content).slice(0, 2000)}` : ""}` }, discord };
    }
    if (i.type === IX.COMMAND) {
      const { text, attachment } = commandText(i.data);
      const media: MediaRef | undefined = attachment ? { fileId: attachment.url, mime: attachment.content_type ?? "application/octet-stream", bytes: attachment.size, name: attachment.filename } : undefined;
      const envelope: Envelope = { ...base, kind: "command", text };
      return { envelope, media, discord };
    }
    if (i.type === IX.COMPONENT) {
      // a select menu carries the chosen option's value; a button its custom_id
      const m = /^p:([^:]+):(.+)$/.exec(i.data?.component_type === 3 ? String(i.data?.values?.[0] ?? "") : (i.data?.custom_id ?? ""));
      if (!m) return null;
      const envelope: Envelope = { ...base, kind: "button", button: { proposalId: m[1]!, choice: m[2]! }, replyToMessageId: i.message?.id };
      return { envelope, discord };
    }
    // The /stuck modal: its answer is the doubt, as if typed after /stuck.
    if (i.data?.custom_id === STUCK_MODAL) {
      const what = (i.data?.components ?? []).flatMap((row: any) => row.components ?? []).find((c: any) => c.custom_id === "what")?.value;
      return { envelope: { ...base, kind: "command", text: `/stuck ${String(what ?? "").slice(0, 1000)}`.trim() }, discord };
    }
    // Modal: every text input joined, labelled by its custom_id.
    const fields = (i.data?.components ?? []).flatMap((row: any) => row.components ?? []).map((c: any) => `${c.custom_id}: ${c.value ?? ""}`);
    const envelope: Envelope = { ...base, kind: "text", text: `[${i.data?.custom_id}]\n${fields.join("\n")}`.slice(0, 8000) };
    return { envelope, discord };
  }

  // A chat message from the Gateway (MESSAGE_CREATE). parentOf maps a thread to its channel (forum posts).
  // Only what is meant for the bot: a DM, a file, a mention of the bot, or a reply to the bot. Class chatter is not read
  // further, not stored and not sent to the model (Discord has no privacy mode; this is ours).
  parseMessage(m: unknown, correlationId: string, id: string, parentOf?: string, botId?: string): (Inbound & { discord: DiscordMeta }) | null {
    const d = m as any;
    if (!d?.id || !d.author?.id || d.author.bot || d.webhook_id || (d.type !== 0 && d.type !== 19)) return null; // user text and replies only
    const att = d.attachments?.[0];
    const forUs = !d.guild_id || !!att || (botId && (d.mentions?.some((u: any) => u.id === botId) || d.referenced_message?.author?.id === botId));
    if (!forUs) return null;
    const mime: string = att?.content_type ?? "application/octet-stream";
    const kind: Envelope["kind"] = !att ? "text" : mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "document";
    if (!att && !d.content) return null;
    const envelope: Envelope = {
      id, correlationId, channel: "discord", providerMessageId: `msg:${d.id}`, receivedAt: new Date().toISOString(), kind,
      from: { channelUserId: String(d.author.id), displayName: d.member?.nick ?? d.author.global_name ?? d.author.username },
      chat: parentOf ? { id: parentOf, type: "group", topicId: String(d.channel_id) } : { id: String(d.channel_id), type: d.guild_id ? "group" : "private" },
      text: d.content ? String(d.content).slice(0, 8000) : undefined,
      replyToMessageId: d.message_reference?.message_id,
    };
    const media: MediaRef | undefined = att ? { fileId: att.url, mime, bytes: att.size, name: att.filename } : undefined;
    return { envelope, media, discord: { guildId: d.guild_id, isAdmin: false, messageId: String(d.id) } };
  }

  // The 3-second answer to an interaction: "thinking", visible only to the person who asked.
  static deferred(type: number) {
    return type === IX.COMPONENT ? { type: 6 } : { type: 5, data: { flags: EPHEMERAL } };
  }

  // Over 5 choices (Discord's row limit) becomes one select menu; otherwise rows of buttons.
  private components(buttons: OutMessage["buttons"]) {
    const choices = (buttons ?? []).flat().filter((b): b is Extract<NonNullable<OutMessage["buttons"]>[number][number], { id: string }> => "id" in b);
    if (choices.length > 5 && choices.length === (buttons ?? []).flat().length) {
      return [{ type: 1, components: [{ type: 3, custom_id: "p:select", placeholder: "Choose…", options: choices.slice(0, 25).map((b) => ({ label: b.label.slice(0, 100), value: b.id.slice(0, 100) })) }] }];
    }
    return buttons?.map((row) => ({ type: 1, components: row.map((b) => ("url" in b ? { type: 2, style: 5, label: b.label, url: b.url } : { type: 2, style: b.id.endsWith(":reject") ? 4 : 1, label: b.label, custom_id: b.id })) }));
  }

  // Channel message; chatId "dm:<userId>" opens (or reuses) the DM channel first.
  async send(m: OutMessage) {
    let channelId = m.chatId;
    if (channelId.startsWith("dm:")) channelId = (await this.call<{ id: string }>("POST", "/users/@me/channels", { recipient_id: channelId.slice(3) })).id;
    const r = await this.call<{ id: string }>("POST", `/channels/${m.topicId ?? channelId}/messages`, {
      content: m.text.slice(0, 2000), components: this.components(m.buttons), allowed_mentions: { parse: [] },
      message_reference: m.replyTo ? { message_id: m.replyTo, fail_if_not_exists: false } : undefined,
    });
    return { providerMessageId: r.id };
  }

  // Reply to an interaction (valid 15 min). Ephemeral: only the person who asked sees it.
  async followup(token: string, text: string, buttons?: OutMessage["buttons"]) {
    const r = await this.call<{ id: string }>("POST", `/webhooks/${this.appId}/${token}`, { content: text.slice(0, 2000), flags: EPHEMERAL, components: this.components(buttons), allowed_mentions: { parse: [] } }, false);
    return { providerMessageId: r.id };
  }

  async deleteMessage(chatId: string, messageId: string) {
    await this.call("DELETE", `/channels/${chatId}/messages/${messageId}`);
  }
}
