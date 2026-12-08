// Telegram Bot API adapter. Raw fetch: we use a dozen methods, a client library would add more than it saves.
import type { Envelope } from "@hallpass/core";
import type { ChannelAdapter, Inbound, MediaRef, OutMessage } from "./index";

/* eslint-disable @typescript-eslint/no-explicit-any */
type TgUser = { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string };
type TgChat = { id: number; type: "private" | "group" | "supergroup" | "channel"; is_forum?: boolean; title?: string };

// A provider API call failed. status 599 = network or timeout.
export class ProviderError extends Error {
  constructor(readonly method: string, readonly status: number, readonly description: string, readonly retryAfter?: number) {
    super(`${method} ${status}: ${description}`);
  }
  // 429 and 5xx are worth retrying; 400/403 (bad request, bot blocked, kicked) are not.
  get retryable() { return this.status === 429 || this.status >= 500; }
}
export class TelegramError extends ProviderError {}

// Compare digests so the time taken does not depend on where the strings differ, or on their length.
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i]! ^ v[i]!;
  return diff === 0;
}

const name = (u?: TgUser) => (u ? [u.first_name, u.last_name].filter(Boolean).join(" ") : undefined);
const chatType = (c: TgChat) => (c.type === "private" ? "private" : "group") as "private" | "group";
// callback_data is ours: "p:<proposalId>:<choice>". Max 64 bytes, enforced on send.
export const buttonData = (proposalId: string, choice: string) => `p:${proposalId}:${choice}`;

export class Telegram implements ChannelAdapter {
  constructor(private token: string, private secret: string, private fetcher: typeof fetch = (...a) => fetch(...a), private username = "") {}

  async verify(req: Request) {
    const got = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!got || !this.secret) return false;
    return safeEqual(got, this.secret);
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetcher(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params),
      signal: AbortSignal.timeout(10_000), // a hung call becomes a retryable error, not a stuck consumer
    }).catch((err) => { throw new TelegramError(method, 599, `network: ${(err as Error)?.name ?? "error"}`); });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
    if (!res.ok || !body.ok) throw new TelegramError(method, res.status, body.description ?? "no description", body.parameters?.retry_after);
    return body.result as T;
  }

  parse(update: unknown, correlationId: string, id: string): Inbound | null {
    const u = update as any;
    if (!u || typeof u.update_id !== "number") return null;
    const receivedAt = new Date().toISOString();
    const base = { id, correlationId, channel: "telegram" as const, receivedAt };

    if (u.callback_query) {
      const q = u.callback_query;
      const m = /^p:([^:]+):(.+)$/.exec(q.data ?? "");
      if (!q.message?.chat || !m) return null;
      const envelope: Envelope = {
        ...base, providerMessageId: `cb:${q.id}`, kind: "button",
        from: { channelUserId: String(q.from.id), displayName: name(q.from) },
        chat: { id: String(q.message.chat.id), type: chatType(q.message.chat), topicId: q.message.message_thread_id ? String(q.message.message_thread_id) : undefined },
        button: { proposalId: m[1]!, choice: m[2]! }, replyToMessageId: String(q.message.message_id),
      };
      return { envelope, callbackId: q.id };
    }

    const cm = u.chat_member ?? u.my_chat_member;
    if (cm) {
      const who: TgUser = cm.new_chat_member.user;
      const envelope: Envelope = {
        ...base, providerMessageId: `upd:${u.update_id}`, kind: "member",
        member: { change: ["member", "restricted", "administrator", "creator"].includes(cm.new_chat_member.status) ? "joined" : "left", channelUserId: String(who.id) },
        from: { channelUserId: String(cm.from.id), displayName: name(cm.from) },
        chat: { id: String(cm.chat.id), type: chatType(cm.chat) },
      };
      return {
        envelope,
        member: {
          chatId: String(cm.chat.id), userId: String(who.id), displayName: name(who), isBot: who.is_bot,
          from: cm.old_chat_member.status, to: cm.new_chat_member.status, self: !!u.my_chat_member,
        },
      };
    }

    // Live location arrives as edited_message; other edits are ignored.
    const edited = u.edited_message?.location ? u.edited_message : undefined;
    const msg = u.message ?? edited;
    if (!msg?.chat || msg.chat.type === "channel" || !msg.from || msg.from.is_bot) return null;

    const text: string | undefined = msg.text ?? msg.caption;
    let kind: Envelope["kind"] = "text";
    let media: MediaRef | undefined;
    let location: Envelope["location"];
    if (msg.photo?.length) {
      const p = msg.photo[msg.photo.length - 1]; // largest size
      kind = "image"; media = { fileId: p.file_id, mime: "image/jpeg", bytes: p.file_size };
    } else if (msg.document) {
      kind = "document"; media = { fileId: msg.document.file_id, mime: msg.document.mime_type ?? "application/octet-stream", bytes: msg.document.file_size, name: msg.document.file_name };
    } else if (msg.voice || msg.audio) {
      const a = msg.voice ?? msg.audio;
      kind = "audio"; media = { fileId: a.file_id, mime: a.mime_type ?? "audio/ogg", bytes: a.file_size };
    } else if (msg.video || msg.video_note) {
      const v = msg.video ?? msg.video_note;
      kind = "video"; media = { fileId: v.file_id, mime: v.mime_type ?? "video/mp4", bytes: v.file_size };
    } else if (msg.location) {
      kind = "location"; location = { lat: msg.location.latitude, lng: msg.location.longitude, live: !!msg.location.live_period };
    } else if (typeof msg.text === "string" && msg.entities?.[0]?.type === "bot_command" && msg.entities[0].offset === 0) {
      // "/link@otherbot X" in a shared group is for the other bot.
      const at = /^\/\w+@(\w+)/.exec(msg.text)?.[1];
      if (at && at.toLowerCase() !== this.username.toLowerCase()) return null;
      kind = "command";
    } else if (typeof msg.text !== "string") {
      return null; // stickers, polls, service messages
    }

    const topicId = msg.is_topic_message && msg.message_thread_id ? String(msg.message_thread_id) : undefined;
    const reply = msg.reply_to_message?.message_id;
    const envelope: Envelope = {
      ...base,
      // message_id is per chat; a live-location edit is a new event each time.
      providerMessageId: `${msg.chat.id}:${msg.message_id}${edited ? `:e${msg.edit_date}` : ""}`,
      kind,
      from: { channelUserId: String(msg.from.id), displayName: name(msg.from) },
      chat: { id: String(msg.chat.id), type: chatType(msg.chat), topicId },
      // "/link@hallpass_aibot ABC" -> "/link ABC"
      text: kind === "command" ? text!.replace(/^(\/\w+)@\w+/, "$1").slice(0, 8000) : text?.slice(0, 8000),
      media: undefined, location,
      replyToMessageId: reply && String(reply) !== topicId ? String(reply) : undefined,
    };
    return { envelope, media };
  }

  async send(m: OutMessage) {
    const keyboard = m.buttons?.map((row) => row.map((b) => {
      if ("url" in b) return { text: b.label, url: b.url };
      if (new TextEncoder().encode(b.id).length > 64) throw new Error("callback data over 64 bytes");
      return { text: b.label, callback_data: b.id };
    }));
    const r = await this.call<{ message_id: number }>("sendMessage", {
      chat_id: m.chatId, text: m.text.slice(0, 4096),
      message_thread_id: m.topicId ? Number(m.topicId) : undefined,
      reply_parameters: m.replyTo ? { message_id: Number(m.replyTo), allow_sending_without_reply: true } : undefined,
      reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined,
      link_preview_options: { is_disabled: true },
    });
    return { providerMessageId: String(r.message_id) };
  }

  async deleteMessage(chatId: string, messageId: string) {
    await this.call("deleteMessage", { chat_id: chatId, message_id: Number(messageId) });
  }

  async createForumTopic(chatId: string, name: string) {
    const r = await this.call<{ message_thread_id: number }>("createForumTopic", { chat_id: chatId, name: name.slice(0, 128) });
    return String(r.message_thread_id);
  }

  async answerCallback(callbackId: string, text?: string) {
    await this.call("answerCallbackQuery", { callback_query_id: callbackId, text });
  }

  async isChatAdmin(chatId: string, userId: string) {
    const m = await this.call<{ status: string }>("getChatMember", { chat_id: chatId, user_id: Number(userId) });
    return m.status === "creator" || m.status === "administrator";
  }

  // Download a file the user sent. Bot API serves up to 20 MB; the caller enforces our own cap first.
  async download(fileId: string, maxBytes: number): Promise<Uint8Array> {
    const f = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!f.file_path) throw new TelegramError("getFile", 400, "no file_path");
    if (f.file_size && f.file_size > maxBytes) throw new TelegramError("getFile", 413, "file too large");
    const res = await this.fetcher(`https://api.telegram.org/file/bot${this.token}/${f.file_path}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new TelegramError("download", res.status, "download failed");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new TelegramError("download", 413, "file too large");
    return buf;
  }
}
