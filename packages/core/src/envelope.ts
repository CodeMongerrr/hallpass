import { z } from "zod";

// Every inbound message, from any channel, becomes one Envelope at the gateway.
// Nothing past the gateway knows which app the message came from.
export const Channel = z.enum(["telegram", "whatsapp", "discord", "web"]);
export type Channel = z.infer<typeof Channel>;

export const Envelope = z.object({
  id: z.string(), // ulid minted at the gateway
  correlationId: z.string(), // rides on every job, audit event and log line
  channel: Channel,
  providerMessageId: z.string(), // unique(channel, providerMessageId) -> dedupe
  from: z.object({
    channelUserId: z.string(),
    displayName: z.string().optional(),
    userId: z.string().optional(), // set by identity step once linked
  }),
  chat: z.object({
    id: z.string(),
    type: z.enum(["private", "group"]),
    classId: z.string().optional(), // a class group bound with /link
    topicId: z.string().optional(), // Telegram forum topic (one per assignment)
  }),
  schoolId: z.string().optional(), // resolved from the link, never from message text
  kind: z.enum(["text", "image", "document", "audio", "video", "location", "button", "command", "member"]),
  text: z.string().max(8000).optional(),
  media: z.object({ key: z.string(), mime: z.string(), sha256: z.string(), bytes: z.number() }).optional(),
  location: z.object({ lat: z.number(), lng: z.number(), live: z.boolean() }).optional(),
  button: z.object({ proposalId: z.string(), choice: z.string() }).optional(),
  // kind "member": someone joined or left a class group / server. Drives join detection and role sync.
  member: z.object({ change: z.enum(["joined", "left"]), channelUserId: z.string() }).optional(),
  replyToMessageId: z.string().optional(),
  receivedAt: z.string(),
});
export type Envelope = z.infer<typeof Envelope>;
