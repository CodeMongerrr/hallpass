// One store for the school. Screens read with useStore() and write through actions (demo) or lib/remote (real).
// Real mode loads everything from /api after sign-in and reloads on every live event or reconnect.
// Demo mode (?demo) uses the seeded school in mocks/ and keeps changes in memory.
import { useSyncExternalStore } from "react";
import * as seed from "../mocks/data";
import { ApiProblem, DEMO, mockRequest, mockWrite } from "./api";
import { loadSchool, signOut as remoteSignOut, whoAmI } from "./remote";
import type { CoverRequest } from "../../worker/api/types";
import type { Assignment, CompleteLessonReq, AttendanceConcern, AttendanceRow, AuditEvent, CreateDoubtReq, Doubt, DoubtEvent, DoubtState, Checkin, StoreEvent, Me, Policy, Proposal, Submission, WorkState } from "../mocks/types";
import { currentOn } from "./attendance";

const seeded = {
  school: seed.school, teachers: seed.teachers, classes: seed.classes, students: seed.students, guardians: seed.guardians,
  assignments: seed.assignments, workItems: seed.workItems, submissions: seed.submissions, feedback: seed.feedback,
  proposals: seed.proposals, rosterImport: seed.rosterImport, policies: seed.policies, audit: seed.audit,
  costDays: seed.costDays, buildings: seed.buildings, rooms: seed.rooms, timetable: seed.timetable,
  checkins: seed.checkins, coverRequests: [] as CoverRequest[], attendance: seed.attendance, attendanceConcerns: [] as AttendanceConcern[], doubts: seed.doubts, doubtMessages: seed.doubtMessages, insights: seed.insights, lessons: seed.lessons, classNotes: seed.classNotes,
};
const empty: typeof seeded = {
  school: { id: "", name: "", timezone: "Asia/Kolkata", agentPaused: false }, teachers: [], classes: [], students: [], guardians: [],
  assignments: [], workItems: [], submissions: [], feedback: [], proposals: [], rosterImport: { ...seed.rosterImport, conflicts: [] },
  policies: [], audit: [], costDays: [], buildings: [], rooms: [], timetable: [], checkins: [], coverRequests: [], attendance: [], attendanceConcerns: [], doubts: [], doubtMessages: [], insights: [], lessons: [], classNotes: [],
};
const initial = {
  ...(DEMO ? seeded : empty),
  coverApprovals: {} as Record<string, string>,
  // undefined = not known yet (real mode asks /api/me on boot); null = signed out.
  me: (DEMO ? loadMe() : undefined) as Me | null | undefined,
  liveStatus: "connecting" as "connecting" | "open" | "closed" | "mock",
  // School data load. `at` is when the shown data was last fetched; null until the first load.
  sync: { status: "loading" as "loading" | "ready" | "error", error: null as ApiProblem | null, at: null as number | null },
};
export type State = typeof initial;

let state: State = initial;
const subs = new Set<() => void>();
function set(fn: (s: State) => Partial<State>) {
  state = { ...state, ...fn(state) };
  subs.forEach((f) => f());
}
export const getState = () => state;
/** Staff may respond to doubts and see internal notes; students and parents may not. */
export const isStaff = (role?: string) => role === "teacher" || role === "coordinator" || role === "admin";
const subscribe = (f: () => void) => (subs.add(f), () => void subs.delete(f));
// Whole-state snapshot: state is replaced on every write, so derive in render. Fine at one school's size.
export function useStore(): State {
  return useSyncExternalStore(subscribe, getState);
}

function loadMe(): Me | null {
  try { const raw = localStorage.getItem("hallpass.me"); return raw ? (JSON.parse(raw) as Me) : null; } catch { return null; }
}

let n = 0, loadSeq = 0;
const uid = (p: string) => `${p}_${Date.now().toString(36)}${(n++).toString(36)}`;
const cor = () => `cor_${Math.random().toString(16).slice(2, 8)}`;
function log(e: Omit<AuditEvent, "id" | "at">) {
  return { id: uid("ev"), at: Date.now(), ...e } satisfies AuditEvent;
}
const myName = (s: State) => s.me?.name ?? "Someone";

export const actions = {
  signIn(me: Me) { loadSeq++; if (DEMO) localStorage.setItem("hallpass.me", JSON.stringify(me)); set(() => ({ me, sync: { status: "loading", error: null, at: null } })); },
  async signOut() {
    // unsent test answers don't stay on a shared phone after sign-out (#83)
    try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i)!; if (k.startsWith("hallpass.test.")) localStorage.removeItem(k); } } catch { /* storage off */ }
    loadSeq++; // a load still in flight for the previous person must not land
    if (DEMO) localStorage.removeItem("hallpass.me"); else await remoteSignOut();
    set(() => ({ ...(DEMO ? {} : empty), me: null, sync: { status: "loading", error: null, at: null } }));
  },
  /** Real mode: find out who is signed in (the session cookie decides). */
  async boot() {
    if (DEMO || state.me !== undefined) return;
    try { const me = await whoAmI(); set(() => ({ me })); }
    catch (e) { set(() => ({ me: null, sync: { status: "error", at: null, error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't reach the school server.", 0, "network") } })); }
  },
  /** (Re)fetch school data. Runs on sign-in and on every live reconnect so nothing stays silently stale. */
  async load() {
    const seq = ++loadSeq; // a reconnect refetch can overlap the mount load; only the newest result lands
    set((s) => ({ sync: { ...s.sync, status: "loading", error: null } }));
    try {
      const data = DEMO || !state.me ? undefined : await loadSchool(state.me);
      if (DEMO) await mockRequest(() => undefined, state.sync.at ? 250 : 500);
      if (seq !== loadSeq) return;
      set(() => ({ ...(data ?? {}), sync: { status: "ready", error: null, at: Date.now() } }));
    } catch (e) {
      if (seq !== loadSeq) return;
      set((s) => ({ sync: { ...s.sync, status: "error", error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load the school.", 0, "internal") } }));
    }
  },
  /** Append marks; any existing mark for the same subject and day is superseded, never overwritten. */
  markAttendance(marks: { subjectKind: "student" | "teacher"; subjectId: string; classId?: string; date: string; status: AttendanceRow["status"] }[]) {
    set((s) => {
      const now = Date.now();
      const rows: AttendanceRow[] = marks.map((m, i) => {
        const prev = currentOn(s.attendance, m.subjectId, m.date);
        const subjectName = (m.subjectKind === "student" ? s.students : s.teachers).find((x) => x.id === m.subjectId)?.name ?? "";
        return { ...m, classId: m.classId ?? null, subjectName, note: null, id: uid("att"), markedBy: s.me?.userId ?? "", source: "web" as const, supersedesId: prev?.id ?? null, at: new Date(now + i).toISOString() };
      });
      // Demo stand-in for the server: today's absent or leave opens cover; back to present closes it again.
      const today = new Date().toLocaleDateString("en-CA");
      const teacherToday = rows.filter((r) => r.subjectKind === "teacher" && r.date === today);
      const away = new Set(teacherToday.filter((r) => r.status === "absent" || r.status === "leave").map((r) => r.subjectId));
      const touched = new Set(teacherToday.map((r) => r.subjectId));
      const checkins = touched.size ? [...[...away].map((teacherId) => ({ teacherId, status: "on_leave" as const, at: now, via: "web" as const })), ...s.checkins.filter((c) => !touched.has(c.teacherId))] : s.checkins;
      return { attendance: [...s.attendance, ...rows], checkins };
    });
  },
  raiseDoubt(r: CreateDoubtReq) {
    set((s) => {
      const id = uid("d"), at = new Date().toISOString(), me = s.me?.studentId ?? s.me?.userId ?? "";
      const st = s.students.find((x) => x.id === me);
      const d: Doubt = { id, classId: st?.classId ?? "", studentId: me, studentName: st?.name ?? s.me?.name ?? "", assignmentId: r.assignmentId ?? null,
        assignmentTitle: s.assignments.find((a) => a.id === r.assignmentId)?.title ?? null, questionRef: r.questionRef ?? null, chapterRef: null, documentId: null,
        state: "open", scheduledFor: null, scheduledLessonId: null, groupId: null, createdAt: at, updatedAt: at, lastMessage: r.body, messageCount: 1 };
      return { doubts: [d, ...s.doubts], doubtMessages: [...s.doubtMessages, { id: uid("m"), doubtId: id, authorId: me, authorRole: "student" as const, body: r.body, fileKey: null, internal: false, at }] };
    });
  },
  /** Same rules as the server: a staff reply marks it answered; a student's reply on an answered doubt reopens it. */
  replyDoubt(doubtId: string, body: string, internal: boolean) {
    set((s) => {
      const at = new Date().toISOString(), staff = isStaff(s.me?.role);
      return {
        doubtMessages: [...s.doubtMessages, { id: uid("m"), doubtId, authorId: s.me?.userId ?? "", authorRole: s.me?.role ?? null, body, fileKey: null, internal, at }],
        doubts: s.doubts.map((d) => (d.id !== doubtId ? d : {
          ...d, updatedAt: at, lastMessage: internal ? d.lastMessage : body, messageCount: d.messageCount + (internal ? 0 : 1),
          state: staff && !internal && (d.state === "open" || d.state === "acknowledged") ? "answered" : !staff && d.state === "answered" ? "open" : d.state,
        })),
      };
    });
  },
  transitionDoubt(doubtId: string, event: DoubtEvent, scheduledFor?: string) {
    const to: Record<DoubtEvent, DoubtState> = { acknowledge: "acknowledged", schedule: "scheduled", resolve: "resolved", reopen: "open" };
    set((s) => ({ doubts: s.doubts.map((d) => (d.id === doubtId ? { ...d, state: to[event], scheduledFor: event === "schedule" ? scheduledFor ?? null : d.scheduledFor, updatedAt: new Date().toISOString() } : d)) }));
  },
  /** Demo stand-in for POST /api/lessons/:id/notes and /complete: notes become a class note; picked doubts resolve. */
  completeLesson(lessonId: string, r: CompleteLessonReq, file?: { name: string; type: string }) {
    set((s) => {
      const at = new Date().toISOString(), l = s.lessons.find((x) => x.id === lessonId)!, resolve = new Set(r.resolvedDoubtIds ?? []);
      const documentId = file ? uid("doc") : null;
      return {
        lessons: s.lessons.map((x) => (x.id === lessonId ? { ...x, status: r.status, topic: r.topic ?? x.topic, notesDocumentId: documentId ?? x.notesDocumentId, answeredAt: at } : x)),
        classNotes: file && documentId ? [{ lessonId, date: l.date, subject: l.subject, topic: r.topic ?? l.topic, documentId, fileKey: `demo/${file.name}`, mime: file.type }, ...s.classNotes] : s.classNotes,
        doubts: s.doubts.map((d) => (resolve.has(d.id) ? { ...d, state: "resolved" as const, updatedAt: at } : d)),
      };
    });
  },
  setLive(liveStatus: State["liveStatus"]) { if (state.liveStatus !== liveStatus) set(() => ({ liveStatus })); },

  applyLive(e: StoreEvent) {
    set((s) => {
      switch (e.type) {
        case "work.updated": return { workItems: s.workItems.map((w) => (w.id === e.workItem.id ? e.workItem : w)) };
        case "checkin": return { checkins: [e.checkin, ...s.checkins.filter((c) => c.teacherId !== e.checkin.teacherId)] };
        case "proposal.updated": return { proposals: s.proposals.map((p) => (p.id === e.proposal.id ? { ...p, ...e.proposal } : p)) };
        case "audit": return { audit: [e.event, ...s.audit] };
      }
    });
  },

  moveWork(workItemId: string, to: WorkState, blockedReason?: string) {
    set((s) => ({ workItems: s.workItems.map((w) => (w.id === workItemId ? { ...w, state: to, blockedReason, lastActivityAt: Date.now() } : w)) }));
  },

  answerQuestion(proposalId: string, questionId: string, answer: string) {
    set((s) => ({
      proposals: s.proposals.map((p) => {
        if (p.id !== proposalId) return p;
        const questions = p.questions.map((q) => (q.id === questionId ? { ...q, answer } : q));
        return { ...p, questions, state: questions.every((q) => q.answer) ? "pending" : "needs_clarification" } satisfies Proposal;
      }),
    }));
  },
  editField(proposalId: string, key: string, value: string) {
    set((s) => ({ proposals: s.proposals.map((p) => (p.id !== proposalId ? p : { ...p, fields: p.fields.map((f) => (f.key === key ? { ...f, value, confidence: 1 } : f)) })) }));
  },
  decideProposal(proposalId: string, approve: boolean) {
    set((s) => {
      const p = s.proposals.find((x) => x.id === proposalId)!;
      const assignments = approve ? s.assignments.map((a) => (a.id === "a_draft" && p.id === "p_poster" ? { ...a, state: "published" as const } : a)) : s.assignments;
      const published = approve && p.id === "p_poster";
      const workItems = published
        ? [...s.workItems, ...s.students.filter((st) => st.classId === p.classId).map((st) => ({ id: uid("w"), assignmentId: "a_draft", studentId: st.id, state: "assigned" as const, lastActivityAt: Date.now() }))]
        : s.workItems;
      return {
        assignments, workItems,
        proposals: s.proposals.map((x) => (x.id === proposalId ? { ...x, state: approve ? "committed" : "rejected" } : x)),
        audit: [log({ correlationId: p.correlationId, actorKind: "user", actorName: myName(s), action: approve ? "proposal.approved" : "proposal.rejected", outcome: "ok", channel: "web", resource: `proposal:${p.id}` }), ...s.audit],
      };
    });
  },

  createAssignment({ studentIds, targets: _, audienceHash: __, ...a }: Omit<Assignment, "id" | "state" | "createdBy"> & { studentIds?: string[]; targets?: unknown; audienceHash?: string }) {
    const id = uid("a");
    set((s) => ({
      assignments: [...s.assignments, { ...a, id, state: "published", createdBy: s.me?.userId ?? "t_rao" }],
      workItems: [...s.workItems, ...s.students.filter((st) => st.classId === a.classId && (!studentIds || studentIds.includes(st.id))).map((st) => ({ id: uid("w"), assignmentId: id, studentId: st.id, state: "assigned" as const, lastActivityAt: Date.now() }))],
      audit: [log({ correlationId: cor(), actorKind: "user", actorName: myName(s), action: "assignment.published", outcome: "ok", channel: "web", detail: a.title }), ...s.audit],
    }));
    return id;
  },

  submitWork(workItemId: string, sub: Pick<Submission, "kind" | "text" | "fileName">) {
    set((s) => {
      const attempt = s.submissions.filter((x) => x.workItemId === workItemId).length + 1;
      return {
        submissions: [...s.submissions, { id: uid("sub"), workItemId, attempt, at: Date.now(), ...sub }],
        workItems: s.workItems.map((w) => (w.id === workItemId ? { ...w, state: "submitted", blockedReason: undefined, lastActivityAt: Date.now() } : w)),
      };
    });
  },
  giveFeedback(submissionId: string, decision: "revision" | "complete", body: string) {
    set((s) => {
      const sub = s.submissions.find((x) => x.id === submissionId)!;
      return {
        feedback: [...s.feedback, { id: uid("fb"), submissionId, teacherId: s.me?.userId ?? "t_rao", decision, body, at: Date.now() }],
        workItems: s.workItems.map((w) => (w.id === sub.workItemId ? { ...w, state: decision === "complete" ? "completed" : "revision_requested", lastActivityAt: Date.now() } : w)),
      };
    });
  },

  resolveConflict(id: string, resolution: "merge" | "new") {
    set((s) => ({ rosterImport: { ...s.rosterImport, conflicts: s.rosterImport.conflicts.map((c) => (c.id === id ? { ...c, resolution } : c)) } }));
  },
  savePolicy(p: Omit<Policy, "version" | "createdAt" | "createdBy">) {
    set((s) => ({
      policies: [{ ...p, version: s.policies[0]!.version + 1, createdAt: Date.now(), createdBy: myName(s) }, ...s.policies],
      audit: [log({ correlationId: cor(), actorKind: "user", actorName: myName(s), action: "policy.published", outcome: "ok", channel: "web", detail: p.note }), ...s.audit],
    }));
  },
  togglePause() {
    set((s) => ({
      school: { ...s.school, agentPaused: !s.school.agentPaused },
      audit: [log({ correlationId: cor(), actorKind: "user", actorName: myName(s), action: s.school.agentPaused ? "agent.resumed" : "agent.paused", outcome: "ok", channel: "web" }), ...s.audit],
    }));
  },
  checkin(c: Omit<Checkin, "at">) { actions.applyLive({ type: "checkin", checkin: { ...c, at: Date.now() } }); },
  approveCover(slotId: string, teacherId: string) {
    set((s) => ({
      coverApprovals: { ...s.coverApprovals, [slotId]: teacherId },
      audit: [log({ correlationId: cor(), actorKind: "user", actorName: myName(s), action: "cover.approved", outcome: "ok", channel: "web", detail: `${slotId} -> ${teacherId}` }), ...s.audit],
    }));
  },
  updateGuardian(id: string, patch: Partial<Pick<State["guardians"][number], "locale" | "digestTime" | "quiet">>) {
    set((s) => ({ guardians: s.guardians.map((g) => (g.id === id ? { ...g, ...patch } : g)) }));
  },
  createInvite(classId: string, role: "student" | "guardian" | "teacher") {
    const code = `${role.slice(0, 1).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    set((s) => ({ audit: [log({ correlationId: cor(), actorKind: "user", actorName: myName(s), action: "invite.created", outcome: "ok", channel: "web", detail: `${role} invite for ${s.classes.find((c) => c.id === classId)?.name}` }), ...s.audit] }));
    return code;
  },
};

/**
 * A write for useMutation: in demo mode it applies the store action after a fake round trip; for real it calls
 * the API with the submit's Idempotency-Key and then reloads the school, so the screen shows what the server holds.
 */
export const write = <A extends unknown[]>(real: (idemKey: string, ...a: A) => Promise<unknown>, demo: (...a: A) => unknown) =>
  DEMO ? mockWrite("demo", demo) : async (idemKey: string, ...a: A) => { await real(idemKey, ...a); await actions.load(); };
