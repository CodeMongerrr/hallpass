// Owner: AI Engineer. What the model proposed, and every model call with its cost.
import { sqliteTable, text, integer, real, index, primaryKey, uniqueIndex } from "drizzle-orm/sqlite-core";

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

// Translations of teacher-written text for the parent portal: one row per (text, language, prompt version), shared by
// every school, so the same title is translated once ever. Known names are placeholders (⟦1⟧) in both the hashed
// source and the stored text, so no row holds a child's name. text_hash is sha256 of that normalized source.
export const translationCache = sqliteTable("translation_cache", {
  textHash: text("text_hash").notNull(), lang: text("lang").notNull(),
  text: text("text").notNull(), model: text("model").notNull(), promptVersion: text("prompt_version").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [primaryKey({ columns: [t.textHash, t.lang, t.promptVersion] })]); // a new prompt version translates afresh

// School document library (#80): which uploaded documents are published, to whom, and which version is current.
// A series is one document over time; publishing a new version supersedes the old one, which stays readable to staff
// but is never searched. Drafts are never searched or shown outside staff. Section text lives in the extract (R2).
export const libraryDocs = sqliteTable("library_docs", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(),
  documentId: text("document_id").notNull(), seriesId: text("series_id").notNull(), version: integer("version").notNull(),
  title: text("title").notNull(), kind: text("kind", { enum: ["policy", "material"] }).notNull(),
  audience: text("audience", { enum: ["staff", "school", "class"] }).notNull(), classId: text("class_id"), // class audience only
  state: text("state", { enum: ["draft", "published", "superseded"] }).notNull(),
  createdBy: text("created_by").notNull(), createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  publishedBy: text("published_by"), publishedAt: integer("published_at", { mode: "timestamp_ms" }),
}, (t) => [index("library_docs_school_state").on(t.schoolId, t.state), uniqueIndex("library_docs_series_version").on(t.seriesId, t.version)]);

// Test papers (#82): a teacher's draft paper and, once they publish it, the assignment students get. questions holds
// the teacher copy (answers, rubrics, sources); students only ever see the paper text written into the assignment.
// version counts every save; a published paper is fixed, so attempts (#83) always see the version they started.
export const testPapers = sqliteTable("test_papers", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), classId: text("class_id").notNull(),
  title: text("title").notNull(), subject: text("subject"), durationMin: integer("duration_min").notNull(), totalMarks: integer("total_marks").notNull(),
  questions: text("questions", { mode: "json" }).notNull(), // PaperQuestion[] (apps/app/worker/api/paper-rules.ts)
  state: text("state", { enum: ["draft", "published"] }).notNull(), version: integer("version").notNull(),
  assignmentId: text("assignment_id"), createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [index("test_papers_school_class").on(t.schoolId, t.classId)]);

// A student's attempt at a published test paper (#83). The server owns the clock: deadline is fixed when the attempt
// starts (start + duration, never past the assignment's due time), and reloading or a second device never restarts it.
// answers: { [questionId]: { value, rev, savedAt } }, rev from the client per question so a stale save can't win.
// events: a short, bounded history (start, resume, late save refused, submit) to settle a connection complaint.
export const testAttempts = sqliteTable("test_attempts", {
  id: text("id").primaryKey(), schoolId: text("school_id").notNull(), paperId: text("paper_id").notNull(), studentId: text("student_id").notNull(),
  workItemId: text("work_item_id").notNull(), paperVersion: integer("paper_version").notNull(),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(), deadlineAt: integer("deadline_at", { mode: "timestamp_ms" }).notNull(),
  state: text("state", { enum: ["in_progress", "submitted", "expired"] }).notNull(),
  answers: text("answers", { mode: "json" }).notNull(), events: text("events", { mode: "json" }).notNull(),
  submittedAt: integer("submitted_at", { mode: "timestamp_ms" }), version: integer("version").notNull(),
}, (t) => [uniqueIndex("test_attempts_paper_student").on(t.paperId, t.studentId), index("test_attempts_school").on(t.schoolId)]);
