// One in-memory store for the mock school. Screens read with useStore() and write through
// the actions below; live events from the SchoolLive socket land here too.
// shortcut: all state is mock and resets on reload; replace action bodies with fetch() calls as Backend endpoints land.
import { useSyncExternalStore } from "react";
import * as seed from "../mocks/data";
import { ApiProblem, mockRequest } from "./api";
import type { Assignment, AuditEvent, Checkin, StoreEvent, Me, Policy, Proposal, Submission, WorkState } from "../mocks/types";

const initial = {
  school: seed.school, teachers: seed.teachers, classes: seed.classes, students: seed.students, guardians: seed.guardians,
  assignments: seed.assignments, workItems: seed.workItems, submissions: seed.submissions, feedback: seed.feedback,
  proposals: seed.proposals, rosterImport: seed.rosterImport, policies: seed.policies, audit: seed.audit,
  costDays: seed.costDays, buildings: seed.buildings, rooms: seed.rooms, timetable: seed.timetable,
  checkins: seed.checkins, coverApprovals: {} as Record<string, string>,
  me: loadMe(),
  liveStatus: "connecting" as "connecting" | "open" | "closed" | "mock",
  deadLetters: seed.deadLetters,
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
  signIn(me: Me) { localStorage.setItem("hallpass.me", JSON.stringify(me)); set(() => ({ me })); },
  signOut() { localStorage.removeItem("hallpass.me"); set(() => ({ me: null })); },
  /** (Re)fetch school data. Runs on sign-in and on every live reconnect so nothing stays silently stale. */
  async load() {
    const seq = ++loadSeq; // a reconnect refetch can overlap the mount load; only the newest result lands
    set((s) => ({ sync: { ...s.sync, status: "loading", error: null } }));
    try {
      // shortcut: mock fetch keeps the seeded data; replace with GET /api/... calls that fill these slices.
      await mockRequest(() => undefined, state.sync.at ? 250 : 500);
      if (seq !== loadSeq) return;
      set(() => ({ sync: { status: "ready", error: null, at: Date.now() } }));
    } catch (e) {
      if (seq !== loadSeq) return;
      set((s) => ({ sync: { ...s.sync, status: "error", error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load the school.", 0, "internal") } }));
    }
  },
  retryDelivery(id: string) {
    set((s) => {
      const d = s.deadLetters.find((x) => x.id === id);
      if (!d) return {}; // already retried
      return {
        deadLetters: s.deadLetters.filter((x) => x.id !== id),
        audit: [log({ correlationId: d.correlationId, actorKind: "user", actorName: myName(s), action: "outbox.redrive", outcome: "ok", channel: "web", detail: `${d.kind} to ${d.recipient}` }), ...s.audit],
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

  createAssignment(a: Omit<Assignment, "id" | "state" | "createdBy">) {
    const id = uid("a");
    set((s) => ({
      assignments: [...s.assignments, { ...a, id, state: "published", createdBy: s.me?.userId ?? "t_rao" }],
      workItems: [...s.workItems, ...s.students.filter((st) => st.classId === a.classId).map((st) => ({ id: uid("w"), assignmentId: id, studentId: st.id, state: "assigned" as const, lastActivityAt: Date.now() }))],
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
