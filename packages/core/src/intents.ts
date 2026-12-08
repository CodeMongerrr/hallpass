import { z } from "zod";

// Closed list. The model may only pick from here; anything else is "unknown".
export const INTENTS = [
  // assignments
  "create_assignment", "update_assignment", "cancel_assignment",
  // student work
  "progress_update", "blocked_help", "submission", "resubmission",
  // teacher decisions
  "teacher_feedback", "revision_request", "completion_decision",
  // guardians
  "parent_opt_in", "parent_digest_request", "escalation_ack",
  // admin
  "admin_config_change", "roster_import", "policy_upload",
  // teacher tracker and cover
  "teacher_checkin", "where_is_teacher", "leave_request",
  // knowledge
  "policy_question",
  // fallback
  "unknown", "unsafe", "out_of_scope",
] as const;
export const Intent = z.enum(INTENTS);
export type Intent = z.infer<typeof Intent>;

export const IntentResult = z.object({
  intent: Intent,
  confidence: z.number().min(0).max(1),
  entities: z.object({
    assignmentRef: z.string().optional(),
    classRef: z.string().optional(),
    studentRef: z.string().optional(),
    teacherRef: z.string().optional(),
    roomRef: z.string().optional(),
    dueAt: z.string().optional(), // ISO, school timezone already applied
    text: z.string().max(4000).optional(),
  }),
  missing: z.array(z.string()), // drives the follow-up question
  rationale: z.string().max(300), // stored in audit, shown in trace view
});
export type IntentResult = z.infer<typeof IntentResult>;

// Below this, or when the top two are close, ask a one-tap question instead of acting.
export const MIN_CONFIDENCE = 0.7;

// Intents whose proposals always need a human approval before commit.
export const NEEDS_APPROVAL: ReadonlySet<Intent> = new Set([
  "create_assignment", "update_assignment", "cancel_assignment",
  "admin_config_change", "roster_import", "policy_upload", "leave_request",
]);

// A proposal is what the model (or a parser) suggests. It is never applied directly.
export const ProposalState = z.enum(["pending", "needs_clarification", "approved", "rejected", "committed", "failed"]);
export type ProposalState = z.infer<typeof ProposalState>;
