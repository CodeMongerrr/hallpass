// Owner: Distributed Systems. Exactly-once-ish plumbing around Queues.
import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

// Insert-or-ignore on (channel, provider_message_id) is the webhook dedupe.
export const inboundMessages = sqliteTable("inbound_messages", {
  id: text("id").primaryKey(), channel: text("channel").notNull(), providerMessageId: text("provider_message_id").notNull(),
  schoolId: text("school_id"), correlationId: text("correlation_id").notNull(),
  envelope: text("envelope", { mode: "json" }).notNull(),
  meta: text("meta", { mode: "json" }), // provider extras: media file ref, member change, callback id
  status: text("status", { enum: ["received", "processing", "done", "failed", "dead"] }).notNull().default("received"),
  attempts: integer("attempts").notNull().default(0), error: text("error"),
  lockedUntil: integer("locked_until", { mode: "timestamp_ms" }), // lease: a crashed consumer's claim expires
  receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [uniqueIndex("inbound_dedupe").on(t.channel, t.providerMessageId), index("inbound_status").on(t.status)]);

// Every outbound message is a row first, then a queue message. idem_key makes resends no-ops.
export const outbox = sqliteTable("outbox", {
  id: text("id").primaryKey(), idemKey: text("idem_key").notNull(),
  schoolId: text("school_id"), // null only for onboarding replies to people not linked to a school yet
  correlationId: text("correlation_id").notNull(),
  channel: text("channel").notNull(), chatId: text("chat_id").notNull(), topicId: text("topic_id"),
  payload: text("payload", { mode: "json" }).notNull(),
  // cancelled: a reminder rechecked just before sending and no longer needed
  status: text("status", { enum: ["pending", "sent", "failed", "dead", "cancelled"] }).notNull().default("pending"),
  providerMessageId: text("provider_message_id"), attempts: integer("attempts").notNull().default(0), error: text("error"),
  notBefore: integer("not_before", { mode: "timestamp_ms" }), // quiet hours push this forward
  lockedUntil: integer("locked_until", { mode: "timestamp_ms" }), // lease so two deliveries of one row cannot both send
  // What the provider later reported for a sent message (WhatsApp status webhooks): sent, delivered, read or failed.
  delivery: text("delivery"), deliveryAt: integer("delivery_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [uniqueIndex("outbox_idem").on(t.idemKey), index("outbox_status").on(t.status, t.notBefore)]);

// One row per reminder decision, including "skipped", so "why didn't she get a reminder" has an answer.
export const reminderDecisions = sqliteTable("reminder_decisions", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), workItemId: text("work_item_id").notNull(),
  rule: text("rule").notNull(), slot: text("slot").notNull(), // e.g. "T-24h", "2026-12-08T09"
  // pending_approval: a family message waiting for staff; skip_staff: staff said no; suppressed: no longer needed when rechecked.
  decision: text("decision", { enum: ["send", "skip_quiet", "skip_state", "skip_optout", "escalate", "pending_approval", "skip_staff", "suppressed"] }).notNull(),
  policyVersion: integer("policy_version").notNull(), outboxId: text("outbox_id"),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [uniqueIndex("reminder_once").on(t.workItemId, t.rule, t.slot)]);

// A Discord server bound to one school by /hallpass setup. layout maps our keys ("role:student:<classId>",
// "chan:<classId>:classroom"...) to Discord ids, so setup and role sync are re-runnable and know what they own.
export const discordGuilds = sqliteTable("discord_guilds", {
  guildId: text("guild_id").primaryKey(), schoolId: text("school_id").notNull(),
  layout: text("layout", { mode: "json" }).notNull(),
  linkedBy: text("linked_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
}, (t) => [index("discord_guilds_school").on(t.schoolId)]);

// When a periodic job last finished, so the next run covers everything since then even if a cron tick was skipped.
export const jobRuns = sqliteTable("job_runs", {
  name: text("name").primaryKey(),
  lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }).notNull(),
});

// A staff member's daily briefing (#86): on or off, and the school-time minute it arrives. No row: on, at 07:30.
export const staffPrefs = sqliteTable("staff_prefs", {
  userId: text("user_id").primaryKey(), schoolId: text("school_id").notNull(),
  briefing: integer("briefing", { mode: "boolean" }).notNull().default(true),
  briefingAt: text("briefing_at").notNull().default("07:30"), // "HH:MM", school time
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// A weekly digest card for one guardian about one child (#79): what the family may see, as of the Sunday it was made.
// The chat copy is separate (outbox); the card stays on the web whatever the delivery settings say.
export const familyDigests = sqliteTable("family_digests", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), guardianId: text("guardian_id").notNull(), studentId: text("student_id").notNull(),
  weekOf: text("week_of").notNull(), // school date (YYYY-MM-DD) of the Sunday it was made
  text: text("text").notNull(), language: text("language").notNull(), source: text("source", { enum: ["model", "template"] }).notNull(),
  note: text("note"), // why it isn't in the guardian's language, or why it is the plain template; null when nothing to say
  todo: text("todo", { mode: "json" }).$type<string[]>().notNull(), // "What you can do", plain and deterministic
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(), seenAt: integer("seen_at", { mode: "timestamp_ms" }),
}, (t) => [uniqueIndex("fd_once").on(t.guardianId, t.studentId, t.weekOf), index("fd_guardian").on(t.schoolId, t.guardianId)]);

// A guardian's digest cadence: "weekly" sends the card to chat as well; "web_only" keeps it on the Updates page.
export const guardianPrefs = sqliteTable("guardian_prefs", {
  userId: text("user_id").primaryKey(), schoolId: text("school_id").notNull(),
  digest: text("digest", { enum: ["weekly", "web_only"] }).notNull().default("weekly"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});
