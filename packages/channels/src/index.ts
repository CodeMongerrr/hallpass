// Owner: Distributed Systems. Channel adapters: provider update -> Envelope, and outbound send.
// Telegram (webhook secret token), Discord (Ed25519 interactions, Gateway) and WhatsApp Cloud API (HMAC webhook).
import type { Envelope } from "@hallpass/core";

// A file the provider holds; the inbound consumer downloads it to R2 (keyed by sha256) off the hot path.
export type MediaRef = { fileId: string; mime: string; bytes?: number; name?: string };

// Membership change in a chat (someone joined or left, or the bot was added or removed).
export type MemberEvent = {
  chatId: string; userId: string; displayName?: string; isBot: boolean;
  from: string; to: string; // provider status, e.g. "left" -> "member"
  self: boolean; // the bot itself changed (my_chat_member)
};

export type Inbound = { envelope: Envelope; media?: MediaRef; member?: MemberEvent; callbackId?: string; discord?: import("./discord").DiscordMeta };

export type Button = { id: string; label: string } | { url: string; label: string };
export type OutMessage = { chatId: string; topicId?: string; text: string; buttons?: Button[][]; replyTo?: string };

export interface ChannelAdapter {
  verify(req: Request): Promise<boolean>;
  parse(update: unknown, correlationId: string, id: string): Inbound | null;
  send(msg: OutMessage): Promise<{ providerMessageId: string }>;
  deleteMessage(chatId: string, messageId: string): Promise<void>;
}

export * from "./telegram";
export * from "./upload";
export * from "./discord";
export * from "./whatsapp";
