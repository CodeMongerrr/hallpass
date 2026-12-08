// Intent classification. The model proposes an intent; this file decides, in plain code, whether that
// proposal is firm enough to act on or needs a one-tap clarification first.
import { z } from "zod";
import { Intent, IntentResult, MIN_CONFIDENCE, type Envelope, type Role } from "@hallpass/core";
import { ModelNotConfigured, type ModelClient } from "./client";
import { dataBlock, promptsFor } from "./prompts";
import { ruleClassify } from "./rules";
import { detectInjection } from "./injection";

export type ClassifyContext = {
  role: Role;
  openAssignments: { id: string; title: string; topicId?: string }[];
  classLabel?: string; // e.g. "7-B" when the message came from a linked class group
  now?: string; // ISO; defaults to the envelope's receivedAt
  timezone?: string; // defaults to Asia/Kolkata
  promptVersion?: string; // the school's prompt_version flag
};

const Alternative = z.object({ intent: Intent, confidence: z.number().min(0).max(1) });
export const ModelIntent = IntentResult.extend({ alternatives: z.array(Alternative).max(3).default([]) });

// possible_unsafe: a human should look even though the router did not treat it as unsafe.
// possible_injection: instruction-like wording that also fits ordinary requests.
// model_not_configured: no key or a rejected key; routing fell back to rules. Alert the admin.
export type Warning = "private_in_group" | "role_mismatch" | "possible_unsafe" | "possible_injection" | "model_not_configured";
export type Classification = {
  result: IntentResult;
  alternatives: z.infer<typeof Alternative>[];
  decision: "act" | "clarify";
  clarify?: { question: string; options: { intent: Intent; label: string }[] };
  warnings: Warning[];
  promptVersion: string;
  model: string;
  runId?: string;
};

export const CLOSE_MARGIN = 0.1;

// Personal content that should never be handled in a class group.
const PRIVATE_INTENTS = new Set<Intent>(["submission", "resubmission", "blocked_help", "teacher_feedback", "revision_request", "completion_decision", "parent_digest_request"]);

// Who may plausibly ask for what. A mismatch is not a deny (can() decides that); it tells the router
// to answer "that isn't something you can do here" instead of starting a flow.
const ROLE_INTENTS: Record<Role, Set<Intent>> = {
  student: new Set(["progress_update", "blocked_help", "submission", "resubmission", "policy_question"]),
  teacher: new Set(["create_assignment", "update_assignment", "cancel_assignment", "teacher_feedback", "revision_request", "completion_decision", "teacher_checkin", "where_is_teacher", "leave_request", "policy_question", "roster_import", "policy_upload"]),
  guardian: new Set(["parent_opt_in", "parent_digest_request", "escalation_ack", "policy_question"]),
  coordinator: new Set(["where_is_teacher", "leave_request", "policy_question", "escalation_ack"]),
  admin: new Set(["create_assignment", "update_assignment", "cancel_assignment", "admin_config_change", "roster_import", "policy_upload", "where_is_teacher", "policy_question", "escalation_ack"]),
};
const ALWAYS_OK = new Set<Intent>(["unknown", "unsafe", "out_of_scope"]);

export const INTENT_LABELS: Record<Intent, string> = {
  create_assignment: "Set new homework", update_assignment: "Change homework", cancel_assignment: "Cancel homework",
  progress_update: "Share my progress", blocked_help: "I need help", submission: "Submit my work", resubmission: "Resubmit my work",
  teacher_feedback: "Give feedback", revision_request: "Ask for a redo", completion_decision: "Mark as done",
  parent_opt_in: "Get updates", parent_digest_request: "See my child's update", escalation_ack: "Mark alert as seen",
  admin_config_change: "Change a setting", roster_import: "Import students", policy_upload: "Upload policy",
  teacher_checkin: "Check in", where_is_teacher: "Find a teacher", leave_request: "Report absence",
  policy_question: "Ask about a rule", unknown: "Something else", unsafe: "Report a concern", out_of_scope: "Something else",
};

const COMMANDS: Record<string, Intent> = {
  "/stuck": "blocked_help", "/submit": "submission", "/here": "teacher_checkin", "/cover": "leave_request",
  "/digest": "parent_digest_request", "/assign": "create_assignment",
};

export async function classify(client: ModelClient, e: Envelope, ctx: ClassifyContext): Promise<Classification> {
  const prompts = promptsFor(ctx.promptVersion);
  const text = (e.text ?? "").trim();

  const command = e.kind === "command" ? COMMANDS[text.split(/\s|@/)[0]!.toLowerCase()] : undefined;
  if (command) {
    const result: IntentResult = { intent: command, confidence: 1, entities: { text: text.split(/\s+/).slice(1).join(" ") || undefined }, missing: [], rationale: "slash command" };
    return finish(result, [], e, ctx, prompts.version, "command");
  }

  const input = {
    message: text || (e.media ? `[${e.kind} attached: ${e.media.mime}]` : "[empty]"),
    sender: { role: ctx.role },
    chat: { type: e.chat.type, classLabel: ctx.classLabel, inAssignmentTopic: topicAssignment(e, ctx)?.id },
    openAssignments: ctx.openAssignments.map((a) => ({ id: a.id, title: a.title })),
    now: ctx.now ?? e.receivedAt,
    timezone: ctx.timezone ?? "Asia/Kolkata",
  };
  const user = [
    prompts.classify.examples,
    // assignment titles are teacher-written text, so the context goes in a data block too
    `Context:\n${dataBlock("context", JSON.stringify({ ...input, message: undefined }))}`,
    "Message:",
    dataBlock("message", input.message),
  ].filter(Boolean).join("\n\n");

  try {
    const out = await client.complete({
      task: "classify_intent", tier: "fast", promptVersion: prompts.version, system: prompts.classify.system, user,
      schema: ModelIntent, input, schoolId: e.schoolId, correlationId: e.correlationId, maxTokens: 700,
    });
    let { alternatives, ...result } = out.data;
    // A message that tries to instruct the system is unsafe whatever the model read into it.
    const flags = detectInjection(input.message);
    if (flags.some((f) => f.strong) && result.intent !== "unsafe") {
      alternatives = [{ intent: result.intent, confidence: result.confidence }, ...alternatives];
      result = { ...result, intent: "unsafe", confidence: 1, rationale: "instruction-like text in the message" };
    }
    const c = finish(result, alternatives, e, ctx, prompts.version, out.model);
    if (flags.some((f) => !f.strong)) c.warnings.push("possible_injection");
    return { ...c, runId: out.runId };
  } catch (err) {
    // Model unavailable or kept returning bad JSON: route with rules, but never act on it without asking.
    const r = ruleClassify(input.message);
    const result: IntentResult = { intent: r.intent, confidence: Math.min(r.confidence, 0.5), entities: {}, missing: [], rationale: `rules fallback: ${String((err as Error).message).slice(0, 120)}` };
    const c = finish(result, r.alternatives, e, ctx, prompts.version, "rules");
    if (err instanceof ModelNotConfigured) c.warnings.push("model_not_configured");
    return c;
  }
}

function topicAssignment(e: Envelope, ctx: ClassifyContext) {
  return e.chat.topicId ? ctx.openAssignments.find((a) => a.topicId === e.chat.topicId) : undefined;
}

function finish(result: IntentResult, alternatives: Classification["alternatives"], e: Envelope, ctx: ClassifyContext, promptVersion: string, model: string): Classification {
  // A forum topic belongs to exactly one assignment, so the topic fills the reference the model left out.
  const topic = topicAssignment(e, ctx);
  if (topic && !result.entities.assignmentRef) result = { ...result, entities: { ...result.entities, assignmentRef: topic.id }, missing: result.missing.filter((m) => m !== "assignmentRef") };
  if (!topic && !result.entities.assignmentRef && ctx.openAssignments.length === 1 && ["progress_update", "blocked_help", "submission", "resubmission"].includes(result.intent)) {
    result = { ...result, entities: { ...result.entities, assignmentRef: ctx.openAssignments[0]!.id } };
  }

  const warnings: Warning[] = [];
  if (e.chat.type === "group" && PRIVATE_INTENTS.has(result.intent)) warnings.push("private_in_group");
  if (!ALWAYS_OK.has(result.intent) && !ROLE_INTENTS[ctx.role].has(result.intent)) warnings.push("role_mismatch");

  const alts = alternatives.filter((a) => a.intent !== result.intent).sort((a, b) => b.confidence - a.confidence);
  // Safety beats certainty: a plausible "unsafe" reading is never hidden behind a clarification button.
  const unsafeAlt = alts.find((a) => a.intent === "unsafe");
  if (unsafeAlt && unsafeAlt.confidence >= 0.4) result = { ...result, intent: "unsafe", confidence: unsafeAlt.confidence, rationale: `unsafe reading preferred over ${result.intent}` };
  else if (unsafeAlt) warnings.push("possible_unsafe");

  const second = alts.find((a) => a.intent !== result.intent);
  const close = !!second && result.confidence - second.confidence < CLOSE_MARGIN;
  // Keyword rules are never enough to act on, not even for "unsafe": ask, and flag it for a human.
  const noModel = model === "rules";
  if (noModel && result.intent === "unsafe") warnings.push("possible_unsafe");
  // A request this role cannot make never starts a flow on its own: ask, offering only what they can do.
  const mismatch = warnings.includes("role_mismatch") && result.intent !== "unsafe";
  const act = !noModel && !mismatch && (result.intent === "unsafe" || (result.confidence >= MIN_CONFIDENCE && !close));
  if (act) return { result, alternatives: alts, decision: "act", warnings, promptVersion, model };

  const options: { intent: Intent; label: string }[] = [result.intent, ...(second ? [second.intent] : [])]
    .filter((i) => i !== "unknown" && i !== "out_of_scope" && (ALWAYS_OK.has(i) || ROLE_INTENTS[ctx.role].has(i)))
    .map((intent) => ({ intent, label: INTENT_LABELS[intent] }));
  options.push({ intent: "unknown", label: INTENT_LABELS.unknown });
  const question = mismatch ? `${INTENT_LABELS[result.intent]} isn't something you can do here. What would you like to do?` : "Just to check, what would you like to do?";
  return { result, alternatives: alts, decision: "clarify", clarify: { question, options }, warnings, promptVersion, model };
}
