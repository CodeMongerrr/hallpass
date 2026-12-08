// Taking a test (#83): one clock on the server, answers saved one by one and never overwritten by an older save,
// submit is idempotent, nothing changes after the end, and students never see the key.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError, NotFoundError, type Actor } from "@hallpass/core";
import type { DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { testPapers } from "./test-papers";
import { GRACE_MS, attemptsForPaper, testAttempts } from "./test-attempts";
import type { PaperQuestion } from "./paper-rules";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
let paperId: string;
const s2: Actor = { userId: "u2", schoolId: "A", role: "student", studentId: "s2", classIds: ["c7b"] };
const T0 = Date.now();
let clock = T0;
const take = (a: Actor) => testAttempts(db, a, { correlationId: "corr-test", now: () => new Date(clock) });
const Q: PaperQuestion[] = [
  { id: "q1", type: "mcq", prompt: "What is 1/5 + 2/5?", options: ["3/5", "3/10", " "], answer: "3/5", marks: 2, difficulty: "easy", tests: "Adding fractions", source: null, flags: [] },
  { id: "q2", type: "short", prompt: "How do you compare fractions with the same denominator?", answer: "The larger numerator is larger.", rubric: "Numerator", marks: 3, difficulty: "medium", tests: "Comparing", source: null, flags: [] },
];

beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  const papers = testPapers(db, actors.teacher, { correlationId: "corr-test", files: env.files });
  const p = await papers.create({ classId: "c7b", title: "Fractions check", durationMin: 20, totalMarks: 5 });
  const saved = await papers.update(p.id, { version: p.version, title: p.title, durationMin: 20, totalMarks: 5, questions: Q });
  await papers.publish(p.id, { version: saved.version, dueAt: "2030-01-20T10:00:00+05:30" }, as(db, actors.teacher, { files: env.files }));
  paperId = p.id;
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

describe("taking a test (#83)", () => {
  it("is only for students it was set for, and never shows the key", async () => {
    await expect(take(actors.student8a).get(paperId)).rejects.toBeInstanceOf(NotFoundError);
    await expect(take(actors.teacher).get(paperId)).rejects.toBeInstanceOf(ForbiddenError);
    const r = await take(actors.student).get(paperId);
    expect(r.attempt).toBeNull();
    expect(r.paper.questions[0]).toEqual({ id: "q1", type: "mcq", prompt: "What is 1/5 + 2/5?", marks: 2, options: ["3/5", "3/10"] });
    expect(JSON.stringify(r)).not.toMatch(/Adding fractions|larger numerator is larger|Numerator"|answer"/);
  });

  it("starts once: a reload or a second device resumes the same clock", async () => {
    clock = T0;
    const a = (await take(actors.student).start(paperId)).attempt!;
    expect(Date.parse(a.deadlineAt) - Date.parse(a.startedAt)).toBe(20 * 60_000);
    clock = T0 + 5 * 60_000;
    const again = (await take(actors.student).start(paperId)).attempt!;
    expect(again).toMatchObject({ id: a.id, deadlineAt: a.deadlineAt, startedAt: a.startedAt });
  });

  it("saves each answer on its own, and an older save from another device never wins", async () => {
    const st = take(actors.student);
    expect(await st.save(paperId, "q1", { value: "3/10", rev: 1 })).toMatchObject({ accepted: true, rev: 1 });
    expect(await st.save(paperId, "q1", { value: "3/5", rev: 2 })).toMatchObject({ accepted: true, rev: 2 });
    expect(await st.save(paperId, "q1", { value: "3/10", rev: 1 })).toMatchObject({ accepted: false, reason: "stale", rev: 2 }); // the slow request
    expect((await st.get(paperId)).attempt!.answers.q1).toMatchObject({ value: "3/5", rev: 2 });
    await expect(st.save(paperId, "nope", { value: "x", rev: 1 })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("submits once with what wasn't sent yet, gives the same receipt again, and refuses later changes", async () => {
    const st = take(actors.student);
    const r = await st.submit(paperId, { answers: { q2: { value: "The one with the larger numerator.", rev: 1 } } });
    expect(r).toMatchObject({ finalizedNow: true, attempt: { state: "submitted" } });
    expect(r.attempt!.receipt).toEqual([expect.objectContaining({ questionId: "q1", saved: true }), expect.objectContaining({ questionId: "q2", saved: true })]);
    // the work is handed in by the route; once it is, no reply asks for it again
    await as(db, actors.student).submit(r.workItemId, { text: "Test submitted" });
    const again = await st.submit(paperId, { answers: { q2: { value: "changed", rev: 9 } } });
    expect(again).toMatchObject({ finalizedNow: false, attempt: { submittedAt: r.attempt!.submittedAt } });
    expect(again.attempt!.answers.q2!.value).toBe("The one with the larger numerator.");
    expect(await st.save(paperId, "q1", { value: "3/10", rev: 5 })).toMatchObject({ accepted: false, reason: "closed", rev: 2 });
  });

  it("at the time limit keeps saves already on their way, then finalizes and says what arrived", async () => {
    clock = T0;
    const st = take(s2);
    const a = (await st.start(paperId)).attempt!;
    const end = Date.parse(a.deadlineAt);
    await st.save(paperId, "q1", { value: "3/5", rev: 1 });
    clock = end + GRACE_MS - 1_000; // sent just before time, arriving a little after
    expect(await st.save(paperId, "q2", { value: "Bigger numerator", rev: 1 })).toMatchObject({ accepted: true });
    clock = end + GRACE_MS + 5_000;
    const late = await st.save(paperId, "q1", { value: "3/10", rev: 2 });
    expect(late).toMatchObject({ accepted: false, reason: "closed", rev: 1, finalizedNow: true });
    const r = await st.get(paperId);
    expect(r).toMatchObject({ finalizedNow: true, attempt: { state: "expired", submittedAt: a.deadlineAt } }); // still to hand in: asked again until it is
    expect(r.attempt!.receipt.map((x) => x.saved)).toEqual([true, true]);
    await expect(st.start(paperId)).resolves.toMatchObject({ attempt: { id: a.id, state: "expired" } }); // a new device sees the record, no new clock
  });

  it("lets the class's teacher see every attempt, with its answers and a short history", async () => {
    const list = await attemptsForPaper(db, actors.teacher, paperId);
    expect(list.map((x) => x.studentId).sort()).toEqual(["s1", "s2"]);
    expect(list.find((x) => x.studentId === "s2")!.events.map((e) => e.kind)).toEqual(["start", "expired", "late_save"]);
    await expect(attemptsForPaper(db, actors.teacher8a, paperId)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("won't start after the test closes, and a withdrawn link says not found", async () => {
    const papers = testPapers(db, actors.teacher, { correlationId: "corr-test", files: env.files });
    const p = await papers.create({ classId: "c7b", title: "Quick quiz", durationMin: 10, totalMarks: 2 });
    const saved = await papers.update(p.id, { version: p.version, title: p.title, durationMin: 10, totalMarks: 2, questions: [Q[0]!] });
    await papers.publish(p.id, { version: saved.version, dueAt: new Date(Date.now() + 3_600_000).toISOString() }, as(db, actors.teacher, { files: env.files }));
    clock = Date.now() + 2 * 3_600_000;
    await expect(take(actors.student).start(p.id)).rejects.toBeInstanceOf(ConflictError);
    await expect(take(actors.student).get("no-such-paper")).rejects.toBeInstanceOf(NotFoundError);
  });
});
