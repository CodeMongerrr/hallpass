// Owner: AI Engineer. What the model proposed, and every model call with its cost.
import { sqliteTable, text, integer, real, index } from "drizzle-orm/sqlite-core";

export const proposals = sqliteTable("proposals", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), correlationId: text("correlation_id").notNull(),
  source: text("source", { enum: ["message", "document"] }).notNull(), sourceId: text("source_id").notNull(),
  intent: text("intent").notNull(),
  payload: text("payload", { mode: "json" }).notNull(), // typed action, field -> { value, confidence, sourceQuote }
  ambiguities: text("ambiguities", { mode: "json" }).notNull(), // questions still open
  state: text("state", { enum: ["pending", "needs_clarification", "approved", "rejected", "committed", "failed"] }).notNull(),
  requestedBy: text("requested_by").notNull(), decidedBy: text("decided_by"),
  workflowId: text("workflow_id"), // Cloudflare Workflow instance waiting on approval
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [index("proposals_school_state").on(t.schoolId, t.state)]);

export const aiRuns = sqliteTable("ai_runs", {
  id: text("id").primaryKey(), schoolId: text("school_id"), correlationId: text("correlation_id").notNull(),
  task: text("task").notNull(), // classify_intent, extract_brief, extract_roster, transcribe, answer_policy...
  model: text("model").notNull(), promptVersion: text("prompt_version").notNull(),
  inputTokens: integer("input_tokens"), outputTokens: integer("output_tokens"), costUsd: real("cost_usd"),
  latencyMs: integer("latency_ms"), ok: integer("ok", { mode: "boolean" }).notNull(), error: text("error"),
  cacheHit: integer("cache_hit", { mode: "boolean" }).notNull().default(false), // answered from a cache, no model call
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [index("ai_runs_school_at").on(t.schoolId, t.at)]);

// Classroom understanding per assignment (plan decision 5): a cached derivative of the evidence. Regenerated only
// when evidence_hash changes; payload is the checked Insight (groups map to real student and evidence ids).
export const assignmentInsights = sqliteTable("assignment_insights", {
  assignmentId: text("assignment_id").primaryKey(), schoolId: text("school_id").notNull(),
  evidenceHash: text("evidence_hash").notNull(), evidenceCount: integer("evidence_count").notNull(),
  payload: text("payload", { mode: "json" }).notNull(),
  model: text("model").notNull(), promptVersion: text("prompt_version").notNull(), costUsd: real("cost_usd"),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [index("assignment_insights_school").on(t.schoolId)]);
