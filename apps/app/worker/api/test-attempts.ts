// Taking a test (#83), on a published paper from #82. The server owns the clock and the record: the deadline is fixed
// when the attempt starts, each answer saves on its own with a per-question revision (a stale save never overwrites a
// newer one, so two devices or a retried request can't go backwards), submitting twice is the same submit, and once the
// deadline (plus a short grace for saves already on their way) has passed the attempt is final. Students only ever see
// prompts, options and marks; answer keys stay on the teacher copy.
import { and, eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, can, type Actor } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { uid } from "./repo";
import type { PaperQuestion } from "./paper-rules";
import type * as T from "./types";

type Ctx = { correlationId: string; now?: () => Date };
type Row = typeof t.testAttempts.$inferSelect;
type Answers = Record<string, { value: string; rev: number; savedAt: string }>;
type Event = { at: string; kind: "start" | "resume" | "late_save" | "submit" | "expired" };
const changed = (r: unknown) => ((r as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
export const GRACE_MS = 30_000; // a save sent just before time is up still counts if it arrives within this
const MAX_EVENTS = 40;
const MAX_VALUE = 5000;

export function testAttempts(db: DB, actor: Actor, ctx: Ctx) {
  const S = actor.schoolId;
  const now = () => ctx.now?.() ?? new Date();
  const audit = (action: string, id: string, detail: unknown) =>
    db.insert(t.auditEvents).values({ id: uid(), schoolId: S, correlationId: ctx.correlationId, actorId: actor.userId, actorKind: "user", action, resourceKind: "test_attempt", resourceId: id, outcome: "ok", detail, at: now() });

  // The paper, its assignment and this student's work item: only a student it was set for can open it.
  async function paperFor(paperId: string) {
    if (actor.role !== "student" || !actor.studentId) throw new ForbiddenError("students_only");
    const p = await db.query.testPapers.findFirst({ where: and(eq(t.testPapers.schoolId, S), eq(t.testPapers.id, paperId)) });
    const w = p?.state === "published" && p.assignmentId
      ? await db.query.workItems.findFirst({ where: and(eq(t.workItems.schoolId, S), eq(t.workItems.assignmentId, p.assignmentId), eq(t.workItems.studentId, actor.studentId)) })
      : undefined;
    const a = w && (await db.query.assignments.findFirst({ where: and(eq(t.assignments.schoolId, S), eq(t.assignments.id, p!.assignmentId!)) }));
    if (!p || !w || !a || a.state !== "published") throw new NotFoundError("test"); // not set for them, not published, or withdrawn
    return { p, w, a };
  }
  const studentPaper = (p: typeof t.testPapers.$inferSelect): T.StudentTest => ({
    id: p.id, title: p.title, durationMin: p.durationMin, totalMarks: p.totalMarks,
    questions: (p.questions as PaperQuestion[]).map((q) => ({ id: q.id, type: q.type, prompt: q.prompt, marks: q.marks,
      ...(q.type === "mcq" ? { options: (q.options ?? []).map((o) => o.trim()).filter(Boolean) } : {}) })), // never the key, rubric or source
  });
  const find = (paperId: string) => db.query.testAttempts.findFirst({ where: and(eq(t.testAttempts.paperId, paperId), eq(t.testAttempts.studentId, actor.studentId!)) });
  const withEvent = (r: Row, kind: Event["kind"]) => [...(r.events as Event[]), { at: now().toISOString(), kind }].slice(-MAX_EVENTS);
  const open = (r: Row) => r.state === "in_progress" && now().getTime() <= r.deadlineAt.getTime() + GRACE_MS;
  // finalizedNow in every reply means "hand the work in now": the attempt is final and the work item still isn't handed
  // in. Keyed on the work item, so a hand-in that failed is tried again on the student's next visit, and never twice.
  const handIn = (row: Row | undefined, w: { state: string }) => !!row && row.state !== "in_progress" && ["assigned", "in_progress", "blocked"].includes(w.state);

  // Write a change on the version read; another device's write in between means read again and redo it.
  async function update(r: Row, set: (cur: Row) => Partial<Row> | null): Promise<Row> {
    let cur = r;
    for (let i = 0; i < 4; i++) {
      const patch = set(cur);
      if (!patch) return cur;
      const res = await db.update(t.testAttempts).set({ ...patch, version: cur.version + 1 }).where(and(eq(t.testAttempts.id, cur.id), eq(t.testAttempts.version, cur.version))).run();
      if (changed(res)) return { ...cur, ...patch, version: cur.version + 1 } as Row;
      cur = (await db.query.testAttempts.findFirst({ where: eq(t.testAttempts.id, cur.id) }))!;
    }
    throw new ConflictError("the test is being saved from another device; try again");
  }
  // Past the deadline and grace, an attempt still open becomes final. finalizedNow tells the route to hand the work in.
  async function settle(r: Row | undefined): Promise<{ row: Row | undefined; finalizedNow: boolean }> {
    if (!r || r.state !== "in_progress" || open(r)) return { row: r, finalizedNow: false };
    const row = await update(r, (cur) => (cur.state === "in_progress" ? { state: "expired", submittedAt: cur.deadlineAt, events: withEvent(cur, "expired") } : null));
    return { row, finalizedNow: row.state === "expired" && r.state === "in_progress" };
  }
  const view = (r: Row, p: typeof t.testPapers.$inferSelect): T.TestAttempt => {
    const answers = r.answers as Answers;
    return {
      id: r.id, state: r.state, startedAt: r.startedAt.toISOString(), deadlineAt: r.deadlineAt.toISOString(), now: now().toISOString(),
      submittedAt: r.submittedAt?.toISOString() ?? null, answers,
      receipt: (p.questions as PaperQuestion[]).map((q, i) => ({ questionId: q.id, number: i + 1, saved: !!answers[q.id]?.value.trim(), savedAt: answers[q.id]?.savedAt ?? null })),
    };
  };

  return {
    // What the student sees before, during and after: the paper (no keys), their attempt if any, and the window.
    async get(paperId: string): Promise<T.TestAttemptRes & { finalizedNow: boolean; workItemId: string }> {
      const { p, w, a } = await paperFor(paperId);
      const { row } = await settle(await find(paperId));
      return { paper: studentPaper(p), attempt: row ? view(row, p) : null, closesAt: a.dueAt.toISOString(), now: now().toISOString(), finalizedNow: handIn(row, w), workItemId: w.id };
    },
    // Start once; every later start (reload, second device) resumes the same attempt and the same clock.
    async start(paperId: string): Promise<T.TestAttemptRes & { finalizedNow: boolean; workItemId: string }> {
      const { p, w, a } = await paperFor(paperId);
      let r = await find(paperId);
      if (!r) {
        const at = now();
        if (at >= a.dueAt) throw new ConflictError("this test has closed");
        if (w.state === "submitted" || w.state === "completed") throw new ConflictError("this work is already handed in");
        const row: Row = { id: uid(), schoolId: S, paperId, studentId: actor.studentId!, workItemId: w.id, paperVersion: p.version, startedAt: at,
          deadlineAt: new Date(Math.min(at.getTime() + p.durationMin * 60_000, a.dueAt.getTime())), state: "in_progress", answers: {},
          events: [{ at: at.toISOString(), kind: "start" }], submittedAt: null, version: 1 };
        try {
          await db.batch([db.insert(t.testAttempts).values(row), audit("test_attempt.start", row.id, { paperId, deadlineAt: row.deadlineAt.toISOString() })]);
          r = row;
        } catch (e) {
          if (!/UNIQUE/i.test(String(e))) throw e;
          r = (await find(paperId))!; // started a moment ago on another device: that one
        }
      } else if (open(r)) {
        r = await update(r, (cur) => ({ events: withEvent(cur, "resume") }));
      }
      const { row } = await settle(r);
      return { paper: studentPaper(p), attempt: view(row!, p), closesAt: a.dueAt.toISOString(), now: now().toISOString(), finalizedNow: handIn(row, w), workItemId: w.id };
    },
    // One answer. rev counts up on the device per question; an older or equal rev than the stored one is stale.
    async save(paperId: string, questionId: string, r: T.SaveAnswerReq): Promise<T.SaveAnswerRes & { finalizedNow: boolean; workItemId: string }> {
      const { p, w } = await paperFor(paperId);
      if (!(p.questions as PaperQuestion[]).some((q) => q.id === questionId)) throw new NotFoundError("question");
      if (r.value.length > MAX_VALUE) throw new ValidationError(`answers can be at most ${MAX_VALUE} characters`);
      const cur = await find(paperId);
      if (!cur) throw new ConflictError("start the test first");
      const { row, finalizedNow } = await settle(cur);
      if (!open(row!)) {
        if (row!.state !== "in_progress" || finalizedNow) await update(row!, (x) => ({ events: withEvent(x, "late_save") })).catch(() => null);
        const kept = (row!.answers as Answers)[questionId];
        return { questionId, accepted: false, reason: "closed", rev: kept?.rev ?? 0, savedAt: kept?.savedAt ?? null, finalizedNow: handIn(row, w), workItemId: w.id };
      }
      let stale = false;
      const saved = await update(row!, (x) => {
        const have = (x.answers as Answers)[questionId];
        if (x.state !== "in_progress") return null;
        if (have && have.rev >= r.rev) { stale = true; return null; }
        return { answers: { ...(x.answers as Answers), [questionId]: { value: r.value, rev: r.rev, savedAt: now().toISOString() } } };
      });
      const kept = (saved.answers as Answers)[questionId];
      return { questionId, accepted: !stale && saved.state === "in_progress", reason: stale ? "stale" : undefined, rev: kept?.rev ?? 0, savedAt: kept?.savedAt ?? null, finalizedNow: false, workItemId: w.id };
    },
    // Hand it in. Unsent answers come along (each still only if newer); a second submit returns the same receipt.
    async submit(paperId: string, r: T.SubmitTestReq): Promise<T.TestAttemptRes & { finalizedNow: boolean; workItemId: string }> {
      const { p, w, a } = await paperFor(paperId);
      const cur = await find(paperId);
      if (!cur) throw new ConflictError("start the test first");
      const ids = new Set((p.questions as PaperQuestion[]).map((q) => q.id));
      let { row } = await settle(cur);
      if (row!.state === "in_progress") {
        row = await update(row!, (x) => {
          if (x.state !== "in_progress") return null;
          const answers = { ...(x.answers as Answers) };
          for (const [qid, v] of Object.entries(r.answers ?? {})) {
            if (!ids.has(qid) || v.value.length > MAX_VALUE) continue;
            if (!answers[qid] || answers[qid]!.rev < v.rev) answers[qid] = { value: v.value, rev: v.rev, savedAt: now().toISOString() };
          }
          return { answers, state: "submitted", submittedAt: now(), events: withEvent(x, "submit") };
        });
        if (row.state === "submitted" && cur.state === "in_progress") await audit("test_attempt.submit", row.id, { paperId, answered: Object.values(row.answers as Answers).filter((x) => x.value.trim()).length });
      }
      return { paper: studentPaper(p), attempt: view(row!, p), closesAt: a.dueAt.toISOString(), now: now().toISOString(), finalizedNow: handIn(row, w), workItemId: w.id };
    },
  };
}

// The teacher's side: every attempt on their paper, with answers, for marking. Same right as editing the paper.
export async function attemptsForPaper(db: DB, actor: Actor, paperId: string): Promise<T.TeacherAttempt[]> {
  const p = await db.query.testPapers.findFirst({ where: and(eq(t.testPapers.schoolId, actor.schoolId), eq(t.testPapers.id, paperId)) });
  if (!p) throw new NotFoundError("test paper");
  if (!can(actor, "assignment.create", { schoolId: actor.schoolId, classId: p.classId }).allow) throw new ForbiddenError("not_your_class");
  const rows = await db.query.testAttempts.findMany({ where: and(eq(t.testAttempts.schoolId, actor.schoolId), eq(t.testAttempts.paperId, paperId)) });
  // shortcut: an attempt nobody reopens after time is up reads as finished here, but its work item is only handed in on
  // the student's next visit; add a Ticker sweep (with a student-scoped hand-in) if teachers need it sooner.
  const late = (r: Row) => r.state === "in_progress" && Date.now() > r.deadlineAt.getTime() + GRACE_MS;
  return rows.map((r) => ({ id: r.id, studentId: r.studentId, state: late(r) ? "expired" : r.state, startedAt: r.startedAt.toISOString(), deadlineAt: r.deadlineAt.toISOString(),
    submittedAt: (late(r) ? r.deadlineAt : r.submittedAt)?.toISOString() ?? null, answers: r.answers as Answers, events: r.events as Event[] }));
}
