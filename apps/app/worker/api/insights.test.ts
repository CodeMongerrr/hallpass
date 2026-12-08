import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ForbiddenError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { assignmentInsight as generateInsight, d1InsightCache, fakeClient, insightInputFromEvidence } from "@hallpass/ai";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
let asgId: string;
const s2 = { ...actors.student, userId: "u2", studentId: "s2" };
beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  await db.update(t.students).set({ userId: "u2" }).where(eq(t.students.id, "s2"));
  const r = as(db, actors.teacher);
  const a = await r.createAssignment({ classId: "c7b", title: "Fractions", instructions: "Q1-Q10", dueAt: "2026-12-01T10:00:00+05:30" }); // already past
  await r.transitionAssignment(a.id, "submit");
  await r.transitionAssignment(a.id, "approve");
  asgId = a.id;
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

describe("assignment evidence and insight", () => {
  it("collects doubts, blocked work, late and missing work and revision feedback, by id", async () => {
    const d = await as(db, actors.student).createDoubt({ assignmentId: asgId, questionRef: "Q3", body: "Common denominators?" });
    await as(db, actors.teacher).replyDoubt(d.id, { body: "private note about this student", internal: true });
    const sub = await as(db, s2).submit((await db.query.workItems.findFirst({ where: eq(t.workItems.studentId, "s2") }))!.id, { text: "answers" });
    await as(db, actors.teacher).giveFeedback(sub.id, { decision: "revision", body: "Show working for Q4" });
    const ev = await as(db, actors.teacher).assignmentEvidence(asgId);
    expect(ev.items.map((i) => `${i.kind}:${i.studentId}`).sort()).toEqual(["blocked:s1", "doubt:s1", "late:s2", "missing:s1", "revision:s2"]);
    const doubt = ev.items.find((i) => i.kind === "doubt")!;
    expect(doubt).toMatchObject({ id: d.id, by: "student", questionRef: "Q3", text: "Common denominators?" });
    expect(ev.items.find((i) => i.kind === "revision")).toMatchObject({ by: "teacher", text: "Show working for Q4" });
    expect(doubt.kind === "doubt" && doubt.messageIds).toHaveLength(1); // the internal note is not evidence
    expect(JSON.stringify(ev)).not.toMatch(/private note|Riya|Aarav/);
    expect(ev.items.find((i) => i.kind === "late")).toMatchObject({ studentId: "s2" });
  });

  it("keeps the evidence hash stable until the evidence changes", async () => {
    const a = await as(db, actors.teacher).assignmentEvidence(asgId);
    expect((await as(db, actors.admin).assignmentEvidence(asgId)).evidenceHash).toBe(a.evidenceHash);
    const d = a.items.find((i) => i.kind === "doubt")!;
    await as(db, actors.student).replyDoubt(d.id, { body: "Also Q3b" });
    expect((await as(db, actors.teacher).assignmentEvidence(asgId)).evidenceHash).not.toBe(a.evidenceHash);
  });

  it("is visible to the class's teacher, its coordinator and admins only", async () => {
    expect((await as(db, actors.coord7).assignmentEvidence(asgId)).items.length).toBeGreaterThan(0);
    await expect(as(db, actors.teacher8a).assignmentEvidence(asgId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.coord8).assignmentInsight(asgId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).assignmentEvidence(asgId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).assignmentInsight(asgId)).rejects.toThrow(ForbiddenError);
  });

  it("reads a stored insight, names the class's students and says when it is stale", async () => {
    expect(await as(db, actors.teacher).assignmentInsight(asgId)).toBeNull();
    const ev = await as(db, actors.teacher).assignmentEvidence(asgId);
    await db.insert(t.assignmentInsights).values({ assignmentId: asgId, schoolId: "A", evidenceHash: ev.evidenceHash, evidenceCount: ev.items.length,
      payload: { groups: [{ title: "Common denominators", basis: "confirmed", evidenceIds: [ev.items[0]!.id], studentIds: ["s1"] }] }, model: "test", promptVersion: "v1", generatedAt: new Date() });
    const fresh = (await as(db, actors.teacher).assignmentInsight(asgId))!;
    expect(fresh).toMatchObject({ stale: false, evidenceCount: ev.items.length, students: { s1: "Riya Sharma", s2: "Aarav Shah" } });
    const d = ev.items.find((i) => i.kind === "doubt")!;
    await as(db, actors.teacher).replyDoubt(d.id, { body: "Try listing multiples." });
    expect((await as(db, actors.teacher).assignmentInsight(asgId))!.stale).toBe(true);
  });

  // Regression: the insight batch stores the generator's hash; Backend's "stale" must compute the same one.
  it("is fresh right after the generator stores an insight, and stale after a new reply", async () => {
    await db.delete(t.assignmentInsights).where(eq(t.assignmentInsights.assignmentId, asgId));
    const ev = await as(db, actors.teacher).assignmentEvidence(asgId);
    const students = await db.select({ id: t.students.id, name: t.students.name }).from(t.students).where(eq(t.students.classId, "c7b"));
    const input = insightInputFromEvidence({ assignmentId: asgId, schoolId: "A", assignmentTitle: "Fractions", students, items: ev.items });
    await generateInsight(fakeClient(() => ({ summary: "1 student asked about common denominators.", groups: [] })), input, { correlationId: "t", cache: d1InsightCache(db) });
    expect((await as(db, actors.teacher).assignmentInsight(asgId))!.stale).toBe(false);
    const d = ev.items.find((i) => i.kind === "doubt")!;
    await as(db, actors.student).replyDoubt(d.id, { body: "Still stuck on Q3" });
    expect((await as(db, actors.teacher).assignmentInsight(asgId))!.stale).toBe(true);
  });
});
