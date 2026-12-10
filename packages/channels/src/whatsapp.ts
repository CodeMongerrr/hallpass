// WhatsApp Cloud API adapter (Meta Graph API). Raw fetch, like Telegram and Discord.
// WhatsApp is the personal channel: 1:1 chats only (no groups on a test number), so chat id = the person's wa_id.
import type { Envelope } from "@hallpass/core";
import type { Button, Inbound, MediaRef, OutMessage } from "./index";
import { ProviderError, safeEqual } from "./telegram";

/* eslint-disable @typescript-eslint/no-explicit-any */
const GRAPH = "https://graph.facebook.com/v27.0";
export const WA_WINDOW_MS = 24 * 3_600_000; // free-form replies only within 24 h of the person's last message
const MAX_BUTTONS = 3, MAX_ROWS = 10; // reply buttons; list rows

// Delivery updates Meta sends for messages we sent (the id is the wamid we stored as provider_message_id).
export type WaStatus = { messageId: string; status: "sent" | "delivered" | "read" | "failed"; at: number; recipient: string; error?: string };
export type WaTemplate = { name: string; lang: string; params: string[] };

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

// Invite deep link: opens a chat with the school's number, "JOIN <code>" already typed.
export const waLink = (number: string, code: string) => `https://wa.me/${number.replace(/\D/g, "")}?text=${encodeURIComponent(`JOIN ${code}`)}`;

export class WhatsApp {
  constructor(private token: string, private phoneNumberId: string, private appSecret: string, private verifyToken: string, private fetcher: typeof fetch = (...a) => fetch(...a)) {}

  // GET handshake when the webhook is set in Meta's dashboard: echo hub.challenge only for our verify token.
  async handshake(url: URL): Promise<string | null> {
    const q = url.searchParams;
    if (q.get("hub.mode") !== "subscribe" || !this.verifyToken) return null;
    return (await safeEqual(q.get("hub.verify_token") ?? "", this.verifyToken)) ? q.get("hub.challenge") : null;
  }

  // POST: X-Hub-Signature-256 is "sha256=" + HMAC-SHA256(app secret, raw body), compared in constant time.
  async verify(signature: string | null, body: string): Promise<boolean> {
    if (!signature?.startsWith("sha256=") || !this.appSecret) return false;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(this.appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
    return safeEqual(signature.slice(7).toLowerCase(), mac);
  }

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetcher(`${GRAPH}${path}`, {
      method, signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }).catch((err) => { throw new ProviderError(`${method} graph`, 599, `network: ${(err as Error)?.name ?? "error"}`); });
    const j = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || j.error) {
      const code = j.error?.code;
      // 131047: outside the 24 h window; 131026: undeliverable; the codes listed here are rate limits (retryable)
      const status = [130429, 80007, 131056, 131048].includes(code) ? 429 : res.ok ? 400 : res.status;
      throw new ProviderError(`${method} graph`, status, `${code ?? ""} ${String(j.error?.message ?? "error").slice(0, 160)}`.trim());
    }
    return j as T;
  }

  // One webhook POST can carry several messages and delivery statuses.
  parseAll(payload: unknown, ids: () => { id: string; correlationId: string }): { inbound: Inbound[]; statuses: WaStatus[] } {
    const out = { inbound: [] as Inbound[], statuses: [] as WaStatus[] };
    const p = payload as any;
    if (p?.object !== "whatsapp_business_account") return out;
    for (const entry of p.entry ?? []) for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      if (change.field !== "messages" || v.metadata?.phone_number_id !== this.phoneNumberId) continue; // another number's traffic, or no number at all
      const names = new Map<string, string>((v.contacts ?? []).map((c: any) => [String(c.wa_id), c.profile?.name]));
      for (const m of v.messages ?? []) { const x = this.parseMessage(m, names.get(String(m.from)), ids()); if (x) out.inbound.push(x); }
      for (const s of v.statuses ?? []) {
        if (!s?.id || !["sent", "delivered", "read", "failed"].includes(s.status)) continue;
        out.statuses.push({ messageId: String(s.id), status: s.status, at: Number(s.timestamp) * 1000 || Date.now(), recipient: String(s.recipient_id ?? ""),
          error: s.errors?.[0] ? `${s.errors[0].code} ${String(s.errors[0].title ?? "").slice(0, 120)}` : undefined });
      }
    }
    return out;
  }

  parseMessage(m: any, displayName: string | undefined, { id, correlationId }: { id: string; correlationId: string }): Inbound | null {
    if (!m?.id || !m.from) return null;
    const from = String(m.from);
    const base = {
      id, correlationId, channel: "whatsapp" as const, providerMessageId: String(m.id), receivedAt: new Date((Number(m.timestamp) * 1000) || Date.now()).toISOString(),
      from: { channelUserId: from, displayName }, chat: { id: from, type: "private" as const },
      replyToMessageId: m.context?.id ? String(m.context.id) : undefined,
    };
    const media = (x: any, kind: Envelope["kind"]): Inbound => ({
      envelope: { ...base, kind, text: x.caption ? String(x.caption).slice(0, 8000) : undefined },
      media: { fileId: String(x.id), mime: x.mime_type ?? "application/octet-stream", name: x.filename } satisfies MediaRef,
    });
    switch (m.type) {
      case "text": {
        const body = String(m.text?.body ?? "");
        // "JOIN K7Q2PX" (from the wa.me link) and "/start", "/mywork" are commands, as in the other channels.
        const cmd = /^\s*join\s+(\S+)/i.exec(body);
        if (cmd) return { envelope: { ...base, kind: "command", text: `/start ${cmd[1]}` } };
        return { envelope: { ...base, kind: body.trim().startsWith("/") ? "command" : "text", text: body.slice(0, 8000) } };
      }
      case "image": return media(m.image, "image");
      case "document": return media(m.document, "document");
      case "audio": return media(m.audio, "audio"); // voice notes are audio with voice: true
      case "video": return media(m.video, "video");
      case "location": return { envelope: { ...base, kind: "location", location: { lat: Number(m.location.latitude), lng: Number(m.location.longitude), live: false } } };
      case "interactive": {
        const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
        const pm = /^p:([^:]+):(.+)$/.exec(String(r?.id ?? ""));
        if (pm) return { envelope: { ...base, kind: "button", button: { proposalId: pm[1]!, choice: pm[2]! } } };
        return r?.title ? { envelope: { ...base, kind: "text", text: String(r.title) } } : null; // a menu choice reads as text
      }
      case "button": {
        const pm = /^p:([^:]+):(.+)$/.exec(String(m.button?.payload ?? ""));
        if (pm) return { envelope: { ...base, kind: "button", button: { proposalId: pm[1]!, choice: pm[2]! } } };
        return m.button?.text ? { envelope: { ...base, kind: "text", text: String(m.button.text) } } : null; // template quick reply
      }
      default: return null; // stickers, reactions, contacts, unsupported
    }
  }

  // Text with up to 3 buttons as reply buttons, up to 10 as a list, more as numbered text.
  // Link buttons (url) have no native form here, so they go into the text.
  async send(m: OutMessage) {
    const flat = (m.buttons ?? []).flat();
    const urls = flat.filter((b): b is Extract<Button, { url: string }> => "url" in b);
    const replies = flat.filter((b): b is Extract<Button, { id: string }> => "id" in b);
    const text = [m.text, ...urls.map((b) => `${b.label}: ${b.url}`)].join("\n").slice(0, 4096);
    let context = m.replyTo ? { context: { message_id: m.replyTo } } : {};
    const post = (b: object) => this.call<{ messages: { id: string }[] }>("POST", `/${this.phoneNumberId}/messages`, { messaging_product: "whatsapp", to: m.chatId, ...context, ...b });
    const plain = (t: string) => ({ type: "text", text: { body: t.slice(0, 4096), preview_url: false } });
    // A button or list message takes 1024 characters: longer text goes first on its own, whole.
    let head = text;
    if (replies.length && replies.length <= MAX_ROWS && text.length > 1024) {
      await post(plain(text));
      context = {};
      head = "Choose an option:";
    }
    // Titles are cut to the provider's limit; if two then read the same, number them.
    const titles = (n: number) => {
      const cut = replies.map((b) => b.label.slice(0, n));
      return new Set(cut).size === cut.length ? cut : replies.map((b, i) => `${i + 1}. ${b.label}`.slice(0, n));
    };
    const fits = replies.every((b) => b.label.length <= 20) && new Set(replies.map((b) => b.label)).size === replies.length;
    let body: Record<string, unknown>;
    if (!replies.length) body = plain(head);
    else if (replies.length <= MAX_BUTTONS && fits) body = { type: "interactive", interactive: { type: "button", body: { text: head },
      action: { buttons: replies.map((b) => ({ type: "reply", reply: { id: b.id.slice(0, 256), title: b.label } })) } } };
    else if (replies.length <= MAX_ROWS) {
      const t = titles(24);
      body = { type: "interactive", interactive: { type: "list", body: { text: head },
        action: { button: "Choose", sections: [{ rows: replies.map((b, i) => ({ id: b.id.slice(0, 200), title: t[i]!, ...(t[i] === b.label ? {} : { description: b.label.slice(0, 72) }) })) }] } } };
    } else body = plain(`${text}\n${replies.map((b, i) => `${i + 1}. ${b.label}`).join("\n")}`);
    const r = await post(body);
    return { providerMessageId: r.messages[0]!.id };
  }

  // Outside the 24 h window only an approved template may be sent.
  async sendTemplate(to: string, t: WaTemplate) {
    const r = await this.call<{ messages: { id: string }[] }>("POST", `/${this.phoneNumberId}/messages`, {
      messaging_product: "whatsapp", to, type: "template",
      template: { name: t.name, language: { code: t.lang }, components: t.params.length ? [{ type: "body", parameters: t.params.map((p) => ({ type: "text", text: p.slice(0, 1024) })) }] : [] },
    });
    return { providerMessageId: r.messages[0]!.id };
  }

  async deleteMessage(): Promise<void> {
    throw new ProviderError("delete", 400, "WhatsApp cannot delete a message the person sent"); // never used: no groups here
  }

  // Media arrives as an id: look up its URL, then download it with the same token. maxBytes is checked twice.
  async download(mediaId: string, maxBytes: number): Promise<Uint8Array> {
    const meta = await this.call<{ url: string; file_size?: number }>("GET", `/${encodeURIComponent(mediaId)}`);
    if (meta.file_size && meta.file_size > maxBytes) throw new ProviderError("media", 413, "file too large");
    const u = new URL(meta.url);
    if (u.protocol !== "https:" || !/(^|\.)(fbsbx\.com|whatsapp\.net|facebook\.com)$/.test(u.hostname)) throw new ProviderError("media", 400, "unexpected media host");
    // "manual", not "error": the error mode needs a compatibility flag our date doesn't have. A redirect is refused,
    // so the token never follows it to another host.
    const res = await this.fetcher(u, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(30_000), redirect: "manual" });
    if (res.status >= 300 && res.status < 400) throw new ProviderError("media", 400, "media redirect refused");
    if (!res.ok) throw new ProviderError("media", res.status, "download failed");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new ProviderError("media", 413, "file too large");
    return buf;
  }
}
