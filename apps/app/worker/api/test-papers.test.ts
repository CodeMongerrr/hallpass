// Test papers (#82): drafted from the teacher's own sections and checked, edited without losing work, published only
// with an exact total and complete keys, and students never get answers, rubrics or sources.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, ValidationError, type Actor } from "@hallpass/core";
import { draftQuestions, fakeClient } from "@hallpass/ai";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { testPapers } from "./test-papers";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const MD = "# Photosynthesis\nPlants make glucose from carbon dioxide and water using light energy. Chlorophyll in the leaves absorbs the light.\n\n# Respiration\nCells release energy from glucose. Oxygen is used and carbon dioxide is given out.";
const papers = (a: Actor) => testPapers(db, a, { correlationId: "corr-test", files: env.files });
const repoOf = (a: Actor) => as(db, a, { files: env.files });
// the model plays back questions; quotes are pointed at whichever label holds them, as a model would
const model = (qs: { quote: string; [k: string]: unknown }[]) => fakeClient((req) => {
  const blocks = [...req.user.matchAll(/<data label="(R\d+) \|[^"]*" id="\w+">\n([\s\S]*?)\n<\/data/g)];
  return { questions: qs.map((q) => ({ ...q, ref: blocks.find(([, , text]) => text!.toLowerCase().includes(q.quote.toLowerCase()))?.[1] ?? "R1" })) };
});
const drafter = (qs: Parameters<typeof model>[0]) => (input: Parameters<typeof draftQuestions>[1]) => draftQuestions(model(qs), input, { correlationId: "c" });
const mcq = { type: "mcq", prompt: "What do plants make from carbon dioxide and water?", options: ["Glucose", "Oxygen only", "Protein"], answer: "Glucose", marks: 2, difficulty: "easy", tests: "Products of photosynthesis", quote: "Plants make glucose from carbon dioxide and water" };
const fill = { type: "fill", prompt: "____ in the leaves absorbs the light.", answer: "Chlorophyll", marks: 1, difficulty: "easy", tests: "Role of chlorophyll", quote: "Chlorophyll in the leaves absorbs the light" };
const made = { type: "short", prompt: "Why do plants need nitrogen?", answer: "To make proteins.", rubric: "Mentions proteins", marks: 3, difficulty: "medium", tests: "Nutrients", quote: "plants need nitrogen to make proteins" };

let docId: string;
let paperId: string;
beforeAll(async () => {
  docId = (await repoOf(actors.teacher).uploadDocument("c7b", { bytes: new TextEncoder().encode("%PDF-1.7 biology chapter").buffer as ArrayBuffer })).id;
  await repoOf(actors.teacher).extractDocument(docId, async () => MD);
  paperId = (await papers(actors.teacher).create({ classId: "c7b", title: "Biology unit test", durationMin: 40, totalMarks: 5 })).id;
}, 30_000);

describe("test papers (#82)", () => {
  it("is the class teacher's: another class's teacher, a student and another school can't open it", async () => {
    for (const a of [actors.teacher8a, actors.student]) await expect(papers(a).get(paperId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(papers(actors.teacherB).get(paperId)).rejects.toThrow();
    expect((await papers(actors.teacher8a).list()).map((p) => p.id)).not.toContain(paperId);
    await expect(papers(actors.teacher8a).create({ classId: "c7b", title: "x", durationMin: 30, totalMarks: 10 })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("drafts from the chosen sections, keeps the mix asked for, and flags a question its section doesn't back", async () => {
    const r = await papers(actors.teacher).draft(paperId, { version: 1, documentId: docId, sectionIds: [0], mix: { mcq: 1, fill: 1, short: 1 } }, drafter([mcq, fill, made]));
    expect(r).toMatchObject({ added: 3, modelAvailable: true, paper: { version: 2 } });
    const [a, b, c] = r.paper.questions;
    expect(a).toMatchObject({ type: "mcq", flags: [], source: { documentId: docId, sectionId: 0, heading: "Photosynthesis" } });
    expect(b).toMatchObject({ type: "fill", answer: "Chlorophyll", flags: [] });
    expect(c!.flags).toContain("source_not_found"); // nitrogen isn't in the section
    expect(c!.source).toBeNull();
  });

  it("never lets a stale tab overwrite a newer save, and re-drafts one question without touching the rest", async () => {
    const p = await papers(actors.teacher).get(paperId);
    await expect(papers(actors.teacher).update(paperId, { ...p, subject: undefined, version: 1, questions: [] })).rejects.toBeInstanceOf(ConflictError);
    const second = p.questions[1]!;
    const r = await papers(actors.teacher).redraft(paperId, second.id, p.version, drafter([{ ...fill, prompt: "Which pigment absorbs light in the leaves?" }]));
    expect(r.paper.questions.map((q) => q.id)).toEqual(p.questions.map((q) => q.id));
    expect(r.paper.questions[1]!.prompt).toBe("Which pigment absorbs light in the leaves?");
    expect(r.paper.questions[0]).toEqual(p.questions[0]);
  });

  it("leaves the paper as it was when the model is unavailable", async () => {
    const p = await papers(actors.teacher).get(paperId);
    const r = await papers(actors.teacher).draft(paperId, { version: p.version, documentId: docId, sectionIds: [1], mix: { short: 1 } },
      (input) => draftQuestions(fakeClient(() => { throw new Error("down"); }), input, { correlationId: "c" }));
    expect(r).toMatchObject({ added: 0, modelAvailable: false, paper: { version: p.version } });
  });

  it("won't draft from a document the teacher can't read", async () => {
    const other = (await repoOf(actors.teacher8a).uploadDocument("c8a", { bytes: new TextEncoder().encode("%PDF-1.7 8a notes").buffer as ArrayBuffer })).id;
    const p = await papers(actors.teacher).get(paperId);
    await expect(papers(actors.teacher).draft(paperId, { version: p.version, documentId: other, sectionIds: [0], mix: { mcq: 1 } }, drafter([mcq]))).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("publishes only an exact total with complete keys, and students get the paper without answers", async () => {
    let p = await papers(actors.teacher).get(paperId);
    const err = await papers(actors.teacher).publish(paperId, { version: p.version, dueAt: "2027-01-20T10:00:00+05:30" }, repoOf(actors.teacher)).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(JSON.stringify(err.detail)).toMatch(/add up to 6 marks; the paper is out of 5/);
    // the teacher fixes the hand-made question: drops it and sets the total
    p = await papers(actors.teacher).update(paperId, { version: p.version, title: p.title, durationMin: 40, totalMarks: 3, questions: p.questions.slice(0, 2) });
    const done = await papers(actors.teacher).publish(paperId, { version: p.version, dueAt: "2027-01-20T10:00:00+05:30" }, repoOf(actors.teacher));
    expect(done).toMatchObject({ state: "published", assignmentId: `asg_test_${paperId}` });
    const a = await db.query.assignments.findFirst({ where: eq(t.assignments.id, done.assignmentId!) });
    expect(a).toMatchObject({ state: "published", classId: "c7b" });
    expect(a!.instructions).toMatch(/1\. What do plants make .* \(2 marks\)\n {3}a\) Glucose/);
    for (const secret of ["Chlorophyll", "Products of photosynthesis", "Plants make glucose from carbon dioxide and water", "Answer"]) expect(a!.instructions).not.toContain(secret);
    await expect(papers(actors.teacher).update(paperId, { version: done.version, title: "x", durationMin: 40, totalMarks: 3, questions: [] })).rejects.toBeInstanceOf(ConflictError);
    // publishing again (a retry) finishes the same assignment rather than making another
    expect((await papers(actors.teacher).publish(paperId, { version: 0, dueAt: "2027-01-20T10:00:00+05:30" }, repoOf(actors.teacher))).assignmentId).toBe(done.assignmentId);
    expect(await db.$count(t.assignments, eq(t.assignments.id, done.assignmentId!))).toBe(1);
  });
});
