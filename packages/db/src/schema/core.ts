// Owner: Backend. Domain tables. Every table carries school_id; D1 has no row-level
// security, so tenancy is enforced by the scoped repo in apps/app/worker/api/repo.ts.
import { sqliteTable, text, integer, real, uniqueIndex, index } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

const id = () => text("id").primaryKey();
const schoolId = () => text("school_id").notNull();
const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date());

export const schools = sqliteTable("schools", {
  id: id(),
  name: text("name").notNull(),
  timezone: text("timezone").notNull().default("Asia/Kolkata"),
  createdAt: createdAt(),
});

export const grades = sqliteTable("grades", {
  id: id(), schoolId: schoolId(), name: text("name").notNull(), // "Grade 7"
}, (t) => [uniqueIndex("grades_school_name").on(t.schoolId, t.name)]);

export const classes = sqliteTable("classes", {
  id: id(), schoolId: schoolId(), gradeId: text("grade_id").notNull(),
  name: text("name").notNull(), // "7-B"
  joinCode: text("join_code").notNull(), // used by /link in a Telegram group
}, (t) => [uniqueIndex("classes_school_name").on(t.schoolId, t.name), uniqueIndex("classes_join").on(t.joinCode)]);

export const users = sqliteTable("users", {
  id: id(), schoolId: schoolId(),
  role: text("role", { enum: ["admin", "coordinator", "teacher", "student", "guardian"] }).notNull(),
  name: text("name").notNull(),
  email: text("email"),
  phone: text("phone"),
  locale: text("locale").notNull().default("en"), // parent digests in their language
  locationOptIn: integer("location_opt_in", { mode: "boolean" }).notNull().default(false), // teachers: share live location
  locationNoticeAt: integer("location_notice_at", { mode: "timestamp_ms" }), // when they were told sharing is off (once)
  createdAt: createdAt(),
}, (t) => [index("users_school_role").on(t.schoolId, t.role)]);

// A coordinator manages the classes in these grades and the teachers who teach in them.
export const coordinatorScopes = sqliteTable("coordinator_scopes", {
  schoolId: schoolId(), userId: text("user_id").notNull(), gradeId: text("grade_id").notNull(),
}, (t) => [uniqueIndex("cs_pk").on(t.userId, t.gradeId)]);

export const teacherClasses = sqliteTable("teacher_classes", {
  schoolId: schoolId(), teacherId: text("teacher_id").notNull(), classId: text("class_id").notNull(),
  subject: text("subject"),
}, (t) => [uniqueIndex("tc_pk").on(t.teacherId, t.classId, t.subject)]);

export const students = sqliteTable("students", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(),
  userId: text("user_id"), // null until the student links
  name: text("name").notNull(),
  rosterKey: text("roster_key").notNull(), // normalized name + class + guardian phone, for duplicate detection
}, (t) => [index("students_class").on(t.classId)]);

export const studentGuardians = sqliteTable("student_guardians", {
  schoolId: schoolId(), studentId: text("student_id").notNull(), guardianId: text("guardian_id").notNull(),
  relation: text("relation"),
  optedInAt: integer("opted_in_at", { mode: "timestamp_ms" }),
  // Set when the guardian pauses chat messages about this child; seeing the child's page is unaffected.
  messagesPausedAt: integer("messages_paused_at", { mode: "timestamp_ms" }),
}, (t) => [uniqueIndex("sg_pk").on(t.studentId, t.guardianId)]);

export const studentGroups = sqliteTable("student_groups", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(), name: text("name").notNull(),
});
export const studentGroupMembers = sqliteTable("student_group_members", {
  groupId: text("group_id").notNull(), studentId: text("student_id").notNull(),
}, (t) => [uniqueIndex("sgm_pk").on(t.groupId, t.studentId)]);

export const assignments = sqliteTable("assignments", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(),
  createdBy: text("created_by").notNull(),
  title: text("title").notNull(), subject: text("subject"), instructions: text("instructions").notNull(),
  dueAt: integer("due_at", { mode: "timestamp_ms" }).notNull(),
  state: text("state", { enum: ["draft", "pending_approval", "published", "closed", "cancelled"] }).notNull().default("draft"),
  sourceDocumentId: text("source_document_id"),
  telegramTopicId: text("telegram_topic_id"), // forum topic in the class group
  createdAt: createdAt(),
});

export const assignmentTargets = sqliteTable("assignment_targets", {
  assignmentId: text("assignment_id").notNull(),
  kind: text("kind", { enum: ["class", "group", "student"] }).notNull(),
  targetId: text("target_id").notNull(),
}, (t) => [uniqueIndex("at_pk").on(t.assignmentId, t.kind, t.targetId)]);

export const workItems = sqliteTable("work_items", {
  id: id(), schoolId: schoolId(), assignmentId: text("assignment_id").notNull(), studentId: text("student_id").notNull(),
  state: text("state", { enum: ["assigned", "in_progress", "blocked", "submitted", "revision_requested", "completed"] }).notNull().default("assigned"),
  blockedReason: text("blocked_reason"), // read-only for old rows; new blocks point at a doubt
  blockedDoubtId: text("blocked_doubt_id"),
  lastActivityAt: integer("last_activity_at", { mode: "timestamp_ms" }),
}, (t) => [uniqueIndex("wi_pk").on(t.assignmentId, t.studentId)]);

export const submissions = sqliteTable("submissions", {
  id: id(), schoolId: schoolId(), workItemId: text("work_item_id").notNull(), attempt: integer("attempt").notNull(),
  text: text("text"), fileKey: text("file_key"), transcript: text("transcript"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("sub_attempt").on(t.workItemId, t.attempt)]);

export const feedback = sqliteTable("feedback", {
  id: id(), schoolId: schoolId(), submissionId: text("submission_id").notNull(), teacherId: text("teacher_id").notNull(),
  decision: text("decision", { enum: ["revision", "complete", "comment"] }).notNull(),
  body: text("body").notNull(), createdAt: createdAt(),
});

export const documents = sqliteTable("documents", {
  id: id(), schoolId: schoolId(), sha256: text("sha256").notNull(), fileKey: text("file_key").notNull(),
  mime: text("mime").notNull(), bytes: integer("bytes").notNull(),
  type: text("type", { enum: ["assignment_brief", "roster", "policy", "submission", "timetable", "notes"] }).notNull(),
  ownerKind: text("owner_kind", { enum: ["school", "class", "teacher", "assignment", "student"] }).notNull(),
  ownerId: text("owner_id").notNull(), uploadedBy: text("uploaded_by").notNull(), createdAt: createdAt(),
}, (t) => [uniqueIndex("docs_school_sha").on(t.schoolId, t.sha256)]);

export const policies = sqliteTable("policies", {
  id: id(), schoolId: schoolId(), version: integer("version").notNull(),
  quietStart: text("quiet_start").notNull().default("21:00"), quietEnd: text("quiet_end").notNull().default("07:00"),
  // Teacher tracking runs only inside duty hours (school time); outside them positions are not served.
  dutyStart: text("duty_start").notNull().default("07:30"), dutyEnd: text("duty_end").notNull().default("15:30"),
  // Attendance concerns: under this percent over this many days, or this many absences in a row.
  attendanceMinPercent: integer("attendance_min_percent").notNull().default(75),
  attendanceWindowDays: integer("attendance_window_days").notNull().default(30),
  attendanceAbsentStreak: integer("attendance_absent_streak").notNull().default(3),
  // Read by the channel layer and AI: minutes after a slot ends before the "was it completed?" prompt, the
  // languages parents may choose, and the school's daily spend ceiling for model calls.
  lessonPromptMinutes: integer("lesson_prompt_minutes").notNull().default(5),
  parentLanguages: text("parent_languages", { mode: "json" }).$type<string[]>().notNull().default(sql`'["en","hi"]'`),
  aiDailyCapUsd: real("ai_daily_cap_usd").notNull().default(1),
  ladder: text("ladder", { mode: "json" }).notNull(), // escalation steps, see blueprint
  channels: text("channels", { mode: "json" }).notNull(),
  approvals: text("approvals", { mode: "json" }).notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("policy_version").on(t.schoolId, t.version)]);

export const invites = sqliteTable("invites", {
  id: id(), schoolId: schoolId(), role: text("role").notNull(),
  codeHash: text("code_hash").notNull(), // never store the raw code
  studentId: text("student_id"), classId: text("class_id"),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" }),
  // Revoking also moves expires_at to now, so every redeem path (web and chat) refuses it with no extra check.
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  createdBy: text("created_by"), createdAt: integer("created_at", { mode: "timestamp_ms" }),
}, (t) => [uniqueIndex("invite_code").on(t.codeHash)]);

export const channelIdentities = sqliteTable("channel_identities", {
  channel: text("channel").notNull(), channelUserId: text("channel_user_id").notNull(),
  userId: text("user_id").notNull(), schoolId: schoolId(), linkedAt: createdAt(),
  // Dev-only persona switch: user_id is always the real link; this is read only when ENVIRONMENT=dev.
  personaUserId: text("persona_user_id"),
  // The account the person chose for their private messages (/channels). At most one per person by convention;
  // with none chosen, Telegram, then WhatsApp, then Discord (channels/persona.ts personal()).
  preferred: integer("preferred", { mode: "boolean" }).notNull().default(false),
}, (t) => [uniqueIndex("ci_pk").on(t.channel, t.channelUserId)]);

// Landing page "Book a demo" form. Not school data: the sender is not a user yet.
export const demoRequests = sqliteTable("demo_requests", {
  id: id(), name: text("name").notNull(), school: text("school").notNull(), role: text("role").notNull(),
  phone: text("phone").notNull(), email: text("email"), createdAt: createdAt(),
});

// A Telegram group bound to one class via /link <join code>.
export const classChats = sqliteTable("class_chats", {
  channel: text("channel").notNull(), chatId: text("chat_id").notNull(),
  schoolId: schoolId(), classId: text("class_id").notNull(), isForum: integer("is_forum", { mode: "boolean" }).notNull().default(false),
  linkedBy: text("linked_by").notNull(), linkedAt: createdAt(),
}, (t) => [uniqueIndex("cc_pk").on(t.channel, t.chatId)]);

// Append-only. Payload is redacted: ids and outcomes, not names or message bodies.
export const auditEvents = sqliteTable("audit_events", {
  id: id(), schoolId: schoolId(), correlationId: text("correlation_id").notNull(),
  actorId: text("actor_id"), actorKind: text("actor_kind", { enum: ["user", "agent", "system"] }).notNull(),
  action: text("action").notNull(), resourceKind: text("resource_kind"), resourceId: text("resource_id"),
  outcome: text("outcome", { enum: ["ok", "denied", "failed", "skipped"] }).notNull(),
  detail: text("detail", { mode: "json" }),
  at: createdAt(),
}, (t) => [index("audit_school_at").on(t.schoolId, t.at), index("audit_corr").on(t.correlationId)]);

// Better Auth tables (email + password, sessions). auth_user.id == users.id for anyone with a web login.
// Column names follow Better Auth's defaults; dates are ISO text because D1 has no date type.
export const authUser = sqliteTable("auth_user", {
  id: text("id").primaryKey(), name: text("name").notNull(), email: text("email").notNull().unique(),
  emailVerified: integer("emailVerified").notNull().default(0), image: text("image"),
  createdAt: text("createdAt").notNull(), updatedAt: text("updatedAt").notNull(),
});
export const authSession = sqliteTable("auth_session", {
  id: text("id").primaryKey(), userId: text("userId").notNull(), token: text("token").notNull().unique(),
  expiresAt: text("expiresAt").notNull(), ipAddress: text("ipAddress"), userAgent: text("userAgent"),
  createdAt: text("createdAt").notNull(), updatedAt: text("updatedAt").notNull(),
}, (t) => [index("auth_session_user").on(t.userId)]);
export const authAccount = sqliteTable("auth_account", {
  id: text("id").primaryKey(), userId: text("userId").notNull(), accountId: text("accountId").notNull(),
  providerId: text("providerId").notNull(), password: text("password"),
  accessToken: text("accessToken"), refreshToken: text("refreshToken"), idToken: text("idToken"),
  accessTokenExpiresAt: text("accessTokenExpiresAt"), refreshTokenExpiresAt: text("refreshTokenExpiresAt"), scope: text("scope"),
  createdAt: text("createdAt").notNull(), updatedAt: text("updatedAt").notNull(),
}, (t) => [index("auth_account_user").on(t.userId)]);
export const authVerification = sqliteTable("auth_verification", {
  id: text("id").primaryKey(), identifier: text("identifier").notNull(), value: text("value").notNull(),
  expiresAt: text("expiresAt").notNull(), createdAt: text("createdAt"), updatedAt: text("updatedAt"),
});

// Idempotency-Key replay store. One row per (caller, route, key); a pending row (status null) blocks a
// concurrent duplicate. Rows older than 24 h are ignored and replaced.
export const idempotencyKeys = sqliteTable("idempotency_keys", {
  scope: text("scope").notNull(), // user id, or "ip:<addr>" for public routes
  route: text("route").notNull(), // method + path, ids included
  key: text("key").notNull(),
  bodyHash: text("body_hash").notNull(),
  token: text("token").notNull(), // the claim's owner; only it may write the result
  status: integer("status"), // null while the first request is running
  contentType: text("content_type"),
  response: text("response"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("idem_pk").on(t.scope, t.route, t.key), index("idem_created").on(t.createdAt)]);

// Attendance for students and teachers, append-only. A correction supersedes the row before it; the current value
// is the row nothing supersedes. The two unique indexes keep that unambiguous when two people mark at once.
export const attendance = sqliteTable("attendance", {
  id: id(), schoolId: schoolId(),
  subjectKind: text("subject_kind", { enum: ["student", "teacher"] }).notNull(), subjectId: text("subject_id").notNull(),
  classId: text("class_id"), date: text("date").notNull(), // YYYY-MM-DD, school time
  status: text("status", { enum: ["present", "absent", "late", "leave"] }).notNull(), note: text("note"),
  markedBy: text("marked_by").notNull(), source: text("source", { enum: ["web", "chat", "import"] }).notNull(),
  supersedesId: text("supersedes_id"), createdAt: createdAt(),
}, (t) => [
  index("att_subject_date").on(t.schoolId, t.subjectKind, t.subjectId, t.date),
  index("att_school_date").on(t.schoolId, t.date),
  uniqueIndex("att_one_successor").on(t.supersedesId),
  uniqueIndex("att_one_first").on(t.schoolId, t.subjectKind, t.subjectId, t.date).where(sql`supersedes_id is null`),
]);

// A student's doubt: one record that every view (student home, assignment, teacher inbox, chat) reads.
export const doubts = sqliteTable("doubts", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(), studentId: text("student_id").notNull(),
  assignmentId: text("assignment_id"), questionRef: text("question_ref"), documentId: text("document_id"), chapterRef: text("chapter_ref"),
  state: text("state", { enum: ["open", "acknowledged", "answered", "scheduled", "resolved"] }).notNull().default("open"),
  scheduledFor: text("scheduled_for"), scheduledLessonId: text("scheduled_lesson_id"), groupId: text("group_id"),
  createdAt: createdAt(), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (t) => [index("doubts_class_state").on(t.schoolId, t.classId, t.state), index("doubts_student").on(t.schoolId, t.studentId)]);

export const doubtMessages = sqliteTable("doubt_messages", {
  id: id(), schoolId: schoolId(), doubtId: text("doubt_id").notNull(), authorId: text("author_id").notNull(),
  body: text("body").notNull(), fileKey: text("file_key"),
  internal: integer("internal", { mode: "boolean" }).notNull().default(false), // teachers' notes, never shown to the student
  createdAt: createdAt(),
}, (t) => [index("dm_doubt").on(t.doubtId)]);

// Related doubts a teacher grouped, usually on one assignment.
export const doubtGroups = sqliteTable("doubt_groups", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(), assignmentId: text("assignment_id"),
  title: text("title").notNull(), createdAt: createdAt(),
});

// One row per timetable slot per day, created when first needed. Notes are a document shared with the class.
export const lessons = sqliteTable("lessons", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(), slotId: text("slot_id").notNull(), date: text("date").notNull(),
  teacherId: text("teacher_id").notNull(),
  status: text("status", { enum: ["planned", "completed", "partial", "not_held"] }).notNull().default("planned"),
  topic: text("topic"), notesDocumentId: text("notes_document_id"),
  askedAt: integer("asked_at", { mode: "timestamp_ms" }), answeredAt: integer("answered_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("lessons_slot_date").on(t.slotId, t.date), index("lessons_class_date").on(t.schoolId, t.classId, t.date)]);

// A document's text, extracted once (plan decision 7); a school's documents are unique by sha256, so this is once
// per file. The markdown lives in R2; sections lets callers send only the parts they need to a model.
export const documentExtracts = sqliteTable("document_extracts", {
  documentId: text("document_id").primaryKey(), schoolId: schoolId(), sha256: text("sha256").notNull(),
  markdownKey: text("markdown_key").notNull(), sections: text("sections", { mode: "json" }).$type<{ id: number; heading: string; chars: number }[]>().notNull(),
  extractorVersion: text("extractor_version").notNull(), createdAt: createdAt(),
}, (t) => [index("doc_extracts_sha").on(t.schoolId, t.sha256)]);

// A teacher's brief on its way to an assignment (#66). The model's reading (parsed) is kept apart from what the
// teacher set (values); publish takes values first. version counts every change, so an approval made on an older
// screen is refused. The class is chosen by the teacher, never read from the document.
export const briefs = sqliteTable("briefs", {
  id: id(), schoolId: schoolId(), classId: text("class_id").notNull(), authorId: text("author_id").notNull(),
  documentId: text("document_id"), pastedText: text("pasted_text"),
  state: text("state", { enum: ["reading", "needs_input", "ready", "published", "failed", "rejected", "expired"] }).notNull().default("reading"),
  failure: text("failure", { enum: ["unreadable", "transient"] }),
  parsed: text("parsed", { mode: "json" }), // { fields, injection, promptVersion, model }
  ambiguities: text("ambiguities", { mode: "json" }).$type<{ field: string; reason: string; question: string; quote?: string }[]>(),
  values: text("values", { mode: "json" }).$type<Record<string, unknown>>().notNull().default(sql`'{}'`),
  version: integer("version").notNull().default(1),
  assignmentId: text("assignment_id"),
  readStartedAt: integer("read_started_at", { mode: "timestamp_ms" }),
  createdAt: createdAt(), updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (t) => [index("briefs_class_state").on(t.schoolId, t.classId, t.state)]);


// #89: privacy work a school runs on its own data: a retention cleanup, a student's export, or a staff member's
// offboarding. Every job is previewed first (plan, no changes) and run as a separate, authorised step; the row is
// the durable receipt. An export's file lives in R2 until expires_at.
export const dataJobs = sqliteTable("data_jobs", {
  id: id(), schoolId: schoolId(),
  kind: text("kind", { enum: ["cleanup", "export", "offboard"] }).notNull(),
  state: text("state", { enum: ["previewed", "done", "failed"] }).notNull().default("previewed"),
  scope: text("scope", { mode: "json" }).$type<Record<string, unknown>>().notNull(), // what was asked: { studentId } / { userId } / {}
  plan: text("plan", { mode: "json" }).$type<Record<string, unknown>>().notNull(), // counts and cutoffs shown at preview
  result: text("result", { mode: "json" }).$type<Record<string, unknown>>(), // per-part outcome after the run
  fileKey: text("file_key"),
  requestedBy: text("requested_by").notNull(), runBy: text("run_by"),
  createdAt: createdAt(), ranAt: integer("ran_at", { mode: "timestamp_ms" }),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(), // preview: must run before this; export: download until this
}, (t) => [index("data_jobs_school").on(t.schoolId, t.createdAt)]);

// A hold stops a retention category from being cleaned up (an investigation, an exam appeal) until it is released.
export const retentionHolds = sqliteTable("retention_holds", {
  id: id(), schoolId: schoolId(), category: text("category").notNull(), reason: text("reason").notNull(),
  createdBy: text("created_by").notNull(), createdAt: createdAt(), releasedAt: integer("released_at", { mode: "timestamp_ms" }),
}, (t) => [index("retention_holds_school").on(t.schoolId, t.category)]);
