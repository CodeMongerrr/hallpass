// Test papers (#82): a class's teacher builds a paper by hand or drafts questions from their own material (document
// sections from #56), edits every question, and publishes it as an assignment for the students they pick (#67). The
// model drafts only; publishing is the teacher's. Students get the paper text without answers, rubrics or sources.
import { and, desc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, can, type Actor } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import type { DraftQuestion, DraftResult, PaperSection, QuestionType } from "@hallpass/ai";
import { splitSections, uid } from "./repo";
import { MAX_QUESTIONS, paperProblems, studentPaper, type PaperQuestion } from "./paper-rules";
import type * as T from "./types";

type Ctx = { correlationId: string; files?: R2Bucket; now?: () => Date };
type Row = typeof t.testPapers.$inferSelect;
type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
const changed = (r: unknown) => ((r as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
type Draft = (input: { sections: PaperSection[]; mix: Partial<Record<QuestionType, number>>; marksEach?: Partial<Record<QuestionType, number>>; avoid?: string[] }) => Promise<DraftResult>;
// The parts of the main repo publishing reuses: the same assignment path a brief takes, audience check included.
type Publisher = {
  createAssignment: (r: T.CreateAssignmentReq, id?: string) => Promise<T.AssignmentSummary>;
  transitionAssignment: (id: string, event: "submit" | "approve") => Promise<T.AssignmentSummary>;
};

export function testPapers(db: DB, actor: Actor, ctx: Ctx) {
  const S = actor.schoolId;
  const now = () => ctx.now?.() ?? new Date();
  const audit = (action: string, id: string | null, outcome: "ok" | "denied", detail?: unknown) =>
    db.insert(t.auditEvents).values({ id: uid(), schoolId: S, correlationId: ctx.correlationId, actorId: actor.userId, actorKind: "user", action, resourceKind: "test_paper", resourceId: id, outcome, detail: detail ?? null, at: now() });
  // The class's teacher (and the admin): the same right as creating work for the class.
  const mayEdit = async (classId: string, action: string, id: string | null) => {
    if (!can(actor, "assignment.create", { schoolId: S, classId }).allow) { await audit(action, id, "denied", { reason: "not_your_class" }); throw new ForbiddenError("not_your_class"); }
  };
  const view = (r: Row): T.TestPaper => ({ id: r.id, classId: r.classId, title: r.title, subject: r.subject, durationMin: r.durationMin, totalMarks: r.totalMarks,
    questions: r.questions as PaperQuestion[], state: r.state, version: r.version, assignmentId: r.assignmentId, updatedAt: r.updatedAt.toISOString() });
  const get = async (id: string, action: string) => {
    const r = await db.query.testPapers.findFirst({ where: and(eq(t.testPapers.schoolId, S), eq(t.testPapers.id, id)) });
    if (!r) throw new NotFoundError("test paper");
    await mayEdit(r.classId, action, id);
    return r;
  };
  // A save only lands on the version the teacher was editing: two tabs can't overwrite each other silently.
  const save = async (r: Row, version: number, set: Partial<Row>, action: string, detail: unknown) => {
    if (r.state !== "draft") throw new ConflictError("published papers can't change; copy it to make a new one");
    if (version !== r.version) throw new ConflictError("the paper changed since you opened it, reload");
    const next = { ...set, version: r.version + 1, updatedAt: now() };
    const res = await db.batch([
      db.update(t.testPapers).set(next).where(and(eq(t.testPapers.id, r.id), eq(t.testPapers.version, r.version), eq(t.testPapers.state, "draft"))),
      audit(action, r.id, "ok", detail),
    ] as unknown as Batch);
    if (!changed(res[0])) throw new ConflictError("the paper changed since you opened it, reload");
    return view({ ...r, ...next } as Row);
  };
  // The sections a teacher may draft from: a document they uploaded or one for a class they teach, already extracted.
  const sectionsFrom = async (documentId: string, sectionIds: number[], classId: string) => {
    const doc = await db.query.documents.findFirst({ where: and(eq(t.documents.schoolId, S), eq(t.documents.id, documentId)) });
    if (!doc) throw new NotFoundError("document");
    if (doc.uploadedBy !== actor.userId && !can(actor, "assignment.create", { schoolId: S, classId: doc.ownerKind === "class" ? doc.ownerId : classId }).allow) throw new ForbiddenError("document_not_readable");
    const x = await db.query.documentExtracts.findFirst({ where: and(eq(t.documentExtracts.schoolId, S), eq(t.documentExtracts.documentId, documentId)) });
    const obj = x && (await ctx.files?.get(x.markdownKey));
    if (!obj) throw new ConflictError("document not read yet");
    const want = new Set(sectionIds);
    return splitSections(await obj.text()).filter((p) => want.has(p.id)).map((p) => ({ ref: `${documentId}:${p.id}`, title: "Teaching material", heading: p.heading, text: p.text }));
  };
  const toPaper = (q: DraftQuestion, headings: Map<string, string>): PaperQuestion => {
    const [documentId, sid] = (q.source?.ref ?? ":").split(":");
    return { id: uid(), type: q.type, prompt: q.prompt, options: q.options, answer: q.answer, rubric: q.rubric, marks: q.marks, difficulty: q.difficulty, tests: q.tests,
      source: q.source ? { documentId: documentId!, sectionId: Number(sid), heading: headings.get(q.source.ref) ?? "", quote: q.source.quote } : null, flags: q.flags };
  };

  return {
    async list(classId?: string): Promise<T.TestPaper[]> {
      const rows = await db.query.testPapers.findMany({ where: classId ? and(eq(t.testPapers.schoolId, S), eq(t.testPapers.classId, classId)) : eq(t.testPapers.schoolId, S), orderBy: desc(t.testPapers.updatedAt), limit: 200 });
      return rows.filter((r) => can(actor, "assignment.create", { schoolId: S, classId: r.classId }).allow).map(view);
    },
    async get(id: string): Promise<T.TestPaper> { return view(await get(id, "test_paper.read")); },
    async create(r: T.CreateTestPaperReq): Promise<T.TestPaper> {
      if (!(await db.query.classes.findFirst({ where: and(eq(t.classes.schoolId, S), eq(t.classes.id, r.classId)) }))) throw new NotFoundError("class");
      await mayEdit(r.classId, "test_paper.create", null);
      const row: Row = { id: uid(), schoolId: S, classId: r.classId, title: r.title.trim(), subject: r.subject?.trim() || null, durationMin: r.durationMin, totalMarks: r.totalMarks,
        questions: [], state: "draft", version: 1, assignmentId: null, createdBy: actor.userId, createdAt: now(), updatedAt: now() };
      await db.batch([db.insert(t.testPapers).values(row), audit("test_paper.create", row.id, "ok", { classId: r.classId })] as unknown as Batch);
      return view(row);
    },
    // The editor's save: the whole paper as the teacher sees it.
    async update(id: string, r: T.UpdateTestPaperReq): Promise<T.TestPaper> {
      const p = await get(id, "test_paper.update");
      if (r.questions.length > MAX_QUESTIONS) throw new ValidationError(`at most ${MAX_QUESTIONS} questions`);
      const ids = new Set<string>();
      for (const q of r.questions) { if (ids.has(q.id)) throw new ValidationError("two questions share an id"); ids.add(q.id); }
      return save(p, r.version, { title: r.title.trim(), subject: r.subject?.trim() || null, durationMin: r.durationMin, totalMarks: r.totalMarks, questions: r.questions },
        "test_paper.update", { questions: r.questions.length });
    },
    // Draft questions from chosen sections and add them after the teacher's own; nothing already there changes.
    async draft(id: string, r: T.DraftTestQuestionsReq, draft: Draft): Promise<T.DraftTestQuestionsRes> {
      const p = await get(id, "test_paper.draft");
      const sections = await sectionsFrom(r.documentId, r.sectionIds, p.classId);
      if (!sections.length) throw new ValidationError("choose at least one section");
      const have = p.questions as PaperQuestion[];
      const res = await draft({ sections, mix: r.mix, marksEach: r.marksEach, avoid: have.map((q) => q.prompt) });
      const headings = new Map(sections.map((s) => [s.ref, s.heading]));
      const added = res.questions.map((q) => toPaper(q, headings));
      if (have.length + added.length > MAX_QUESTIONS) throw new ValidationError(`at most ${MAX_QUESTIONS} questions`);
      const paper = added.length ? await save(p, r.version, { questions: [...have, ...added] }, "test_paper.draft", { added: added.length, withheld: res.withheld, source: res.source }) : view(p);
      return { paper, added: added.length, withheld: res.withheld, modelAvailable: res.source === "model" };
    },
    // Re-draft one question in place, same type and marks, from the same section; the rest of the paper is untouched.
    async redraft(id: string, questionId: string, version: number, draft: Draft): Promise<T.DraftTestQuestionsRes> {
      const p = await get(id, "test_paper.draft");
      const have = p.questions as PaperQuestion[];
      const i = have.findIndex((q) => q.id === questionId);
      if (i < 0) throw new NotFoundError("question");
      const old = have[i]!;
      if (!old.source) throw new ValidationError("this question has no source section to draft from; edit it instead");
      const sections = await sectionsFrom(old.source.documentId, [old.source.sectionId], p.classId);
      const res = await draft({ sections, mix: { [old.type]: 1 }, marksEach: { [old.type]: old.marks }, avoid: have.map((q) => q.prompt) });
      const q = res.questions[0];
      if (!q) return { paper: view(p), added: 0, withheld: res.withheld, modelAvailable: res.source === "model" };
      const next = [...have];
      next[i] = { ...toPaper(q, new Map(sections.map((s) => [s.ref, s.heading]))), id: old.id, marks: old.marks, flags: q.flags.filter((f) => f !== "marks_adjusted") }; // the teacher's marks stand
      return { paper: await save(p, version, { questions: next }, "test_paper.draft", { redraft: 1, source: res.source }), added: 1, withheld: res.withheld, modelAvailable: true };
    },
    // Publish: the teacher's approval. Refused while anything in paperProblems stands; the paper is fixed afterwards.
    async publish(id: string, r: T.PublishTestPaperReq, pub: Publisher): Promise<T.TestPaper> {
      const p = await get(id, "test_paper.publish");
      const asgId = `asg_test_${p.id}`;
      if (p.state === "draft") {
        if (r.version !== p.version) throw new ConflictError("the paper changed since you opened it, reload");
        const problems = paperProblems(p.questions as PaperQuestion[], p.totalMarks);
        if (problems.length) throw new ValidationError("fix the paper before publishing", { problems: problems.map((x) => x.problem) });
        // Lock the paper first, as a brief does: no edit can land between what students get and what is recorded.
        const res = await db.batch([
          db.update(t.testPapers).set({ state: "published", assignmentId: asgId, updatedAt: now() }).where(and(eq(t.testPapers.id, p.id), eq(t.testPapers.version, p.version), eq(t.testPapers.state, "draft"))),
          audit("test_paper.publish", p.id, "ok", { version: p.version, questions: (p.questions as unknown[]).length, targets: r.targets?.length ?? 0 }),
        ] as unknown as Batch);
        if (!changed(res[0])) throw new ConflictError("the paper changed since you opened it, reload");
      }
      // Fixed from here on, so running these again (a retry after a failure) finishes the same publish.
      let a = await pub.createAssignment({ classId: p.classId, title: p.title, subject: p.subject ?? undefined, dueAt: r.dueAt, targets: r.targets, audienceHash: r.audienceHash,
        instructions: studentPaper({ title: p.title, durationMin: p.durationMin, totalMarks: p.totalMarks, questions: p.questions as PaperQuestion[] }) }, asgId);
      if (a.state === "draft") a = await pub.transitionAssignment(asgId, "submit");
      if (a.state === "pending_approval") a = await pub.transitionAssignment(asgId, "approve");
      return view({ ...p, state: "published", assignmentId: asgId });
    },
  };
}
