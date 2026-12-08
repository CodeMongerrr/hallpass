// Mock API types. Shapes follow packages/db schema and packages/core contracts.
// shortcut: hand-written until Backend publishes apps/app/worker/api/types.ts; swap imports then.
import type { Role as CoreRole, WorkState } from "@hallpass/core";

// "coordinator" arrives in core with the Phase 1 contracts (PR #23); the union is harmless once it does.
export type Role = CoreRole | "coordinator";
export type { WorkState };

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
export type DeadItem = { kind: "inbound" | "outbox"; id: string; status: "failed" | "dead"; attempts: number; error: string; correlationId: string; at: string };

// Attendance (plan decision 2): one append-only table, two subjects. A correction is a new row that supersedes
// the old one; the current value is the newest row per (subject, date).
// shortcut: mirrors the planned table until Backend publishes the attendance types in worker/api/types.ts.
export type AttendanceStatus = "present" | "absent" | "late" | "leave";
export type AttendanceRow = {
  id: string; subjectKind: "student" | "teacher"; subjectId: string; classId?: string; date: string; // YYYY-MM-DD, school time
  status: AttendanceStatus; note?: string; markedBy: string; source: "web" | "chat" | "import"; supersedesId?: string; createdAt: number;
};

// Doubts (plan decision 4): one canonical record that every view reads. Internal messages are teacher-only notes.
// shortcut: mirrors the planned tables until Backend publishes the doubt types in worker/api/types.ts.
export type DoubtState = "open" | "acknowledged" | "answered" | "scheduled" | "resolved";
export type Doubt = {
  id: string; classId: string; studentId: string; assignmentId?: string; questionRef?: string; state: DoubtState;
  scheduledFor?: string; createdAt: number; updatedAt: number; // scheduledFor: YYYY-MM-DD of the next lecture
};
export type DoubtMessage = { id: string; doubtId: string; authorId: string; body: string; internal: boolean; createdAt: number };

// Classroom understanding (plan decision 5): a cached summary per assignment. Each group names its evidence
// (doubt, work item or feedback ids) and whether the link to those students is confirmed or inferred.
// shortcut: mirrors assignment_insights.payload until Backend publishes the insight read type.
export type InsightGroup = { id: string; title: string; summary: string; studentIds: string[]; evidenceIds: string[]; basis: "confirmed" | "inferred" };
export type AssignmentInsight = { assignmentId: string; summary: string; groups: InsightGroup[]; evidenceCount: number; generatedAt: number };

// Lessons (plan decision 9): one per timetable slot per day. Notes are shared to the class once saved.
// shortcut: mirrors the planned lessons table until Backend publishes the lesson types.
export type LessonStatus = "planned" | "completed" | "partial" | "not_held";
export type Lesson = {
  id: string; classId: string; teacherId: string; date: string; start: string; end: string; subject?: string;
  status: LessonStatus; topic?: string; notesName?: string; sharedAt?: number;
};
