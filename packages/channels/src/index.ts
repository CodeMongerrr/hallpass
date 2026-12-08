// Owner: Distributed Systems. Channel adapters: provider update -> Envelope, and outbound send.
// Telegram first (webhook, secret token header). WhatsApp Cloud API later behind the same interface.
import type { Envelope } from "@hallpass/core";

export interface ChannelAdapter {
  verify(req: Request): Promise<boolean>;
  toEnvelope(update: unknown, correlationId: string): Envelope | null;
  send(msg: { chatId: string; topicId?: string; text: string; buttons?: { id: string; label: string }[][] }): Promise<{ providerMessageId: string }>;
}
