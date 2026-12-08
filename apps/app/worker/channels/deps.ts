// Seams other seats plug into. The channel pipeline calls these; each default is safe (deny or a canned reply)
// so the pipeline runs end to end before the AI harness and Backend handlers land.
// Wiring: Backend and AI set these from their own modules, imported once in worker/index.ts.
import type { Actor, Envelope } from "@hallpass/core";
import type { IntentResult } from "@hallpass/core";
import { createHarness, d1RunSink, toText, type Classification, type ClassifyContext } from "@hallpass/ai";
import { db } from "@hallpass/db";

// key: a fixed idempotency key for a one-off message (default: one per reply in order).
export type Reply = (text: string, opts?: { buttons?: ({ id: string; label: string } | { url: string; label: string })[][]; dm?: boolean; key?: string }) => Promise<void>;

export type IntentCtx = {
  env: Env;
  envelope: Envelope; // schoolId, userId and classId are resolved from links, never from text
  actor: Actor;
  reply: Reply; // goes through the outbox; dm: true sends to the person's private chat
  // The assignment whose forum topic the message was sent in (a Telegram topic in a linked class group), when there is
  // one. Resolved from stored links, never from text: handlers use it when the classifier names no assignment.
  topicAssignmentId?: string;
  // The person spoke to the bot (private chat, Discord command or mention): a "didn't catch that" is worth sending.
  addressed?: boolean;
};

export type Session = { userId: string; schoolId: string; role: Actor["role"] };

export const deps = {
  // AI seat: intent for one message. Without an OpenRouter key the harness falls back to keyword rules.
  classify: (env: Env, e: Envelope, ctx: ClassifyContext): Promise<Classification> =>
    createHarness(env, { sink: d1RunSink(db(env.DB)) }).classify(e, ctx),

  // Backend seat: act on one classified intent. `c` carries the clarify question and warnings when there are any.
  handle: async (ctx: IntentCtx, _r: IntentResult, _c?: Classification): Promise<void> => {
    if (ctx.envelope.chat.type === "private") await ctx.reply("I didn't catch that. Try /mywork, /stuck or /submit.");
  },

  // Backend seat: a button that is not a proposal approval (e.g. parent "Seen", "I'm on it").
  button: async (_ctx: IntentCtx): Promise<void> => {},

  // Backend seat (Better Auth): who is calling. Default: nobody, so /live and /ops refuse.
  session: async (_req: Request, _env: Env): Promise<Session | null> => null,

  // Backend seat (dev only): point this chat account at a seeded persona ("teacher", "student", "parent", "admin",
  // or "me" to switch back). Returns who it is now, or a reason it refused. Backend audits and refuses outside dev.
  // Matches Backend's switchPersona in api/repo.ts; wire it as deps.switchPersona = (env, a) => switchPersona(db(env.DB), env, a).
  switchPersona: async (_env: Env, _a: { channel: string; channelUserId: string; persona: string; correlationId: string }):
    Promise<{ ok: true; testingAs: string | null } | { ok: false; reason: string; personas?: string[] }> => ({ ok: false, reason: "persona_switch_not_wired" }),

  // AI seat: a brief's fields from plain text (chat drafts and their answers), in the school's time zone.
  // original: the photo or PDF itself, when the brief came as a file, so the reader sees its layout too.
  readBriefText: async (env: Env, text: string, timezone: string, correlationId: string, schoolId: string, original?: { name: string; mime: string; bytes: ArrayBuffer }) => {
    const meta = { correlationId, schoolId };
    return createHarness(env, { sink: d1RunSink(db(env.DB)) })
      .extract(original ?? { name: "brief.md", mime: "text/markdown", bytes: new TextEncoder().encode(text).buffer as ArrayBuffer }, "brief", { now: new Date(), timezone, knownClasses: [] }, meta);
  },
  // AI seat: a file's text (Workers AI toMarkdown), for a brief sent as a file.
  fileToText: (env: Env, file: { name: string; mime: string; bytes: ArrayBuffer }, correlationId: string, schoolId: string): Promise<string> =>
    toText(env.AI as never, file, { correlationId, schoolId, sink: d1RunSink(db(env.DB)) }),

  // AI seat: document -> proposal payload for ParseDocument.
  extract: async (_env: Env, _doc: { schoolId: string; documentId: string }): Promise<{ intent: string; payload: unknown; ambiguities: unknown[]; summary: string }> => {
    throw new Error("no extractor wired");
  },

  // Backend seat: apply an approved proposal (create the assignment, import the roster...). Must be idempotent on proposal id.
  commit: async (_env: Env, _proposal: { id: string; schoolId: string; intent: string; payload: unknown }): Promise<void> => {
    throw new Error("no committer wired");
  },
};
