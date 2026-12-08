import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const due = "2026-12-20T10:00:00+05:30";
const newTest = () => as(db, actors.teacher).createAssignment({ classId: "c7b", title: "Fractions test", instructions: "30 minutes", dueAt: due, kind: "test", testConfig: { durationMin: 30, totalMarks: 10 } });

describe("tests", () => {
  let testId: string;
  let q: Record<string, string> = {};

  it("lets only the class's teacher create a test, and needs a question to publish", async () => {
    const a = await newTest();
    testId = a.id;
    expect(a).toMatchObject({ kind: "test", testConfig: { durationMin: 30, totalMarks: 10 }, state: "draft" });
    await expect(as(db, actors.admin).createAssignment({ classId: "c7b", title: "x", instructions: "x", dueAt: due, kind: "test" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher8a).createAssignment({ classId: "c7b", title: "x", instructions: "x", dueAt: due, kind: "test" })).rejects.toThrow(ForbiddenError);
    expect((await as(db, actors.admin).createAssignment({ classId: "c7b", title: "Plain task", instructions: "x", dueAt: due })).kind).toBe("task");
    await as(db, actors.teacher).transitionAssignment(testId, "submit");
    await expect(as(db, actors.teacher).transitionAssignment(testId, "approve")).rejects.toThrow(/at least one question/);
    await as(db, actors.teacher).transitionAssignment(testId, "edit"); // back to draft
  });

  it("checks each question type and edits, reorders and removes in draft", async () => {
    const r = as(db, actors.teacher);
    q.mcq = (await r.addQuestion(testId, { type: "mcq", prompt: "1/2 + 1/4 = ?", options: ["3/4", "2/6", "1/8"], answer: 0, marks: 2 })).id;
    q.tf = (await r.addQuestion(testId, { type: "true_false", prompt: "2/4 equals 1/2", answer: true, marks: 1 })).id;
    q.fill = (await r.addQuestion(testId, { type: "fill_blank", prompt: "3/6 = 1/__", answer: ["2"], marks: 1 })).id;
    q.short = (await r.addQuestion(testId, { type: "short", prompt: "Explain equivalent fractions.", answer: "Same value, different parts.", marks: 6, difficulty: "medium" })).id;
    await expect(r.addQuestion(testId, { type: "mcq", prompt: "x", options: ["a", "b"], answer: 5, marks: 1 })).rejects.toThrow(ValidationError);
    await expect(r.addQuestion(testId, { type: "short", prompt: "x", options: ["a", "b"], marks: 1 })).rejects.toThrow(/only mcq/);
    await expect(r.addQuestion(testId, { type: "true_false", prompt: "x", answer: "yes", marks: 1 })).rejects.toThrow(ValidationError);
    await expect(r.addQuestion(testId, { type: "fill_blank", prompt: "x", answer: [], marks: 1 })).rejects.toThrow(ValidationError);
    await expect(r.addQuestion(testId, { type: "long", prompt: "x", marks: 0 })).rejects.toThrow(/marks/);
    await expect(as(db, actors.teacher8a).addQuestion(testId, { type: "long", prompt: "x", marks: 1 })).rejects.toThrow(ForbiddenError);
    expect((await r.updateQuestion(q.short!, { marks: 5 })).marks).toBe(5);
    const order = [q.short!, q.mcq!, q.tf!, q.fill!];
    expect((await r.reorderQuestions(testId, order)).map((x) => x.id)).toEqual(order);
    await expect(r.reorderQuestions(testId, [q.mcq!])).rejects.toThrow(/exactly/);
    const extra = await r.addQuestion(testId, { type: "long", prompt: "Spare", marks: 1 });
    await r.removeQuestion(extra.id);
    expect((await r.listQuestions(testId)).map((x) => x.id)).toEqual(order);
  });

  it("publishes, then freezes the paper; students see it without answers", async () => {
    const r = as(db, actors.teacher);
    await r.transitionAssignment(testId, "submit");
    expect((await r.transitionAssignment(testId, "approve")).state).toBe("published");
    await expect(r.addQuestion(testId, { type: "long", prompt: "late", marks: 1 })).rejects.toThrow(ConflictError);
    await expect(r.updateQuestion(q.mcq!, { marks: 9 })).rejects.toThrow(ConflictError);
    const paper = await as(db, actors.student).listQuestions(testId);
    expect(paper).toHaveLength(4);
    expect(paper.every((x) => !("answer" in x) && !("rationale" in x))).toBe(true);
    expect((await r.listQuestions(testId))[1]).toMatchObject({ answer: 0 });
    await expect(as(db, actors.student8a).listQuestions(testId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).listQuestions(testId)).rejects.toThrow(ForbiddenError);
  });

  it("autosaves idempotently, keeps the newest save, and starts the work", async () => {
    const wi = (await db.select().from(t.workItems).where(eq(t.workItems.assignmentId, testId))).find((w) => w.studentId === "s1")!.id;
    const me = as(db, actors.student);
    const t1 = "2026-12-08T04:00:00.000Z", t0 = "2026-12-08T03:00:00.000Z", t2 = "2026-12-08T05:00:00.000Z";
    expect(await me.saveAnswer(wi, q.mcq!, { answer: 1, savedAt: t1 })).toMatchObject({ answer: 1, kept: true, savedAt: t1 });
    expect((await me.getWorkItem(wi)).state).toBe("in_progress");
    expect(await me.saveAnswer(wi, q.mcq!, { answer: 2, savedAt: t0 })).toMatchObject({ answer: 1, kept: false }); // an older offline save
    expect(await me.saveAnswer(wi, q.mcq!, { answer: 1, savedAt: t1 })).toMatchObject({ answer: 1, kept: true }); // a retry
    expect(await me.saveAnswer(wi, q.mcq!, { answer: 0, savedAt: t2 })).toMatchObject({ answer: 0, kept: true });
    await me.saveAnswer(wi, q.short!, { answer: "Equal value." });
    expect((await me.listAnswers(wi)).map((a) => a.questionId).sort()).toEqual([q.mcq!, q.short!].sort());
    const s2wi = (await db.select().from(t.workItems).where(eq(t.workItems.assignmentId, testId))).find((w) => w.studentId === "s2")!.id;
    await expect(me.saveAnswer(s2wi, q.mcq!, { answer: 0 })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).saveAnswer(wi, q.mcq!, { answer: 0 })).rejects.toThrow(ForbiddenError);
    const other = await newTest();
    await as(db, actors.teacher).addQuestion(other.id, { type: "true_false", prompt: "x", answer: true, marks: 1 });
    const otherQ = (await as(db, actors.teacher).listQuestions(other.id))[0]!.id;
    await expect(me.saveAnswer(wi, otherQ, { answer: true })).rejects.toThrow(NotFoundError);
  });

  it("locks the answers on submit and keeps tests out of the plain submission route", async () => {
    const wi = (await db.select().from(t.workItems).where(eq(t.workItems.assignmentId, testId))).find((w) => w.studentId === "s1")!.id;
    const me = as(db, actors.student);
    await expect(me.submit(wi, { text: "answers" })).rejects.toThrow(/submit-test/);
    expect((await me.submitTest(wi)).state).toBe("submitted");
    await expect(me.saveAnswer(wi, q.mcq!, { answer: 2 })).rejects.toThrow(/locked/);
    await expect(me.submitTest(wi)).rejects.toThrow(ConflictError);
    expect((await as(db, actors.teacher).listAnswers(wi)).length).toBe(2);
  });
});
