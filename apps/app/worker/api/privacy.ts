// #89: what personal data Hallpass keeps, for how long, and what cleanup does to it. One list, read by the API, the
// Settings page and the tests, so the page can't promise something cleanup doesn't do.
// keep: never removed by cleanup. redact: the record stays, the personal part goes. delete: the row goes.
export type RetentionKey = "chat_messages" | "sent_messages" | "staff_locations" | "model_telemetry" | "exports" | "academic" | "activity" | "documents";
export type RetentionRule = { key: RetentionKey; label: string; holds: string; windowDays: number | null; action: "keep" | "redact" | "delete"; note: string };

export const RETENTION: RetentionRule[] = [
  { key: "academic", label: "Academic records", holds: "Assignments, work and submissions, feedback, attendance, lessons, doubts", windowDays: null, action: "keep",
    note: "Kept while the school uses Hallpass. Offboarding a staff member leaves them in place, with the original names." },
  { key: "documents", label: "Uploaded documents", holds: "Briefs, rosters, policies, class notes, submitted files", windowDays: null, action: "keep",
    note: "Kept while a record uses them." },
  { key: "activity", label: "Activity log", holds: "Who did what and when: ids, actions and reasons, never message text or document content", windowDays: null, action: "keep",
    note: "Kept for accountability." },
  { key: "chat_messages", label: "Chat messages received", holds: "Message text, the sender's display name, shared locations", windowDays: 30, action: "redact",
    note: "After 30 days the text, name and location are removed. The record that a message arrived stays, for delivery checks. Older messages are redacted the next time cleanup runs." },
  { key: "sent_messages", label: "Messages Hallpass sent", holds: "The text of reminders, replies and announcements", windowDays: 30, action: "redact",
    note: "After 30 days the text is removed; when and to which chat stays. Messages still waiting to send are never touched." },
  { key: "staff_locations", label: "Staff check-ins", holds: "Room or campus status a teacher shared", windowDays: 30, action: "delete",
    note: "Deleted after 30 days. The staff map only uses today's." },
  { key: "model_telemetry", label: "AI usage records", holds: "Task, model, token counts, cost and timing; never prompts or replies", windowDays: 180, action: "delete",
    note: "Deleted after 180 days; spending totals before that are kept in the daily budget." },
  { key: "exports", label: "Data export files", holds: "A student's records, downloaded by an admin", windowDays: 1, action: "delete",
    note: "Download links stop after 24 hours and the file is deleted at the next cleanup." },
];
export const CLEANABLE = RETENTION.filter((r) => r.action !== "keep").map((r) => r.key);
export const PREVIEW_TTL_MS = 60 * 60_000; // a cleanup or offboarding preview must be run within an hour
export const EXPORT_TTL_MS = 24 * 3_600_000;
