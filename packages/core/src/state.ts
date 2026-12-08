// Explicit state machines. A transition not in the table throws.
// Every successful transition must write an audit event in the same D1 batch.

export type AssignmentState = "draft" | "pending_approval" | "published" | "closed" | "cancelled";
export type AssignmentEvent = "submit" | "approve" | "edit" | "close" | "cancel";

export type WorkState = "assigned" | "in_progress" | "blocked" | "submitted" | "revision_requested" | "completed";
export type WorkEvent = "progress" | "stuck" | "unblock" | "submit" | "request_revision" | "resubmit" | "complete";

type Table<S extends string, E extends string> = Record<S, Partial<Record<E, S>>>;

export const ASSIGNMENT: Table<AssignmentState, AssignmentEvent> = {
  draft: { submit: "pending_approval", cancel: "cancelled" },
  pending_approval: { approve: "published", edit: "draft", cancel: "cancelled" },
  published: { close: "closed", cancel: "cancelled" },
  closed: {},
  cancelled: {},
};

export const WORK: Table<WorkState, WorkEvent> = {
  assigned: { progress: "in_progress", stuck: "blocked", submit: "submitted" },
  in_progress: { progress: "in_progress", stuck: "blocked", submit: "submitted" },
  blocked: { unblock: "in_progress", progress: "in_progress", submit: "submitted" },
  submitted: { request_revision: "revision_requested", complete: "completed" },
  revision_requested: { resubmit: "submitted", progress: "revision_requested", stuck: "blocked" },
  completed: {},
};

export class IllegalTransition extends Error {
  constructor(readonly from: string, readonly event: string) {
    super(`illegal transition: ${event} from ${from}`);
  }
}

export function next<S extends string, E extends string>(table: Table<S, E>, from: S, event: E): S {
  const to = table[from][event];
  if (!to) throw new IllegalTransition(from, event);
  return to;
}

// Overdue is derived, never stored, so a clock change cannot corrupt state.
export const isOverdue = (dueAt: Date, state: WorkState, now = new Date()) =>
  dueAt < now && state !== "submitted" && state !== "completed";
