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

// PATCH /api/me { locale } -> 204   any signed-in user; one of the school's parent languages (policy), else 400
export type UpdateMeReq = { locale: string };

// POST /api/translations  guardians only, rate limited. Each ref names a value on their own child's page; the
// server looks the text up, so nothing else can be translated. Today only "assignment" (the title) resolves:
// guardians never see feedback text or the notes list, and digests have no stored id. Refs the guardian may
// not see are left out of the answer. Over the school's daily AI cap, or for English, the original text comes back.
export type TranslationRef = { kind: "assignment" | "feedback" | "note" | "digest"; id: string };
export type TranslationsReq = { locale: string; refs: TranslationRef[] };
export type TranslationsRes = Record<string, string>; // "kind:id" -> text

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
export type CreateInviteRes = { code: string; expiresAt: string; telegramLink: string | null; whatsappLink?: string | null };

export type ReminderSettings = {
  quietStart: string; quietEnd: string; telegramReminders: boolean;
  // guardianApproval: a family message waits for a teacher (default on). Left out of a publish, the current value is kept.
  ladder: { firstNudgeH: number; secondNudgeH: number; guardianOverdueH: number; guardianBlockedH: number; guardian: boolean; guardianApproval?: boolean };
};
export type ReminderPolicyInput = ReminderSettings & { baseVersion: number };
export type ReminderPolicy = ReminderSettings & { version: number; createdAt: string | null; restoredFrom?: number | null };
// POST /api/policies/simulate { settings } -> PolicySimulation   admin. Made-up learners only; writes and sends nothing.
//   The same decision function a reminder run uses (jobs/reminders deliveryOutcome).
export type PolicyPreviewStep = { rule: string; audience: "student" | "teacher" | "guardian" | null; outcome: "queued" | "held_quiet" | "waiting_approval" | "no_destination" | "not_sent" | "reminders_off"; sendsAt: string | null };
export type PolicySimulation = {
  preview: true; timezone: string; baseVersion: number;
  cases: { key: "quiet_hours" | "blocked" | "submitted" | "guardian_opted_out"; at: string; steps: PolicyPreviewStep[] }[];
  // whom a publish affects: it applies from the next reminder run (at most 15 minutes); queued messages keep their
  // send time and are rechecked just before sending
  impact: { effectiveBy: string; openWork: number; students: number; guardiansOptedIn: number; queuedReminders: number };
};
// POST /api/policies/:version/restore { baseVersion } -> ReminderPolicy   publishes that version's settings as a new version
export type RestorePolicyReq = { baseVersion: number };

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
export type RosterPreviewRow = RosterRow & { match: "exact" | "near" | "none"; candidate?: { id: string; name: string }; candidates?: { id: string; name: string }[] };
// POST /api/classes/:id/roster/commit  only rows the teacher reviewed; near matches must carry a decision.
export type RosterCommitReq = { rows: (RosterRow & { decision: "new" | "skip" | { mergeInto: string } })[] };
// blocked: "new" rows whose name and guardian phone match a student in another class. Moving a student is only ever
//   explicit (POST /api/students/:id/move); an import never creates a second record for them.
export type RosterCommitRes = { created: number; skipped: number; merged: number; blocked: number; correlationId: string };
export type RosterFilePreview = { rows: RosterPreviewRow[]; issues: { line: number; question: string }[] };
export type RosterColumn = "name" | "className" | "guardianName" | "guardianPhone";
export type RosterTable = {
  label: string; columns: string[]; guesses: (RosterColumn | null)[];
  rows: { cells: string[]; source: string; unclear?: boolean }[];
  fromImage?: boolean;
};
export type RosterReviewRow = RosterRow & { className?: string };

// ---------- roster across classes (a term change, a workbook with one sheet per class) ----------
// POST /api/roster/review { rows } -> RosterSchoolReview   changes nothing. Each row names its class; rows for a class
//   the caller can't import to, or that doesn't exist, come back unmatched. A missing row never means "remove".
export type RosterSource = { table: string; row: number; unclear?: boolean }; // sheet/page label and row, as RosterTable gives them
export type RosterSchoolRow = RosterReviewRow & { source?: RosterSource };
// group: new | existing (same record) | possible (a near match in this class) | decide (an unclear cell to confirm, or the
//   same name in another class: shown with what a move would touch, never moved here)
export type RosterGroup = "new" | "existing" | "possible" | "decide";
export type RosterElsewhere = { studentId: string; name: string; classId: string; className: string; samePhone: boolean; openWork: number; guardians: number; linked: boolean };
export type RosterSchoolReviewRow = RosterPreviewRow & { source?: RosterSource; group: RosterGroup; elsewhere?: RosterElsewhere[] };
export type RosterSchoolReview = {
  classes: { classId: string; className: string; rows: RosterSchoolReviewRow[]; issues: { line: number; question: string; source?: RosterSource }[] }[];
  unmatched: { className: string; rows: RosterSource[]; count: number }[];
  summary: { new: number; existing: number; possible: number; decide: number; unmatchedClasses: number; unmatchedRows: number };
};
// POST /api/roster/commit { classes: [{ classId, rows }] } -> RosterSchoolCommitRes   one receipt per class; a class that
//   fails is named with its reason and the others still apply. Retrying is safe: rows already imported are skipped.
export type RosterSchoolCommitReq = { classes: { classId: string; rows: RosterCommitReq["rows"] }[] };
export type RosterSchoolCommitRes = { classes: ({ classId: string; className: string | null; ok: true } & Omit<RosterCommitRes, "correlationId">
  | { classId: string; className: string | null; ok: false; error: string })[]; correlationId: string };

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
// audienceHash: from POST /api/assignments/preview. If the targets now resolve to other students -> 409
// { code: "audience_changed", before: <the hash sent>, after: AudiencePreview }. Group and student audiences
// are stored as their resolved students, so a later group edit never adds or removes work.
export type CreateAssignmentReq = { classId: string; title: string; subject?: string; instructions: string; dueAt: string; targets?: Target[]; audienceHash?: string };
// POST /api/assignments/preview  staff who can set work for the class. Empty audience -> 400.
export type AudiencePreviewReq = { classId: string; targets: Target[] };
export type AudiencePreview = { recipients: number; chat: number; webOnly: number; audienceHash: string };
// GET  /api/classes/:id/groups -> StudentGroup[]      POST /api/classes/:id/groups SaveGroupReq -> { id }
// PUT  /api/groups/:id SaveGroupReq -> { id }          staff of the class (teacher, coordinator, admin) only;
// members must be students of the group's class; empty name or no members -> 400. Groups are never shown to students.
export type StudentGroup = { id: string; name: string; studentIds: string[]; inUse: number };
export type SaveGroupReq = { name: string; studentIds: string[] };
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
// GET /api/search?q= -> SearchResult[]   staff only; results stay inside what the person may already open:
//   admin the school, teachers and coordinators their classes. At most 5 of each kind; q needs 2 or more characters.
export type SearchResult = { kind: "student" | "class" | "assignment" | "teacher"; id: string; title: string; detail: string | null; classId: string | null };
export type GuardianChild = { studentId: string; firstName: string; classId: string; className: string };
// GET  /api/guardian/updates -> GuardianUpdate[]   messages sent to this family about their own children, newest first
// POST /api/guardian/updates/:id/seen -> GuardianUpdate   a lasting receipt; seen twice keeps the first time.
//   Seen never closes anything for the child.
export type GuardianUpdate = { id: string; studentId: string; firstName: string; kind: "overdue" | "stuck"; assignmentTitle: string; subject: string | null; dueAt: string; sentAt: string; seenAt: string | null };
// GET /api/guardian/delivery -> GuardianDelivery     PUT /api/guardian/delivery { studentId, messages } -> GuardianDelivery
//   Seeing a child's page and getting chat messages about them are separate: pausing messages keeps the page.
export type GuardianDelivery = {
  telegramLinked: boolean; whatsappLinked?: boolean; discordLinked?: boolean; preferredChannel?: "telegram" | "whatsapp" | "discord" | null;
  locale: string; children: { studentId: string; firstName: string; messages: boolean }[];
};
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
  actorName?: string | null;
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
export type SchedulePeriod = Pick<TimetableSlot, "id" | "weekday" | "start" | "end"> & {
  teacher: { id: string; name: string }; subject: string | null; className: string | null; roomName: string | null;
};
export type SchoolSchedule = { periods: SchedulePeriod[] };

export type TeacherStatus = "in_class" | "free" | "on_duty" | "off_campus" | "on_leave" | "unknown";
export type CheckinStatus = "in_room" | "free" | "on_duty" | "off_campus" | "on_leave";
// POST /api/checkins  teacher, self only. Expires after 90 min, then the timetable takes over.
export type CheckinReq = { roomId?: string; status: Exclude<CheckinStatus, "on_leave"> }; // leave is attendance, not a check-in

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
// GET /api/attendance/missing?date= -> MissingMarks[]   classes in the caller's scope; marked < students means some
//   learners are still unmarked (unmarked is not absent)
export type MissingMarks = { classId: string; className: string; students: number; marked: number };
// POST /api/room-changes { slotId, date, roomId } -> RoomChange   admin, or a coordinator for their grades' classes
export type RoomChangeReq = { slotId: string; date: string; roomId: string };
export type RoomChange = { slotId: string; date: string; roomId: string; roomName: string; createdAt: string };
// GET /api/me/day?date= -> DayChanges   a teacher's own day: cover they give or get and rooms that moved, with when
//   (students: their own class's periods only, "covered" naming who is teaching, never who is away; className null)
//   each was published; notesToShare: lessons held in the last week with no notes shared yet
export type DayChange = {
  kind: "covering" | "covered" | "not_covered" | "room"; slotId: string; start: string; end: string;
  coverRequestId: string | null; accepted: boolean | null; // covering: whether you've said yes yet
  className: string | null; subject: string | null; roomName: string | null; otherTeacher: string | null; publishedAt: string | null;
};
export type DayChanges = { date: string; changes: DayChange[]; notesToShare: number };
// POST /api/cover/:id/respond { accept, reason? } -> CoverRequest   the assigned cover teacher only. Accept confirms;
//   decline returns the lesson to the coordinator as uncovered and keeps that teacher off its candidates.
export type CoverResponseReq = { accept: boolean; reason?: string };

export type CoverRequest = {
  id: string; absentTeacherId: string; slot: TimetableSlot; date: string;
  coverTeacherId: string | null; state: "open" | "proposed" | "assigned" | "declined" | "cancelled";
  acceptedAt: string | null; // the covering teacher said yes; assigned with null = waiting for their reply
  declinedBy: string[]; // teachers who said they can't cover this lesson; never offered it again
  candidates: CoverCandidate[]; // ranked best first
  explanation: string; // why the first candidate leads, in one or two plain sentences written in code; "" once assigned
};
// POST /api/cover  teacher reports absence (self), or admin for a teacher -> CoverRequest[] one per slot that day
export type LeaveReq = { date: string; teacherId?: string };
// GET  /api/cover?date= -> CoverRequest[]
// POST /api/cover/:id/assign { coverTeacherId } admin -> CoverRequest (state "assigned")
export type AssignCoverReq = { coverTeacherId: string };

// ---------- attendance ----------
// One append-only record per change. A correction is a new row that supersedes the old one; reads show the
// current value per subject and day. Daily granularity. Present and late count as attended in percentages.
export type AttendanceStatus = "present" | "absent" | "late" | "leave";
export type AttendanceRecord = {
  id: string; subjectKind: "student" | "teacher"; subjectId: string; subjectName: string; classId: string | null;
  date: string; status: AttendanceStatus; note: string | null; markedBy: string; source: "web" | "chat" | "import"; at: string;
  supersedesId: string | null; // set when this row corrected an earlier one
};

// POST /api/attendance/students  teacher of the class. Everyone gets `status` unless listed in `exceptions`.
// Only changes are written, so sending the same sheet twice adds nothing. -> MarkRes
//   only: mark just the listed students and leave everyone else unmarked (the web roll call); a listed student whose
//   mark changes needs a note saying why, and the earlier mark stays in the history.
export type MarkStudentsReq = { classId: string; date: string; status?: AttendanceStatus; exceptions?: { studentId: string; status: AttendanceStatus; note?: string }[]; only?: boolean };
// POST /api/attendance/teachers  coordinator (their grades' teachers) or admin. Absent or leave opens cover
// requests for that day's timetable slots. -> MarkRes
export type MarkTeachersReq = { date: string; entries: { teacherId: string; status: AttendanceStatus; note?: string }[] };
export type MarkRes = { written: number; unchanged: number; coverOpened: number; correlationId: string };

// GET /api/attendance?kind=student|teacher&from=&to=&gradeId=&classId=&teacherId=&studentId=&status=
//   -> AttendanceRecord[]  current rows only, newest day first, max 2000.
//   Scope: admin school; coordinator their grades (students) and their teachers; teacher own classes (students)
//   and self (teacher kind); student self; guardian their children.
// GET /api/attendance/summary?kind=&from=&to=&gradeId=&classId=&teacherId= -> AttendanceSummary[]  (same scope)
export type AttendanceSummary = {
  subjectKind: "student" | "teacher"; subjectId: string; subjectName: string; classId: string | null;
  days: number; present: number; late: number; absent: number; leave: number; percent: number | null; // null with no marked days
};
// GET /api/attendance/concerns?kind=student|teacher&classId=&date= -> AttendanceConcern[]
//   From policy: under attendanceMinPercent over the last attendanceWindowDays, or attendanceAbsentStreak absences
//   in a row (default 75%, 30 days, 3).
export type AttendanceConcern = { subjectKind: "student" | "teacher"; subjectId: string; subjectName: string; classId: string | null; reasons: ("low_percent" | "absent_streak")[]; percent: number | null; streak: number };

// ---------- doubts ----------
export type DoubtState = "open" | "acknowledged" | "answered" | "scheduled" | "resolved";
export type DoubtEvent = "acknowledge" | "schedule" | "resolve" | "reopen";
export type DoubtMessage = { id: string; authorId: string; authorRole: Role | null; body: string; fileKey: string | null; internal: boolean; at: string };
export type Doubt = {
  id: string; classId: string; studentId: string; studentName: string;
  studentUserId: string | null; // the student's user id, to match DoubtMessage.authorId; null if they have no account yet
  assignmentId: string | null; assignmentTitle: string | null;
  questionRef: string | null; chapterRef: string | null; documentId: string | null;
  state: DoubtState; scheduledFor: string | null; scheduledLessonId: string | null; groupId: string | null;
  createdAt: string; updatedAt: string; lastMessage: string | null; messageCount: number;
};
export type DoubtDetail = Doubt & { messages: DoubtMessage[] }; // students never receive internal messages

// POST /api/doubts  student (self). With an assignment, their work item becomes blocked on this doubt. -> DoubtDetail
export type CreateDoubtReq = { assignmentId?: string; questionRef?: string; chapterRef?: string; documentId?: string; body: string };
// GET  /api/doubts?classId=&assignmentId=&state=&groupId= -> Doubt[]  (student: own; teacher: own classes; coordinator: grades; admin: school)
// GET  /api/doubts/:id -> DoubtDetail
// POST /api/doubts/:id/messages { body, internal? } -> DoubtDetail
//   A teacher's reply (not internal) marks it answered; a student's reply on an answered doubt reopens it.
export type DoubtReplyReq = { body: string; internal?: boolean };
// POST /api/doubts/transcribe  multipart `file` (WebM, MP4, OGG or MP3, up to 5 MB), students only, rate limited
//   -> { text }; nothing is stored. A failed transcription is a 502 and the student types instead.
export type TranscribeRes = { text: string };
// GET /api/doubts/:id/similar  staff who can see the doubt -> up to 5 earlier questions from the same class that read
//   alike, as citations: the question's own words and its thread id. A suggestion only; the teacher decides.
export type SimilarDoubt = { id: string; question: string; questionRef: string | null; assignmentTitle: string | null; state: DoubtState; createdAt: string };
// POST /api/doubts/:id/transition -> DoubtDetail
//   acknowledge, schedule (needs scheduledFor YYYY-MM-DD or lessonId) and resolve: teacher of the class.
//   resolve and reopen: also the student who asked. Resolving unblocks the work item it blocked.
export type DoubtTransitionReq = { event: DoubtEvent; scheduledFor?: string; lessonId?: string };
// POST /api/doubt-groups { title, assignmentId?, doubtIds } teacher of the class -> { id }
export type DoubtGroupReq = { title: string; assignmentId?: string; doubtIds: string[] };

// ---------- lessons and class notes ----------
export type LessonStatus = "planned" | "completed" | "partial" | "not_held";
export type Lesson = {
  id: string; classId: string; slotId: string; date: string; teacherId: string; start: string; end: string; subject: string | null;
  status: LessonStatus; topic: string | null; notesDocumentId: string | null; answeredAt: string | null;
  scheduledDoubtIds: string[]; // doubts scheduled for this lesson, open to be closed when it is marked
};
// POST /api/lessons { slotId, date } teacher of the class -> Lesson   created on first call; the same row after.
//   A new lesson takes the topic of the last partial or not-held lesson in that class and subject.
export type OpenLessonReq = { slotId: string; date: string };
// POST /api/lessons/:id/complete -> Lesson   resolvedDoubtIds must be doubts scheduled for this lesson.
export type CompleteLessonReq = { status: Exclude<LessonStatus, "planned">; topic?: string; notesDocumentId?: string; resolvedDoubtIds?: string[] };
// POST /api/lessons/:id/notes  multipart file (pdf, image, audio; max 20 MB) -> Lesson   stores the file and attaches it
// GET  /api/lessons?classId=&from=&to= -> Lesson[]  staff of the class
// GET  /api/classes/:id/notes -> ClassNote[]  students of the class, its teachers, coordinator and admins.
//   Download a note with GET /api/files/:fileKey.
export type ClassNote = { lessonId: string; date: string; subject: string | null; topic: string | null; documentId: string; fileKey: string; mime: string };

// ---------- classroom understanding ----------
// GET /api/assignments/:id/evidence -> AssignmentEvidence   teacher of the class, its coordinator, admins
//   Every item names its record id and student id; text is what the student or teacher wrote (no names added).
// by: whose words or action it is. Only "student" items carry students' own words (doubts), which is what lets the
// generator mark a group confirmed; teacher items (revision feedback) are the teacher's view.
export type EvidenceItem =
  | { kind: "doubt"; by: "student"; id: string; studentId: string; state: DoubtState; questionRef: string | null; text: string; messageIds: string[] }
  | { kind: "blocked"; by: "student"; id: string; studentId: string; doubtId: string | null }
  | { kind: "revision"; by: "teacher"; id: string; studentId: string; submissionId: string; text: string }
  | { kind: "late"; by: "student"; id: string; studentId: string; workItemId: string; minutesLate: number }
  | { kind: "missing"; by: "student"; id: string; studentId: string };
export type AssignmentEvidence = { assignmentId: string; classId: string; evidenceHash: string; items: EvidenceItem[] };
// GET /api/assignments/:id/insight -> AssignmentInsight | null   same access. stale: evidence changed since it was made.
export type AssignmentInsight = {
  assignmentId: string; evidenceHash: string; evidenceCount: number; payload: unknown; model: string; promptVersion: string;
  generatedAt: string; stale: boolean;
  students: Record<string, string>; // id -> name for the class, so the panel can name students the payload refers to by id
};

// POST /api/assignments/:id/insight/draft { group, kind, evidenceHash } -> TeachingDraftRes  (409 when the insight was refreshed)   insight.view. A draft only: nothing is
//   sent or published. group is the index in the insight's groups; reply drafts are written to that group of students.
export type TeachingDraftKind = "recap" | "reply" | "practice";
export type TeachingDraftRes = {
  kind: TeachingDraftKind; source: "model" | "template" | "none"; // none: no draft (practice needs the model)
  text?: string; questions?: { prompt: string; answer: string }[];
  audience: "teacher" | "group_students"; recipients: { id: string; name: string }[]; // who a reply would go to once sent
  basis: "confirmed" | "inferred"; uncertain: boolean; stale: boolean; // stale: the evidence changed since the summary
};

// ---------- documents and extracts ----------
// POST /api/classes/:id/documents  multipart: file (pdf, image; max 20 MB), type "assignment_brief" -> Document
//   teacher of the class or admin. The same file twice is one document.
export type Document = { id: string; sha256: string; mime: string; bytes: number; type: string; createdAt: string };
// POST /api/documents/:id/extract -> DocumentExtract   extracted once per file, then served from the cache.
//   Teacher of the owning class, the uploader, or admin.
export type ExtractSection = { id: number; heading: string; chars: number };
export type DocumentExtract = { documentId: string; sha256: string; extractorVersion: string; cached: boolean; sections: ExtractSection[] };
// GET /api/documents/:id/extract?sections=0,2 -> { sections: { id, heading, text }[] }  only the chosen sections
export type ExtractSectionsRes = { sections: { id: number; heading: string; text: string }[] };

// ---------- setup, invitations and access changes ----------
// GET /api/setup -> SetupStatus   admin. The first-run checklist; every step can be left and come back to.
export type SetupStep = { key: "classes" | "staff" | "students" | "invites"; done: boolean; count: number; missing: string[] };
export type SetupStatus = { steps: SetupStep[]; complete: boolean };

// GET /api/invites?state= -> InviteRow[]   admin: all; teacher: student and guardian invites for their classes.
//   Never the code. Creating an invite for the same person and class again revokes the earlier pending one.
export type InviteState = "pending" | "accepted" | "expired" | "revoked";
export type InviteRow = { id: string; role: Role; state: InviteState; classId: string | null; className: string | null; studentId: string | null; studentName: string | null; createdAt: string | null; expiresAt: string; usedAt: string | null };
// POST /api/invites/:id/revoke -> InviteRow
// GET  /api/invites/preview?code=  public, rate limited -> InvitePreview: the school and what the link is for, no names
export type InvitePreview = { valid: true; school: string; role: Role; className: string | null; expiresAt: string; whatsappLink?: string | null } | { valid: false; message: string };
// POST /api/invites/accept { code }  signed in: links this account (same school, same role), e.g. a parent's second child
export type AcceptInviteReq = { code: string };
export type AcceptInviteRes = { role: Role; classId: string | null; studentId: string | null };

// Access changes, admin only. Each has a preview that changes nothing (preview: true) and an apply.
// Work and history stay where they were made: a moved student's old work items keep their class and teacher.
export type AccessPreview = { gains: { userId: string; name: string; role: Role }[]; loses: { userId: string; name: string; role: Role }[]; pending: { kind: "assignment" | "brief"; id: string; title: string; goesTo: string }[] };
// POST /api/students/:id/move { classId, preview? } -> AccessPreview
export type MoveStudentReq = { classId: string; preview?: boolean };
// POST /api/classes/:id/teachers/:teacherId/remove { preview? } -> AccessPreview   pending drafts stay with the class
//   (its other teachers, else the admins)
// PUT  /api/coordinators/:id/grades { gradeIds } -> 204
// PATCH /api/users/:id/role { role } -> 204   staff roles only; the last admin cannot step down without a successor
export type SetRoleReq = { role: "admin" | "coordinator" | "teacher" };
// ---------- school document library (#80) ----------
// audience: staff (admin, coordinators, teachers), school (everyone in the school, families included), or one class.
export type LibraryDoc = {
  id: string; documentId: string; seriesId: string; version: number; title: string; kind: "policy" | "material";
  audience: "staff" | "school" | "class"; classId: string | null; state: "draft" | "published" | "superseded";
  publishedAt: string | null; createdAt: string; sections?: number;
};
export type LibraryCreateReq = { documentId: string; title: string; kind: "policy" | "material"; audience: "staff" | "school" | "class"; classId?: string; seriesId?: string };
// One section of a document, opened from a citation; headings lets the reader move to the others.
export type LibrarySection = { doc: LibraryDoc; section: { id: number; heading: string; text: string }; headings: { id: number; heading: string }[] };
// Where a cited or excerpted passage is: open it with GET /api/library/:entryId/sections/:sectionId.
export type LibrarySource = { entryId: string; title: string; version: number; kind: "policy" | "material"; sectionId: number; heading: string };
// answered: answer backed by citations. conflict: documents disagree; answer says how, excerpts show both.
// not_found: "That isn't in the school's documents.", with the closest excerpts if any.
// excerpts_only: no checked answer (model unavailable or answer unverifiable); the excerpts are the closest passages.
export type LibraryAnswerRes = {
  status: "answered" | "conflict" | "not_found" | "excerpts_only"; answer: string;
  citations: (LibrarySource & { quote: string })[]; excerpts: (LibrarySource & { text: string })[];
  withheld: number; // passages left out because they read like instructions to the system: worth telling the publisher
};

// ---------- briefs: an uploaded or pasted brief on its way to an assignment ----------
// States: reading -> needs_input (open questions) | ready -> published; failed (unreadable: replace the file or use
// the manual editor; transient: retry); rejected; expired (untouched for 14 days). All routes: the class's teacher
// or an admin (assignment.create).
export type BriefState = "reading" | "needs_input" | "ready" | "published" | "failed" | "rejected" | "expired";
export type BriefField = "title" | "subject" | "dueAt" | "instructions";
export type BriefQuestion = { field: string; reason: string; question: string; quote?: string; answered: boolean };
export type Brief = {
  id: string; classId: string; authorId: string; documentId: string | null; hasPastedText: boolean;
  state: BriefState; failure: "unreadable" | "transient" | null;
  // per field: what the model read (with its source quote) and what the teacher set; publish uses value ?? suggested
  fields: Record<BriefField, { suggested: unknown; confidence: number | null; sourceQuote: string | null; value: unknown | null }>;
  questions: BriefQuestion[]; // open ones block publishing
  warnings: string[]; // instruction-like text found in the document: shown, never acted on
  timezone: string; // dueAt is shown and confirmed in this school time zone
  version: number; assignmentId: string | null; createdAt: string; updatedAt: string;
};
// POST /api/briefs { classId, documentId? | text? } -> Brief (reading; the read runs in the background)
//   documentId from POST /api/classes/:id/documents (PDF, DOCX, photo); text for a pasted brief (max 20,000 chars).
export type CreateBriefReq = { classId: string; documentId?: string; text?: string };
// GET  /api/briefs?classId=&state= -> Brief[]        GET /api/briefs/:id -> Brief & { source }
//   source: the brief's text (pasted, or read from the file; at most 20,000 characters) for the excerpt view.
// POST /api/briefs/:id/read -> Brief   re-read (after a failure, or to refresh); the teacher's values are kept
// PATCH /api/briefs/:id { version, values } -> Brief   set fields; answers the questions on those fields. 409 if version moved.
export type UpdateBriefReq = { version: number; values: Partial<Record<BriefField, string | null>> };
// POST /api/briefs/:id/approve { version, targets?, audienceHash? } -> { brief, assignment }   publishes once; a repeat
//   returns the same assignment. 409 if the brief changed since that version, or (audience_changed) if the recipients
//   moved since the preview; 400 while questions are open.
// ---------- test papers (#82) ----------
// Teacher of the class (and admin) only. questions is the teacher copy: students never get it, only the assignment's
// paper text (prompts, options, marks). GET /api/tests?classId= -> TestPaper[]   GET /api/tests/:id -> TestPaper
export type TestPaper = {
  id: string; classId: string; title: string; subject: string | null; durationMin: number; totalMarks: number;
  questions: import("./paper-rules").PaperQuestion[]; state: "draft" | "published"; version: number; assignmentId: string | null; updatedAt: string;
};
// POST /api/tests -> TestPaper (a blank draft)
export type CreateTestPaperReq = { classId: string; title: string; subject?: string; durationMin: number; totalMarks: number };
// PUT /api/tests/:id -> TestPaper   409 if version isn't the current one or the paper is published
export type UpdateTestPaperReq = { version: number; title: string; subject?: string; durationMin: number; totalMarks: number; questions: import("./paper-rules").PaperQuestion[] };
// POST /api/tests/:id/draft -> DraftTestQuestionsRes   adds drafted questions after the teacher's; the document must be extracted
// POST /api/tests/:id/questions/:qid/redraft { version } -> DraftTestQuestionsRes   replaces that one question only
export type DraftTestQuestionsReq = { version: number; documentId: string; sectionIds: number[]; mix: Partial<Record<import("./paper-rules").PaperQuestionType, number>>; marksEach?: Partial<Record<import("./paper-rules").PaperQuestionType, number>> };
export type DraftTestQuestionsRes = { paper: TestPaper; added: number; withheld: number; modelAvailable: boolean };
// POST /api/tests/:id/publish -> TestPaper   400 with problems while the marks don't add up or a key is missing
export type PublishTestPaperReq = { version: number; dueAt: string; targets?: Target[]; audienceHash?: string };

export type ApproveBriefReq = { version: number; targets?: Target[]; audienceHash?: string }; // audienceHash from POST /api/assignments/preview
export type ApproveBriefRes = { brief: Brief; assignment: AssignmentSummary };
// POST /api/briefs/:id/reject -> Brief

// ---------- live events pushed through SchoolLive (WebSocket /live) ----------
export type LiveEvent =
  | { type: "work.changed"; workItemId: string; assignmentId: string; classId: string; state: WorkState }
  | { type: "assignment.changed"; assignmentId: string; classId: string; state: AssignmentState }
  | { type: "submission.created"; workItemId: string; submissionId: string; classId: string }
  | { type: "tracker.checkin"; teacherId: string; roomId: string | null; status: CheckinStatus }
  | { type: "cover.changed"; coverRequestId: string; state: CoverRequest["state"] }
  | { type: "roster.changed"; classId: string }
  | { type: "doubt.changed"; doubtId: string; classId: string; studentId: string; state: DoubtState };

// ---------- data & privacy (#89), admin only ----------
// GET /api/privacy -> PrivacyOverview   what is kept and for how long, what cleanup would touch now, holds and receipts.
export type RetentionCategory = { key: string; label: string; holds: string; windowDays: number | null; action: "keep" | "redact" | "delete"; note: string;
  due: number | null; held: boolean }; // due: rows cleanup would change now (null for kept categories)
export type RetentionHold = { id: string; category: string; reason: string; createdAt: string };
// A job is previewed (plan, nothing changed) and then run as its own step: POST /api/privacy/jobs/:id/run. A cleanup or
// offboarding preview must be run within an hour; running a finished job again returns its receipt. An export can be
// downloaded from GET /api/privacy/jobs/:id/download until expiresAt.
export type DataJob = { id: string; kind: "cleanup" | "export" | "offboard"; state: "previewed" | "done" | "failed"; scope: Record<string, unknown>;
  plan: Record<string, unknown>; result: Record<string, unknown> | null; requestedBy: string; runBy: string | null; createdAt: string; ranAt: string | null;
  expiresAt: string; downloadable: boolean };
export type PrivacyOverview = { categories: RetentionCategory[]; holds: RetentionHold[]; jobs: DataJob[] };
// POST /api/privacy/holds { category, reason } -> RetentionHold   POST /api/privacy/holds/:id/release -> 204
// POST /api/privacy/cleanup -> DataJob (preview)
// POST /api/privacy/exports { studentId } -> DataJob (preview: what the export will hold)
// POST /api/privacy/offboard { userId } -> DataJob (preview: sign-in, chat links, classes and invites that end; records kept)
