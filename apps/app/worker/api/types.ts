// Owner: Backend. Request/response types for every /api endpoint. UI imports these.
// Dates travel as ISO strings. Ids are opaque strings. Errors are always ApiError.
import type { AssignmentEvent, AssignmentState, Role, WorkEvent, WorkState } from "@hallpass/core";

export type { AssignmentEvent, AssignmentState, Role, WorkEvent, WorkState };

// Every non-2xx response is application/problem+json (toProblem in @hallpass/core).
// On 403, `title` is the can() reason ("not_your_class", "cross_school", "turnstile"...).
export type ApiError = { type: string; title: string; status: number; code: "validation" | "unauthenticated" | "forbidden" | "not_found" | "conflict" | "idempotency_key_reused" | "rate_limited" | "upstream" | "internal"; correlationId: string };

// Idempotency: send `Idempotency-Key: <8-128 chars>` on any POST/PATCH/DELETE. A repeat within 24 h returns the first
// response with header `idempotent-replayed: true`; the same key with a different body is 422
// (code "idempotency_key_reused"); a repeat while the first is still running is 409.
// A replayed /register returns the body but no new session cookie.
// 400/403 answers are replayed too: after fixing a request, send it with a new key.
// POST /api/invites is never replayed (its code is a secret): a repeat creates a new code.

// ---------- auth ----------
// Better Auth handles these natively (cookie session):
//   POST /api/auth/sign-in/email   { email, password }      -> sets cookie
//   POST /api/auth/sign-out                                   -> clears cookie
//   GET  /api/auth/get-session                                -> { session, user } | null

// POST /api/register  (public, Turnstile)  creates school + admin in one batch and signs in.
export type RegisterSchoolReq = { schoolName: string; timezone?: string; adminName: string; email: string; password: string; turnstileToken: string };
export type RegisterSchoolRes = { schoolId: string; userId: string };

// POST /api/redeem  (public, Turnstile)  a teacher/student/guardian invite code becomes a web account.
export type RedeemReq = { code: string; name: string; email: string; password: string; turnstileToken: string };
export type RedeemRes = { userId: string; role: Role };

// GET /api/me
export type Me = {
  user: { id: string; name: string; email: string | null; role: Role; locale: string; locationOptIn: boolean };
  school: { id: string; name: string; timezone: string; dutyStart: string; dutyEnd: string }; // "HH:MM", school time
  classIds: string[]; // teacher: classes taught; coordinator: classes in their grades; student: their class
  teacherIds: string[]; // coordinator: teachers who teach in their grades
  studentId?: string; // student
  childIds: string[]; // guardian: opted-in children
};

// POST /api/invites  admin: teacher|student|guardian; teacher: student|guardian in own class.
// The raw code is returned once and never stored. Single use, 72 h.
export type CreateInviteReq =
  | { role: "teacher"; classId?: string }
  | { role: "student"; studentId: string }
  | { role: "guardian"; studentId: string };
export type CreateInviteRes = { code: string; expiresAt: string; telegramLink: string | null };

// ---------- school structure ----------
export type Grade = { id: string; name: string };
// GET /api/grades -> Grade[] ; POST /api/grades { name } -> Grade
export type CreateGradeReq = { name: string };

export type ClassSummary = { id: string; name: string; gradeId: string; joinCode: string | null; studentCount: number; teachers: { id: string; name: string; subject: string | null }[] };
// GET /api/classes -> ClassSummary[] (joinCode only for admin and that class's teachers)
// POST /api/classes -> ClassSummary
export type CreateClassReq = { gradeId: string; name: string };
// POST /api/classes/:id/teachers  admin only
export type AddTeacherReq = { teacherId: string; subject?: string };

export type Student = { id: string; name: string; classId: string; linked: boolean };
// GET /api/classes/:id/students -> Student[]

export type Teacher = { id: string; name: string; email: string | null };
// GET /api/teachers -> Teacher[]  (staff only)

// ---------- roster import (after the parser or a CSV produced rows) ----------
export type RosterRow = { name: string; guardianName?: string; guardianPhone?: string };
// POST /api/classes/:id/roster/preview { rows } -> RosterPreviewRow[]
export type RosterPreviewReq = { rows: RosterRow[] };
export type RosterPreviewRow = RosterRow & { match: "exact" | "near" | "none"; candidate?: { id: string; name: string } };
// POST /api/classes/:id/roster/commit  only rows the teacher reviewed; near matches must carry a decision.
export type RosterCommitReq = { rows: (RosterRow & { decision: "new" | "skip" | { mergeInto: string } })[] };
export type RosterCommitRes = { created: number; skipped: number; merged: number; correlationId: string };

// ---------- assignments ----------
export type Target = { kind: "class" | "group" | "student"; id: string };
export type WorkCounts = Record<WorkState, number>;
export type AssignmentSummary = {
  id: string; classId: string; title: string; subject: string | null; dueAt: string; state: AssignmentState;
  createdBy: { id: string; name: string };
  counts: WorkCounts; overdue: number;
};
// GET /api/assignments?classId= -> AssignmentSummary[]
// POST /api/assignments -> AssignmentSummary (state "draft"; work items created on approve)
export type CreateAssignmentReq = { classId: string; title: string; subject?: string; instructions: string; dueAt: string; targets?: Target[] };
// GET /api/assignments/:id -> AssignmentDetail
export type AssignmentDetail = AssignmentSummary & { instructions: string; targets: Target[]; work: WorkItem[] };
// POST /api/assignments/:id/transition -> AssignmentSummary
export type AssignmentTransitionReq = { event: AssignmentEvent };

// GET /api/collisions?classId=&date=YYYY-MM-DD -> Collision   (homework due that day, school timezone)
export type Collision = { classId: string; date: string; items: { id: string; title: string; subject: string | null; dueAt: string }[] };

// ---------- work items, submissions, feedback ----------
export type WorkItem = {
  view: "full";
  id: string; assignmentId: string; studentId: string; studentName: string; state: WorkState;
  blockedReason: string | null; lastActivityAt: string | null; overdue: boolean;
};
// GET /api/work/:id -> WorkItem, or GuardianWorkItem when the caller is a guardian (never text, files or feedback).
export type GuardianWorkItem = {
  view: "guardian";
  id: string; assignmentId: string; studentId: string; childFirstName: string;
  title: string; subject: string | null; dueAt: string; state: WorkState; overdue: boolean;
};
// GET /api/guardian/children -> GuardianChild[]  (guardians only: their opted-in children)
export type GuardianChild = { studentId: string; firstName: string; classId: string; className: string };
// POST /api/work/:id/transition -> WorkItem   (student: progress|stuck|submit; teacher: unblock|request_revision|complete)
export type WorkTransitionReq = { event: WorkEvent; reason?: string };

export type Submission = { id: string; workItemId: string; attempt: number; text: string | null; fileKey: string | null; mime: string | null; createdAt: string };
// POST /api/work/:id/submissions  multipart/form-data: text?, file? (max 20 MB; pdf, png, jpeg, webp, heic, ogg, mp3, m4a, mp4)
//   -> Submission ; the work item moves to "submitted"
// GET  /api/work/:id/submissions -> (Submission & { feedback: Feedback[] })[]   (not for guardians: 403)
// GET  /api/files/:key -> the file bytes (same scoping as the submission)

export type Feedback = { id: string; submissionId: string; teacherId: string; decision: "revision" | "complete" | "comment"; body: string; createdAt: string };
// POST /api/submissions/:id/feedback -> Feedback ; revision/complete also move the work item
export type FeedbackReq = { decision: Feedback["decision"]; body: string };

// GET /api/students/:id/work -> StudentWork[]
// Students and staff get everything. Guardians get the limited view: no feedback text, no grades.
export type StudentWork = {
  workItemId: string; assignmentId: string; title: string; subject: string | null; dueAt: string; state: WorkState; overdue: boolean;
  feedback?: { decision: Feedback["decision"]; body: string; at: string }[]; // omitted for guardians
};

// ---------- audit ----------
export type AuditEvent = {
  id: string; correlationId: string; actorId: string | null; actorKind: "user" | "agent" | "system";
  action: string; resourceKind: string | null; resourceId: string | null;
  outcome: "ok" | "denied" | "failed" | "skipped"; detail: unknown; at: string;
};
// GET /api/trace/:correlationId/why -> TraceWhy   (admin only, own school; 404 when the chain has no events here)
// text: a few plain sentences, or the plain timeline when source is "template". decidingEventId: the AuditEvent.id
// of the step that decided the outcome.
export type TraceWhy = { text: string; source: "model" | "template"; decidingEventId: string | null };
// GET /api/audit?correlationId=&limit=  admin: school; teacher: their own actions and their classes' resources

// ---------- teacher tracker ----------
export type Building = { id: string; name: string; lat: number | null; lng: number | null };
// GET/POST /api/buildings ; PATCH/DELETE /api/buildings/:id   (admin writes)
export type BuildingReq = { name: string; lat?: number | null; lng?: number | null };

export type RoomKind = "classroom" | "lab" | "staff" | "office" | "hall" | "ground" | "other";
export type Room = { id: string; buildingId: string; name: string; floor: number; x: number; y: number; w: number; h: number; kind: RoomKind };
// GET/POST /api/rooms ; PATCH/DELETE /api/rooms/:id   (admin writes)
export type RoomReq = Omit<Room, "id">;

export type TimetableSlot = { id: string; teacherId: string; classId: string | null; roomId: string; subject: string | null; weekday: number; start: string; end: string };
// GET /api/timetable?teacherId=&weekday= -> TimetableSlot[]
// POST /api/timetable/import  body: CSV text with header
//   teacher_email,class,room,subject,weekday,start,end   (weekday 1=Mon, times HH:MM)
//   -> TimetableImportRes. replace=true clears that teacher's slots first.
export type TimetableImportRes = { imported: number; errors: { line: number; message: string }[] };

export type TeacherStatus = "in_class" | "free" | "on_duty" | "off_campus" | "on_leave" | "unknown";
export type CheckinStatus = "in_room" | "free" | "on_duty" | "off_campus" | "on_leave";
// POST /api/checkins  teacher, self only. Expires after 90 min, then the timetable takes over.
export type CheckinReq = { roomId?: string; status: CheckinStatus };

// GET /api/checkins?teacherId=&from=ISO&to=ISO -> CheckinRecord[]  (default: last 7 days, newest first, max 500)
// A teacher may read only their own; an admin may read anyone's (each read is audited); others get 403.
export type CheckinRecord = { id: string; roomId: string | null; status: CheckinStatus; source: string; at: string; expiresAt: string };
// PATCH /api/me/location { optIn } -> 204   (teachers: allow Telegram live location check-ins; off by default)
export type LocationOptInReq = { optIn: boolean };

export type Whereabouts = {
  teacherId: string; name: string;
  status: TeacherStatus; roomId: string | null; buildingId: string | null;
  source: "checkin" | "timetable" | "leave" | "unknown";
  ageMinutes: number | null; // checkin age; null for timetable/unknown
  until: string | null; // "HH:MM" end of the current slot when known
  subject: string | null; classId: string | null;
};
// GET /api/tracker?at=ISO -> Whereabouts[]   (staff only; students and guardians are denied)
//   Outside duty hours (policy duty_start..duty_end, default 07:30-15:30, as in Me.school) no position is served:
//   /api/tracker and /api/tracker/free return [], and /api/tracker/:teacherId returns null.
// GET /api/tracker/:teacherId?at=ISO -> Whereabouts | null
// GET /api/tracker/free?at=ISO -> Whereabouts[]  (status free or unknown-but-no-class)

// ---------- cover ----------
export type CoverCandidate = { teacherId: string; name: string; sameSubject: boolean; sameBuilding: boolean; coversThisWeek: number };
export type CoverRequest = {
  id: string; absentTeacherId: string; slot: TimetableSlot; date: string;
  coverTeacherId: string | null; state: "open" | "proposed" | "assigned" | "declined" | "cancelled";
  candidates: CoverCandidate[]; // ranked best first
  explanation: string; // why the first candidate leads, in one or two plain sentences written in code; "" once assigned
};
// POST /api/cover  teacher reports absence (self), or admin for a teacher -> CoverRequest[] one per slot that day
export type LeaveReq = { date: string; teacherId?: string };
// GET  /api/cover?date= -> CoverRequest[]
// POST /api/cover/:id/assign { coverTeacherId } admin -> CoverRequest (state "assigned")
export type AssignCoverReq = { coverTeacherId: string };

// ---------- live events pushed through SchoolLive (WebSocket /live) ----------
export type LiveEvent =
  | { type: "work.changed"; workItemId: string; assignmentId: string; classId: string; state: WorkState }
  | { type: "assignment.changed"; assignmentId: string; classId: string; state: AssignmentState }
  | { type: "submission.created"; workItemId: string; submissionId: string; classId: string }
  | { type: "tracker.checkin"; teacherId: string; roomId: string | null; status: CheckinStatus }
  | { type: "cover.changed"; coverRequestId: string; state: CoverRequest["state"] }
  | { type: "roster.changed"; classId: string };
