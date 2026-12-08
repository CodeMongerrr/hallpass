// The real API, mapped onto the store's shapes so screens don't care where data came from.
// Contract: apps/app/worker/api/types.ts (Backend). Anything with no endpoint yet is listed in MISSING.
import type * as T from "../../worker/api/types";
import { api } from "./api";
import { schoolDate } from "./tracker";
import type { AttendanceConcern, AttendanceRecord, ClassNote, CompleteLessonReq, Lesson, CreateDoubtReq, Doubt, DoubtDetail, DoubtEvent, MarkRes, MarkStudentsReq, MarkTeachersReq } from "../mocks/types";
import { schoolDays } from "./attendance";
import type { Assignment, AuditEvent, ClassRow, Feedback, Me, Room, Student, Submission, Teacher, TimetableSlot, WorkItem } from "../mocks/types";

/** Screens whose data has no endpoint yet. They show a "not connected yet" state outside demo mode. */
export const MISSING = {
  proposals: "GET /api/proposals (parsed briefs waiting for review)",
  policy: "GET/POST /api/policies",
  cost: "GET /api/costs (model spend per day)",
  pause: "POST /api/school/pause",
  digest: "PATCH /api/me/digest (parent digest settings)",
  roster: "a roster file upload that returns rows for /classes/:id/roster/preview",
} as const;
export type Missing = keyof typeof MISSING;

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Date.now());
const initials = (name: string) => name.replace(/^(Ms|Mr|Mrs|Dr)\.?\s+/i, "").split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
const weekday = () => ((new Date().getDay() + 6) % 7) + 1; // 1 = Monday

export function toMe(m: T.Me): Me {
  return { userId: m.user.id, schoolId: m.school.id, role: m.user.role, name: m.user.name, locale: m.user.locale, email: m.user.email ?? undefined, schoolName: m.school.name, timezone: m.school.timezone, dutyStart: m.school.dutyStart, dutyEnd: m.school.dutyEnd, classIds: m.classIds, studentId: m.studentId, childIds: m.childIds };
}

export async function signIn(email: string, password: string): Promise<Me> {
  await api("/api/auth/sign-in/email", { method: "POST", body: { email, password } });
  return toMe(await api<T.Me>("/api/me"));
}
export const signOut = () => api("/api/auth/sign-out", { method: "POST", body: {} }).catch(() => undefined);
/** The signed-in person, or null when there is no session. */
export async function whoAmI(): Promise<Me | null> {
  try { return toMe(await api<T.Me>("/api/me")); } catch (e) { if ((e as { status?: number }).status === 401) return null; throw e; }
}

const subjectOf = (s: string | null) => s ?? "Other";

/** Everything the signed-in person may see, in store shape. */
export async function loadSchool(me: Me) {
  const staff = me.role === "admin" || me.role === "coordinator" || me.role === "teacher";
  const assignments: Assignment[] = [], workItems: WorkItem[] = [], submissions: Submission[] = [], feedback: Feedback[] = [];
  let students: Student[] = [], classes: ClassRow[] = [], teachers: Teacher[] = [], audit: AuditEvent[] = [];
  let rooms: Room[] = [], buildings: T.Building[] = [], timetable: TimetableSlot[] = [], coverRequests: T.CoverRequest[] = [];
  let attendance: AttendanceRecord[] = [], attendanceConcerns: AttendanceConcern[] = [], doubts: Doubt[] = [], lessons: Lesson[] = [], classNotes: ClassNote[] = [];

  if (staff) {
    const [cls, grades, tlist, summaries, ev, rm, bl, tt] = await Promise.all([
      api<T.ClassSummary[]>("/api/classes"), api<T.Grade[]>("/api/grades"), api<T.Teacher[]>("/api/teachers"),
      api<T.AssignmentSummary[]>("/api/assignments"), api<T.AuditEvent[]>("/api/audit?limit=200").catch(() => []),
      api<T.Room[]>("/api/rooms"), api<T.Building[]>("/api/buildings"), api<T.TimetableSlot[]>(`/api/timetable?weekday=${weekday()}`),
    ]);
    // Teachers may read only their own classes' rosters.
    const mine = (c: T.ClassSummary) => me.role === "admin" || (me.classIds ?? []).includes(c.id);
    const roster = await Promise.all(cls.map((c) => (mine(c) ? api<T.Student[]>(`/api/classes/${c.id}/students`) : Promise.resolve([] as T.Student[]))));
    // shortcut: one GET per assignment for its work items; fine for one school, add a bulk endpoint if it grows.
    const details = await Promise.all(summaries.filter((a) => a.state === "published").map((a) => api<T.AssignmentDetail>(`/api/assignments/${a.id}`)));
    students = roster.flat().map((s) => ({ id: s.id, classId: s.classId, name: s.name, linked: s.linked, guardianIds: [] }));
    classes = cls.map((c, i) => ({
      id: c.id, name: c.name, grade: grades.find((g) => g.id === c.gradeId)?.name ?? "", joinCode: c.joinCode ?? "",
      studentCount: c.studentCount, linkedCount: (roster[i] ?? []).filter((s) => s.linked).length, telegramLinked: undefined,
      teacherIds: c.teachers.map((t) => t.id),
    }));
    teachers = tlist.map((t) => ({
      id: t.id, name: t.name, initials: initials(t.name), buildingId: "",
      subjects: [...new Set(cls.flatMap((c) => c.teachers.filter((x) => x.id === t.id && x.subject).map((x) => x.subject!)))], coverThisWeek: 0,
    }));
    // shortcut: the API has no createdBy yet; a teacher owns everything in their own classes, otherwise guess by subject.
    const teacherFor = (a: T.AssignmentSummary) => {
      if (me.role === "teacher" && (me.classIds ?? []).includes(a.classId)) return me.userId;
      const c = cls.find((x) => x.id === a.classId);
      return (c?.teachers.find((t) => t.subject === a.subject) ?? c?.teachers[0])?.id ?? "";
    };
    for (const a of summaries) {
      const d = details.find((x) => x.id === a.id);
      assignments.push({ id: a.id, classId: a.classId, subject: subjectOf(a.subject), title: a.title, instructions: d?.instructions ?? "", dueAt: ms(a.dueAt), state: a.state, createdBy: teacherFor(a) });
      for (const w of d?.work ?? []) {
        workItems.push({ id: w.id, assignmentId: a.id, studentId: w.studentId, state: w.state, blockedReason: w.blockedReason ?? undefined, lastActivityAt: ms(w.lastActivityAt) });
        if (!students.some((s) => s.id === w.studentId)) students.push({ id: w.studentId, classId: a.classId, name: w.studentName, linked: true, guardianIds: [] });
      }
    }
    audit = ev.map((e) => ({
      id: e.id, correlationId: e.correlationId, at: ms(e.at), actorKind: e.actorKind,
      actorName: e.actorId ? (tlist.find((t) => t.id === e.actorId)?.name ?? e.actorId) : e.actorKind,
      action: e.action, resource: e.resourceKind ? `${e.resourceKind}:${e.resourceId ?? ""}` : undefined, outcome: e.outcome,
      detail: e.detail == null ? undefined : typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail),
    }));
    rooms = rm; buildings = bl;
    coverRequests = await remote.cover(today(me.timezone)).catch(() => []);
    // Attendance for the last 30 school days, current rows only; concerns are worked out on the server.
    const to = today(me.timezone), from = schoolDays(to, 30)[0]!;
    const kinds: ("student" | "teacher")[] = me.role === "teacher" ? ["student"] : ["student", "teacher"];
    const [rows, concerns] = await Promise.all([
      Promise.all(kinds.map((k) => api<AttendanceRecord[]>(`/api/attendance?kind=${k}&from=${from}&to=${to}`).catch(() => []))).then((x) => x.flat()),
      api<AttendanceConcern[]>("/api/attendance/concerns?kind=student").catch(() => []),
    ]);
    attendance = rows; attendanceConcerns = concerns;
    doubts = await api<Doubt[]>("/api/doubts").catch(() => []);
    // Today's lessons in the classes this person teaches (lessons exist once a teacher answers a slot).
    if (me.role === "teacher") lessons = (await Promise.all((me.classIds ?? []).map((id) => api<Lesson[]>(`/api/lessons?classId=${id}&from=${to}&to=${to}`).catch(() => [])))).flat();
    timetable = tt.map((s) => ({ ...s, classId: s.classId ?? undefined, subject: s.subject ?? undefined }));
  } else {
    if (me.role === "student") {
      doubts = await api<Doubt[]>("/api/doubts").catch(() => []);
      const classId = me.classIds?.[0];
      if (classId) classNotes = await api<ClassNote[]>(`/api/classes/${classId}/notes`).catch(() => []);
    }
    // Students see their own work; guardians each opted-in child's (no feedback text for guardians).
    // Parents get names and classes from their own parent-safe endpoint, never from staff views.
    const children = me.role === "guardian" ? await api<T.GuardianChild[]>("/api/guardian/children") : [];
    const ids = me.role === "student" ? (me.studentId ? [me.studentId] : []) : children.map((c) => c.studentId);
    for (const c of children) if (!classes.some((x) => x.id === c.classId)) classes.push({ id: c.classId, name: c.className, grade: "", joinCode: "", studentCount: 0, linkedCount: 0, teacherIds: [] });
    const lists = await Promise.all(ids.map((sid) => api<T.StudentWork[]>(`/api/students/${sid}/work`)));
    for (const [i, list] of lists.entries()) {
      const sid = ids[i]!;
      const child = children[i];
      const name = me.role === "student" ? me.name : child?.firstName ?? "Your child";
      students.push({ id: sid, classId: child?.classId ?? "", name, linked: true, guardianIds: me.role === "guardian" ? [me.userId] : [] });
      for (const w of list) {
        if (!assignments.some((a) => a.id === w.assignmentId)) assignments.push({ id: w.assignmentId, classId: "", subject: subjectOf(w.subject), title: w.title, instructions: "", dueAt: ms(w.dueAt), state: "published", createdBy: "" });
        workItems.push({ id: w.workItemId, assignmentId: w.assignmentId, studentId: sid, state: w.state, lastActivityAt: Date.now() });
        // Feedback arrives without its submission; give each a stand-in so history can show it.
        (w.feedback ?? []).forEach((f, j) => {
          const subId = `${w.workItemId}_fb${j}`;
          submissions.push({ id: subId, workItemId: w.workItemId, attempt: j + 1, at: ms(f.at), kind: "text" });
          feedback.push({ id: subId, submissionId: subId, teacherId: "", decision: f.decision, body: f.body, at: ms(f.at) });
        });
      }
    }
  }
  return {
    school: { id: me.schoolId, name: me.schoolName ?? "", timezone: me.timezone ?? "Asia/Kolkata", agentPaused: false, dutyStart: me.dutyStart, dutyEnd: me.dutyEnd },
    classes, teachers, students, assignments, workItems, submissions, feedback, audit,
    rooms, buildings: buildings.map((b) => ({ id: b.id, name: b.name })), timetable, coverRequests, attendance, attendanceConcerns, doubts, lessons, classNotes,
    // No endpoints yet: empty, and the screens say so.
    proposals: [], policies: [], costDays: [], checkins: [], guardians: [],
  };
}

// ---------- writes (each followed by a reload of the school) ----------
/** Steps already done for a multi-step write, by Idempotency-Key, so a retry resumes. */
export const progress = new Map<string, { id?: string; submitted?: boolean; gradeId?: string }>();
const WORK_EVENT = { in_progress: "progress", blocked: "stuck", completed: "complete", revision_requested: "request_revision" } as const;

export const remote = {
  moveWork: (idemKey: string, workItemId: string, to: keyof typeof WORK_EVENT, reason?: string) =>
    api(`/api/work/${workItemId}/transition`, { method: "POST", idemKey, body: { event: WORK_EVENT[to], reason } }),
  submitWork: (idemKey: string, workItemId: string, sub: { text?: string; file?: File | null }) => {
    const form = new FormData();
    if (sub.text) form.append("text", sub.text);
    if (sub.file) form.append("file", sub.file);
    return api(`/api/work/${workItemId}/submissions`, { method: "POST", idemKey, body: form });
  },
  giveFeedback: (idemKey: string, submissionId: string, decision: "revision" | "complete", body: string) =>
    api(`/api/submissions/${submissionId}/feedback`, { method: "POST", idemKey, body: { decision, body } }),
  /** Create, then submit and approve: a teacher publishing for their own class. Work items appear on approve. */
  // The server doesn't honour Idempotency-Key yet, so a retry of the same submit resumes where it stopped
  // instead of creating a second draft. Progress is kept per key.
  async createAssignment(idemKey: string, { studentIds: _, ...a }: { classId: string; subject: string; title: string; instructions: string; dueAt: number; targets?: T.Target[]; audienceHash?: string; studentIds?: string[] }) {
    const p = progress.get(idemKey) ?? {};
    progress.set(idemKey, p);
    p.id ??= (await api<T.AssignmentSummary>("/api/assignments", { method: "POST", idemKey, body: { ...a, dueAt: new Date(a.dueAt).toISOString() } })).id;
    if (!p.submitted) { await api(`/api/assignments/${p.id}/transition`, { method: "POST", idemKey: `${idemKey}:submit`, body: { event: "submit" } }); p.submitted = true; }
    await api(`/api/assignments/${p.id}/transition`, { method: "POST", idemKey: `${idemKey}:approve`, body: { event: "approve" } });
    progress.delete(idemKey);
    return p.id;
  },
  checkin: (idemKey: string, c: { roomId?: string; status: T.CheckinStatus }) => api("/api/checkins", { method: "POST", idemKey, body: c }),
  assignCover: (idemKey: string, coverRequestId: string, coverTeacherId: string) =>
    api<T.CoverRequest>(`/api/cover/${coverRequestId}/assign`, { method: "POST", idemKey, body: { coverTeacherId } }),
  reportLeave: (idemKey: string, date: string, teacherId?: string) => api<T.CoverRequest[]>("/api/cover", { method: "POST", idemKey, body: { date, teacherId } }),
  /** Only the changes go up; the server skips marks that match what it already has. */
  markStudents: (idemKey: string, r: MarkStudentsReq) => api<MarkRes>("/api/attendance/students", { method: "POST", idemKey, body: r }),
  markTeachers: (idemKey: string, r: MarkTeachersReq) => api<MarkRes>("/api/attendance/teachers", { method: "POST", idemKey, body: r }),
  raiseDoubt: (idemKey: string, r: CreateDoubtReq) => api<DoubtDetail>("/api/doubts", { method: "POST", idemKey, body: r }),
  doubt: (id: string) => api<DoubtDetail>(`/api/doubts/${id}`),
  replyDoubt: (idemKey: string, id: string, body: string, internal: boolean) => api<DoubtDetail>(`/api/doubts/${id}/messages`, { method: "POST", idemKey, body: { body, internal } }),
  /** One explanation for several doubts: groups them, then replies in each student's own thread. */
  async answerTogether(idemKey: string, doubtIds: string[], title: string, body: string, assignmentId?: string) {
    await api("/api/doubt-groups", { method: "POST", idemKey: `${idemKey}:group`, body: { title, assignmentId, doubtIds } });
    for (const id of doubtIds) await api(`/api/doubts/${id}/messages`, { method: "POST", idemKey: `${idemKey}:${id}`, body: { body, internal: false } });
  },
  transitionDoubt: (idemKey: string, id: string, event: DoubtEvent, scheduledFor?: string) => api<DoubtDetail>(`/api/doubts/${id}/transition`, { method: "POST", idemKey, body: { event, scheduledFor } }),
  /** Open (or find) the slot's lesson, upload notes if any, then complete it. Retries reuse what exists. */
  async completeLesson(idemKey: string, l: Lesson, r: CompleteLessonReq, file?: File | null) {
    const open = await api<Lesson>("/api/lessons", { method: "POST", idemKey: `${idemKey}:open`, body: { slotId: l.slotId, date: l.date } });
    let notesDocumentId = r.notesDocumentId;
    if (file) {
      const form = new FormData(); form.append("file", file);
      notesDocumentId = (await api<Lesson>(`/api/lessons/${open.id}/notes`, { method: "POST", idemKey: `${idemKey}:notes`, body: form })).notesDocumentId ?? undefined;
    }
    return api<Lesson>(`/api/lessons/${open.id}/complete`, { method: "POST", idemKey, body: { ...r, notesDocumentId } });
  },
  invite: (idemKey: string, r: T.CreateInviteReq) => api<T.CreateInviteRes>("/api/invites", { method: "POST", idemKey, body: r }),
  submissions: (workItemId: string) => api<(T.Submission & { feedback: T.Feedback[] })[]>(`/api/work/${workItemId}/submissions`),
  tracker: (at: Date) => api<T.Whereabouts[]>(`/api/tracker?at=${encodeURIComponent(at.toISOString())}`),
  cover: (date: string) => api<T.CoverRequest[]>(`/api/cover?date=${date}`),
};

/** Today at the school (YYYY-MM-DD); falls back to the browser's date when the timezone is unknown. */
export const today = (tz?: string) => (tz ? schoolDate(tz) : new Date().toLocaleDateString("en-CA"));
