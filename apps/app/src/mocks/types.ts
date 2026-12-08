// Mock API types. Shapes follow packages/db schema and packages/core contracts.
// shortcut: hand-written until Backend publishes apps/app/worker/api/types.ts; swap imports then.
import type { Role, WorkState } from "@hallpass/core";

export type { Role, WorkState };

export type Me = { userId: string; schoolId: string; role: Role; name: string; locale: string; email?: string; schoolName?: string; timezone?: string; dutyStart?: string; dutyEnd?: string; classIds?: string[]; studentId?: string; childIds?: string[] };

export type School = { id: string; name: string; timezone: string; agentPaused: boolean; dutyStart?: string; dutyEnd?: string }; // duty "HH:MM", school time
export type ClassRow = { id: string; name: string; grade: string; joinCode: string; studentCount: number; linkedCount: number; telegramLinked?: boolean /* unknown from the API today */; teacherIds: string[] };
export type Teacher = { id: string; name: string; initials: string; subjects: string[]; coverThisWeek: number; buildingId: string };
export type Student = { id: string; classId: string; name: string; linked: boolean; guardianIds: string[] };
export type Guardian = { id: string; name: string; phone: string; locale: string; digestTime: string; quiet: boolean; childIds: string[] };

export type Assignment = {
  id: string; classId: string; subject: string; title: string; instructions: string;
  dueAt: number; state: "draft" | "pending_approval" | "published" | "closed" | "cancelled"; createdBy: string;
};
export type WorkItem = {
  id: string; assignmentId: string; studentId: string; state: WorkState;
  blockedReason?: string; lastActivityAt: number;
};
export type Submission = {
  id: string; workItemId: string; attempt: number; at: number;
  kind: "text" | "photo" | "pdf" | "voice"; text?: string; fileName?: string; fileKey?: string; transcript?: string;
};
export type Feedback = { id: string; submissionId: string; teacherId: string; decision: "revision" | "complete" | "comment"; body: string; at: number };

export type ParsedField = { key: string; label: string; value: string; confidence: number; sourceQuote?: string };
export type OpenQuestion = { id: string; question: string; options?: string[]; answer?: string };
export type Proposal = {
  id: string; correlationId: string; intent: string; source: "message" | "document";
  documentName: string; documentText: string; classId: string; requestedBy: string;
  fields: ParsedField[]; questions: OpenQuestion[];
  state: "pending" | "needs_clarification" | "approved" | "rejected" | "committed" | "failed"; createdAt: number;
};

export type RosterRow = { name: string; className: string; guardianName: string; guardianPhone: string };
export type RosterConflict = { id: string; incoming: RosterRow; existing: RosterRow & { studentId: string }; reason: string; resolution?: "merge" | "new" };
export type RosterImport = { id: string; fileName: string; total: number; clean: number; conflicts: RosterConflict[] };

export type Policy = {
  version: number; createdAt: number; createdBy: string; note: string;
  quietStart: string; quietEnd: string;
  ladder: { after: string; to: "student" | "teacher" | "guardian"; channel: "telegram_dm" | "telegram_group" }[];
  approvals: { documentParse: boolean; bulkMessage: boolean; guardianEscalation: boolean; coverPlan: boolean };
  guardianGrades: boolean;
};

export type AuditEvent = {
  id: string; correlationId: string; at: number; actorKind: "user" | "agent" | "system"; actorName: string;
  action: string; resource?: string; outcome: "ok" | "denied" | "failed" | "skipped"; detail?: string;
  channel?: "telegram" | "web" | "cron" | "queue"; latencyMs?: number; costUsd?: number;
};

export type CostDay = { day: string; usd: number; runs: number };

// Tracker (PLAN section 5)
export type Building = { id: string; name: string };
export type RoomKind = "classroom" | "lab" | "staff" | "office" | "hall" | "ground" | "other";
export type Room = { id: string; buildingId: string; name: string; floor: number; x: number; y: number; w: number; h: number; kind: RoomKind };
export type TimetableSlot = { id: string; teacherId: string; classId?: string; roomId: string; subject?: string; weekday: number; start: string; end: string };
export type TeacherStatus = "in_room" | "free" | "on_duty" | "off_campus" | "on_leave";
export type Checkin = { teacherId: string; roomId?: string; status: TeacherStatus; at: number; via: "telegram" | "web" | "location" };

export type CoverSuggestion = { teacherId: string; score: number; reasons: string[] };
export type CoverNeed = { slotId: string; absentTeacherId: string; suggestions: CoverSuggestion[]; approvedTeacherId?: string };

// Store-internal change events (the wire format is LiveEvent in worker/api/types.ts).
export type StoreEvent =
  | { type: "work.updated"; workItem: WorkItem }
  | { type: "checkin"; checkin: Checkin }
  | { type: "proposal.updated"; proposal: Pick<Proposal, "id" | "state"> }
  | { type: "audit"; event: AuditEvent };

// GET /ops/dead item (Distributed Systems): messages that used up their retries.
export type DeadItem = { kind: "inbound" | "outbox"; id: string; status: "failed" | "dead"; attempts: number; error: string; correlationId: string; at: string;
  workflow?: string; audience?: string; retry?: { ok: boolean; note: string } }; // from /ops/dead (#88)

// Attendance: Backend's types from be/attendance (apps/app/worker/api/types.ts), copied until that merges;
// then import them from there. One append-only record per change; reads return the current row per day.
export type AttendanceStatus = "present" | "absent" | "late" | "leave";
export type AttendanceRecord = {
  id: string; subjectKind: "student" | "teacher"; subjectId: string; subjectName: string; classId: string | null;
  date: string; status: AttendanceStatus; note: string | null; markedBy: string; source: "web" | "chat" | "import"; at: string;
  supersedesId: string | null; // set when this row corrected an earlier one
};
export type AttendanceRow = AttendanceRecord;
export type MarkStudentsReq = { classId: string; date: string; status?: AttendanceStatus; exceptions?: { studentId: string; status: AttendanceStatus; note?: string }[]; only?: boolean };
export type MarkTeachersReq = { date: string; entries: { teacherId: string; status: AttendanceStatus; note?: string }[] };
export type MarkRes = { written: number; unchanged: number; coverOpened: number; correlationId: string };
export type AttendanceConcern = { subjectKind: "student" | "teacher"; subjectId: string; subjectName: string; classId: string | null; reasons: ("low_percent" | "absent_streak")[]; percent: number | null; streak: number };

// Doubts: Backend's types from be/doubts, copied until that merges; then import them from worker/api/types.ts.
// One canonical record; students never receive internal messages.
export type DoubtState = "open" | "acknowledged" | "answered" | "scheduled" | "resolved";
export type DoubtEvent = "acknowledge" | "schedule" | "resolve" | "reopen";
export type DoubtMessage = { id: string; authorId: string; authorRole: Role | null; body: string; fileKey: string | null; internal: boolean; at: string };
export type Doubt = {
  id: string; classId: string; studentId: string; studentName: string; assignmentId: string | null; assignmentTitle: string | null;
  questionRef: string | null; chapterRef: string | null; documentId: string | null;
  state: DoubtState; scheduledFor: string | null; scheduledLessonId: string | null; groupId: string | null;
  createdAt: string; updatedAt: string; lastMessage: string | null; messageCount: number;
};
export type DoubtDetail = Doubt & { messages: DoubtMessage[] };
export type CreateDoubtReq = { assignmentId?: string; questionRef?: string; chapterRef?: string; documentId?: string; body: string };
/** Demo store keeps messages flat, tagged with their doubt. */
export type StoredDoubtMessage = DoubtMessage & { doubtId: string };

// Classroom understanding: Backend's read types from be/insights-api and the payload AI writes (ai/insights),
// copied until those merge. The model sees students as ids; names come from `students`.
export type EvidenceItem =
  | { kind: "doubt"; id: string; studentId: string; state: DoubtState; questionRef: string | null; text: string; messageIds: string[] }
  | { kind: "blocked"; id: string; studentId: string; doubtId: string | null }
  | { kind: "revision"; id: string; studentId: string; submissionId: string; text: string }
  | { kind: "late"; id: string; studentId: string; workItemId: string; minutesLate: number }
  | { kind: "missing"; id: string; studentId: string };
export type AssignmentEvidence = { assignmentId: string; classId: string; evidenceHash: string; items: EvidenceItem[] };
export type AssignmentInsight = {
  assignmentId: string; evidenceHash: string; evidenceCount: number; payload: unknown; model: string; promptVersion: string;
  generatedAt: string; stale: boolean; students: Record<string, string>;
};
export type InsightGroup = { issue: string; questionRef?: string; students: { id: string; name: string }[]; evidenceIds: string[]; basis: "confirmed" | "inferred" };
export type InsightPayload = { summary: string; groups: InsightGroup[] };

// Lessons and class notes: Backend's types from be/lessons, copied until that merges.
export type LessonStatus = "planned" | "completed" | "partial" | "not_held";
export type Lesson = {
  id: string; classId: string; slotId: string; date: string; teacherId: string; start: string; end: string; subject: string | null;
  status: LessonStatus; topic: string | null; notesDocumentId: string | null; answeredAt: string | null;
  scheduledDoubtIds: string[]; // doubts scheduled for this lesson, open to be closed when it is marked
};
export type CompleteLessonReq = { status: Exclude<LessonStatus, "planned">; topic?: string; notesDocumentId?: string; resolvedDoubtIds?: string[] };
export type ClassNote = { lessonId: string; date: string; subject: string | null; topic: string | null; documentId: string; fileKey: string; mime: string };
